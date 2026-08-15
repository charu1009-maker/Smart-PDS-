const API_BASE = "http://localhost:3000";

async function readApiResponse(response) {
  const contentType = response.headers.get("content-type") || "";

  if (contentType.includes("application/json")) {
    return response.json();
  }

  const text = await response.text();
  throw new Error(`API returned non-JSON response (${response.status}): ${text.slice(0, 80)}...`);
}

function login() {
  const shop = document.getElementById("shop").value;
  const pass = document.getElementById("pass").value;

  if (shop === "shop1" && pass === "1234") {
    window.location.href = "dashboard.html";
    return;
  }

  document.getElementById("error").innerText = "Invalid Login";
}

async function generateTokens() {
  const messageBox = document.getElementById("messageBox");

  try {
    const response = await fetch(`${API_BASE}/tokens/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const data = await readApiResponse(response);

    if (!response.ok) {
      throw new Error(data.error || "Failed to generate tokens");
    }

    messageBox.innerText = data.message;
    messageBox.style.display = "block";
    await loadTokens();
    await loadAiInsights();
    if (!window.tokenRefreshTimer) {
      window.tokenRefreshTimer = setInterval(loadDashboardData, 5000);
    }
  } catch (error) {
    messageBox.innerText = error.message;
    messageBox.style.display = "block";
  }

  setTimeout(() => {
    messageBox.style.display = "none";
  }, 3500);
}

function statusClass(status) {
  if (status === "Completed") return "status-completed";
  if (status === "Expired") return "status-expired";
  return "status-pending";
}

function severityClass(severity) {
  if (severity === "high") return "alert-high";
  if (severity === "medium") return "alert-medium";
  return "alert-low";
}

function updateStats(tokens) {
  const total = tokens.length;
  const pending = tokens.filter((token) => token.status === "Pending").length;
  const used = tokens.filter((token) => token.status === "Completed").length;
  const expired = tokens.filter((token) => token.status === "Expired").length;

  const totalEl = document.getElementById("totalTokens");
  const pendingEl = document.getElementById("pendingTokens");
  const usedEl = document.getElementById("usedTokens");
  const expiredEl = document.getElementById("expiredTokens");

  if (totalEl) totalEl.innerText = total;
  if (pendingEl) pendingEl.innerText = pending;
  if (usedEl) usedEl.innerText = used;
  if (expiredEl) expiredEl.innerText = expired;
}

async function loadTokens() {
  const table = document.getElementById("tokenTableBody");
  if (!table) return;

  try {
    const response = await fetch(`${API_BASE}/tokens`);
    const tokens = await readApiResponse(response);
    updateStats(tokens);

    table.innerHTML = "";

    tokens.forEach((token) => {
      const rowClass = token.status === "Completed" ? "row-completed" : "";

      const row = `
        <tr class="${rowClass}">
          <td>${token.cardNumber}</td>
          <td>${token.tokenNo}</td>
          <td class="${statusClass(token.status)}">${token.status}</td>
          <td>${token.slotLabel || "-"}</td>
          <td>${token.mobile}</td>
          <td><img src="${token.qrImageUrl}" alt="QR-${token.tokenNo}" width="80" height="80"></td>
          <td><a href="${token.scanUrl}" target="_blank">Scan Link</a></td>
        </tr>
      `;

      table.innerHTML += row;
    });
  } catch (error) {
    console.log(error);
  }
}

async function sendAiReminders() {
  const messageBox = document.getElementById("messageBox");

  try {
    const response = await fetch(`${API_BASE}/tokens/reminders/send-pending`, {
      method: "POST",
    });
    const data = await readApiResponse(response);
    if (!response.ok) throw new Error(data.error || "Failed to send AI reminders");

    messageBox.innerText = `${data.message} (Processed: ${data.processed ?? 0})`;
    messageBox.style.display = "block";
    await loadDashboardData();
  } catch (error) {
    messageBox.innerText = error.message;
    messageBox.style.display = "block";
  }

  setTimeout(() => {
    messageBox.style.display = "none";
  }, 3500);
}

async function loadAiInsights() {
  const recommendationEl = document.getElementById("aiRecommendation");
  const alertsEl = document.getElementById("aiAlerts");
  if (!recommendationEl || !alertsEl) return;

  try {
    const response = await fetch(`${API_BASE}/ai/insights`);
    const data = await readApiResponse(response);
    if (!response.ok) throw new Error(data.error || "Failed to load insights");

    recommendationEl.innerText = data.recommendation;
    alertsEl.innerHTML = "";

    if (!data.alerts || !data.alerts.length) {
      alertsEl.innerHTML = `<div class="alert-card alert-low">No anomaly alerts detected.</div>`;
      return;
    }

    data.alerts.forEach((alert) => {
      alertsEl.innerHTML += `
        <div class="alert-card ${severityClass(alert.severity)}">
          <strong>${alert.title}</strong>
          <p>${alert.detail}</p>
        </div>
      `;
    });
  } catch (error) {
    recommendationEl.innerText = "Unable to load AI insights.";
    alertsEl.innerHTML = "";
  }
}

async function loadDashboardData() {
  await Promise.all([loadTokens(), loadAiInsights()]);
}

if (window.location.pathname.endsWith("dashboard.html")) {
  const table = document.getElementById("tokenTableBody");
  if (table) {
    table.innerHTML = "";
  }
  updateStats([]);
  loadAiInsights();
}
