const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const path = require("path");
const { randomUUID } = require("crypto");
const QRCode = require("qrcode");
const twilio = require("twilio");
require("dotenv").config();

const app = express();

const PORT = Number(process.env.PORT) || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const MONGO_URI = "mongodb://127.0.0.1:27017/SIMSATS";

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname)));

mongoose
  .connect(MONGO_URI)
  .then(() => console.log("MongoDB Connected"))
  .catch((err) => console.log(err));

const CardSchema = new mongoose.Schema(
  {
    cardNumber: String,
    name: String,
    mobile: String,
  },
  { collection: "cardholders" }
);

const TokenSchema = new mongoose.Schema(
  {
    cardId: { type: mongoose.Schema.Types.ObjectId, ref: "Card", required: true },
    cardNumber: { type: String, required: true },
    mobile: { type: String, required: true },
    tokenNo: { type: Number, required: true },
    qrCode: { type: String, required: true, unique: true },
    status: { type: String, enum: ["Pending", "Completed", "Expired"], default: "Pending" },
    slotStartAt: { type: Date, required: true },
    slotEndAt: { type: Date, required: true },
    completedAt: { type: Date, default: null },
    smsSent: { type: Boolean, default: false },
    smsError: { type: String, default: "" },
    reminderCount: { type: Number, default: 0 },
    lastReminderAt: { type: Date, default: null },
    lastReminderMessage: { type: String, default: "" },
    aiRiskScore: { type: Number, default: 0 },
  },
  { collection: "tokens", timestamps: true }
);

const Card = mongoose.model("Card", CardSchema);
const Token = mongoose.model("Token", TokenSchema);

const hasTwilioConfig =
  process.env.TWILIO_ACCOUNT_SID &&
  process.env.TWILIO_AUTH_TOKEN &&
  process.env.TWILIO_PHONE_NUMBER;

const twilioClient = hasTwilioConfig
  ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN)
  : null;

async function sendTokenSms(mobile, message) {
  if (!twilioClient) {
    console.log(`[SMS SIMULATED] To: ${mobile} | ${message}`);
    return { sent: false, error: "Twilio not configured. SMS simulated in server logs." };
  }

  try {
    await twilioClient.messages.create({
      body: message,
      from: process.env.TWILIO_PHONE_NUMBER,
      to: mobile,
    });
    return { sent: true, error: "" };
  } catch (error) {
    return { sent: false, error: error.message };
  }
}

function toSafeMobile(rawMobile) {
  const digits = String(rawMobile || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("91") && digits.length === 12) return `+${digits}`;
  if (digits.length === 10) return `+91${digits}`;
  return `+${digits}`;
}

function buildAiReminder(token, stats) {
  const queuePressure = stats.total ? stats.pending / stats.total : 0;
  const tokenPressure = stats.total ? token.tokenNo / stats.total : 0;
  const riskScore = Math.min(
    1,
    Number((queuePressure * 0.6 + tokenPressure * 0.4).toFixed(2))
  );

  let tone = "Friendly reminder";
  if (riskScore >= 0.75) tone = "Important reminder";
  else if (riskScore >= 0.55) tone = "Priority reminder";

  const slotStart = new Date(token.slotStartAt).toLocaleString("en-IN");
  const slotEnd = new Date(token.slotEndAt).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
  });
  const message = `${tone}: Token ${token.tokenNo} (Card ${token.cardNumber}) is scheduled ${slotStart} to ${slotEnd}. Please scan QR within this slot.`;
  return { message, riskScore };
}

function buildAiInsights(cards, tokens) {
  const alerts = [];
  const mobileMap = new Map();

  cards.forEach((card) => {
    if (!mobileMap.has(card.mobile)) mobileMap.set(card.mobile, []);
    mobileMap.get(card.mobile).push(card.cardNumber);
  });

  mobileMap.forEach((cardNumbers, mobile) => {
    if (cardNumbers.length > 1) {
      alerts.push({
        severity: "high",
        title: "Duplicate mobile across multiple cards",
        detail: `Mobile ${mobile} is linked to cards: ${cardNumbers.join(", ")}`,
      });
    }
  });

  cards.forEach((card) => {
    const onlyDigits = String(card.mobile || "").replace(/\D/g, "");
    if (onlyDigits.length < 10 || onlyDigits.length > 15) {
      alerts.push({
        severity: "medium",
        title: "Invalid mobile format",
        detail: `Card ${card.cardNumber} has suspicious number: ${card.mobile}`,
      });
    }
  });

  const fastCompletions = tokens.filter((token) => {
    if (!token.completedAt || !token.createdAt) return false;
    const seconds = (new Date(token.completedAt) - new Date(token.createdAt)) / 1000;
    return seconds >= 0 && seconds < 30;
  });

  if (fastCompletions.length >= 2) {
    alerts.push({
      severity: "medium",
      title: "Very fast completions detected",
      detail: `${fastCompletions.length} tokens were completed in under 30 seconds after generation`,
    });
  }

  const total = tokens.length;
  const completed = tokens.filter((token) => token.status === "Completed").length;
  const pending = tokens.filter((token) => token.status === "Pending").length;
  const expired = tokens.filter((token) => token.status === "Expired").length;
  const pendingRatio = total ? pending / total : 0;

  let recommendation = "System is stable.";
  if (pendingRatio > 0.6) {
    recommendation = "High pending backlog detected. Send AI reminders now.";
  } else if (pendingRatio > 0.3) {
    recommendation = "Moderate pending tokens. Schedule one reminder cycle.";
  }

  return {
    summary: { total, completed, pending, expired, alertCount: alerts.length },
    recommendation,
    alerts,
  };
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "login.html"));
});

app.get("/cards", async (req, res) => {
  try {
    const cards = await Card.find();
    res.json(cards);
  } catch (err) {
    res.status(500).json({ error: "Database error" });
  }
});

app.post("/tokens/generate", async (req, res) => {
  try {
    const baseStart = new Date();
    baseStart.setSeconds(0, 0);

    const cards = await Card.find().sort({ cardNumber: 1 }).lean();

    if (!cards.length) {
      return res.status(400).json({ error: "No cardholders found in database" });
    }

    await Token.deleteMany({});

    const docs = cards.map((card, index) => {
      const batch = Math.floor(index / 5);
      const slotStartAt = new Date(baseStart.getTime() + batch * 60 * 60 * 1000);
      const slotEndAt = new Date(slotStartAt.getTime() + 30 * 60 * 1000);

      return {
        slotStartAt,
        slotEndAt,
      cardId: card._id,
      cardNumber: card.cardNumber,
      mobile: card.mobile,
      tokenNo: index + 1,
      qrCode: randomUUID(),
      status: "Pending",
      };
    });

    const created = await Token.insertMany(docs);

    await Promise.all(
      created.map(async (token) => {
        const scanUrl = `${BASE_URL}/scan/${token.qrCode}`;
        const slotStart = new Date(token.slotStartAt).toLocaleString("en-IN");
        const slotEnd = new Date(token.slotEndAt).toLocaleTimeString("en-IN", {
          hour: "2-digit",
          minute: "2-digit",
        });
        const message = `PDS Token ${token.tokenNo} for card ${token.cardNumber}. Slot: ${slotStart} to ${slotEnd}. Scan at shop: ${scanUrl}`;
        const smsResult = await sendTokenSms(token.mobile, message);

        await Token.updateOne(
          { _id: token._id },
          { $set: { smsSent: smsResult.sent, smsError: smsResult.error } }
        );
      })
    );

    res.json({ message: "Tokens generated and SMS processing completed" });
  } catch (err) {
    res.status(500).json({ error: err.message || "Token generation failed" });
  }
});

app.get("/tokens", async (req, res) => {
  try {
    const tokens = await Token.find().sort({ tokenNo: 1 }).lean();

    const payload = tokens.map((token) => ({
      ...token,
      scanUrl: `${BASE_URL}/scan/${token.qrCode}`,
      qrImageUrl: `${BASE_URL}/tokens/${token._id}/qrcode`,
      slotLabel: `${new Date(token.slotStartAt).toLocaleString("en-IN")} - ${new Date(
        token.slotEndAt
      ).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}`,
    }));

    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch tokens" });
  }
});

app.post("/tokens/reminders/send-pending", async (req, res) => {
  try {
    const tokens = await Token.find().sort({ tokenNo: 1 }).lean();
    const pendingTokens = tokens.filter((token) => token.status === "Pending");
    const completed = tokens.length - pendingTokens.length;
    const stats = { total: tokens.length, pending: pendingTokens.length, completed };

    if (!pendingTokens.length) {
      return res.json({ message: "No pending tokens for reminders", sentCount: 0 });
    }

    let sentCount = 0;
    const reminders = [];

    for (const token of pendingTokens) {
      const ai = buildAiReminder(token, stats);
      const smsResult = await sendTokenSms(toSafeMobile(token.mobile), ai.message);

      await Token.updateOne(
        { _id: token._id },
        {
          $set: {
            lastReminderAt: new Date(),
            lastReminderMessage: ai.message,
            aiRiskScore: ai.riskScore,
            smsError: smsResult.error,
          },
          $inc: { reminderCount: 1 },
        }
      );

      if (smsResult.sent) sentCount += 1;
      reminders.push({
        tokenNo: token.tokenNo,
        cardNumber: token.cardNumber,
        mobile: token.mobile,
        message: ai.message,
      });
    }

    res.json({
      message: "Smart reminders processed for pending tokens",
      processed: pendingTokens.length,
      sentCount,
      reminders,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to send AI reminders" });
  }
});

app.get("/ai/insights", async (req, res) => {
  try {
    const cards = await Card.find().lean();
    const tokens = await Token.find().lean();
    const insights = buildAiInsights(cards, tokens);
    res.json(insights);
  } catch (err) {
    res.status(500).json({ error: "Failed to build AI insights" });
  }
});

app.get("/tokens/:id/qrcode", async (req, res) => {
  try {
    const token = await Token.findById(req.params.id).lean();
    if (!token) {
      return res.status(404).send("Token not found");
    }

    const scanUrl = `${BASE_URL}/scan/${token.qrCode}`;
    const qrBuffer = await QRCode.toBuffer(scanUrl, { width: 220 });

    res.setHeader("Content-Type", "image/png");
    res.send(qrBuffer);
  } catch (err) {
    res.status(500).send("QR generation failed");
  }
});

app.get("/scan/:qrCode", async (req, res) => {
  try {
    const token = await Token.findOne({ qrCode: req.params.qrCode });
    if (!token) {
      return res.status(404).send("<h2>Invalid QR Code</h2>");
    }

    if (token.status === "Completed") {
      return res.send(`
        <h2>Token ${token.tokenNo} Already Completed</h2>
        <p>Card Number: ${token.cardNumber}</p>
      `);
    }

    if (token.status === "Expired") {
      return res.status(400).send(`
        <h2>Token Expired</h2>
        <p>Allowed until ${new Date(token.slotEndAt).toLocaleString("en-IN")}</p>
      `);
    }

    const now = new Date();
    if (now < token.slotStartAt) {
      return res.status(400).send(`
        <h2>Token Not Active Yet</h2>
        <p>Scan allowed from ${new Date(token.slotStartAt).toLocaleString("en-IN")}</p>
      `);
    }

    if (now > token.slotEndAt) {
      if (token.status === "Pending") {
        token.status = "Expired";
        await token.save();
      }
      return res.status(400).send(`
        <h2>Token Expired</h2>
        <p>Allowed until ${new Date(token.slotEndAt).toLocaleString("en-IN")}</p>
      `);
    }

    if (token.status === "Pending") {
      token.status = "Completed";
      token.completedAt = new Date();
      await token.save();
    }

    res.send(`
      <!doctype html>
      <html>
      <head>
        <meta charset="UTF-8" />
        <title>Token Status</title>
        <style>
          body { font-family: Segoe UI, sans-serif; text-align:center; margin-top:80px; background:#f3f3f3; }
          .box { display:inline-block; background:white; padding:24px; border-radius:10px; box-shadow:0 8px 20px rgba(0,0,0,0.2); }
          h2 { color:#138808; margin:0 0 10px; }
        </style>
      </head>
      <body>
        <div class="box">
          <h2>Token ${token.tokenNo} Completed</h2>
          <p>Card Number: ${token.cardNumber}</p>
          <p>Status updated successfully.</p>
        </div>
      </body>
      </html>
    `);
  } catch (err) {
    res.status(500).send("<h2>Scan failed</h2>");
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
