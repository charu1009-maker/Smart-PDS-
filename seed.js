const mongoose = require("mongoose");

const MONGO_URI = "mongodb://127.0.0.1:27017/SIMSATS";

const CardSchema = new mongoose.Schema(
  {
    cardNumber: String,
    name: String,
    mobile: String,
  },
  { collection: "cardholders" }
);

const Card = mongoose.model("Card", CardSchema);

async function seed() {
  try {
    await mongoose.connect(MONGO_URI);
    console.log("Connected to MongoDB");

    const sampleCards = [
      { cardNumber: "TN-10001", name: "Arun Kumar", mobile: "9876543210" },
      { cardNumber: "TN-10002", name: "Meena Ravi", mobile: "9876543211" },
      { cardNumber: "TN-10003", name: "Suresh Babu", mobile: "9876543212" },
      { cardNumber: "TN-10004", name: "Lakshmi Devi", mobile: "9876543213" },
      { cardNumber: "TN-10005", name: "Rani Selvam", mobile: "9876543214" },
    ];

    await Card.deleteMany({});
    await Card.insertMany(sampleCards);

    console.log("Database seeded: SIMSATS.cardholders");
  } catch (error) {
    console.error("Seeding failed:", error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
  }
}

seed();
