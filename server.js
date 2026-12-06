const express = require("express");
const path = require("path");

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname)));

const PORT = process.env.PORT || 3000;

// In-memory stores (replace with a database for production)
const usersByKey = new Map();       // userKey -> user object
const userMods = new Map();         // userKey -> { status: "active"|"suspended"|"permanent", reason, reviewRequestedAt }
const chatHistory = new Map();      // userKey -> Array<message>
const sseClients = new Map();       // userKey -> Set<res>
const adminClients = new Set();     // Set<res> for admin live feed
const paymentEvents = [];           // Array<event>
const gcashRequests = new Map();    // id -> gcashRequest

function getUserMod(userKey) {
  return userMods.get(userKey) || { status: "active", reason: "", reviewRequestedAt: null };
}

function getUserMessages(userKey) {
  if (!chatHistory.has(userKey)) chatHistory.set(userKey, []);
  return chatHistory.get(userKey);
}

function sendSseEvent(res, eventName, dataObj) {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(dataObj)}\n\n`);
}

function broadcastToUser(userKey, eventName, dataObj) {
  const clients = sseClients.get(userKey);
  if (!clients) return;
  for (const clientRes of clients) {
    try {
      sendSseEvent(clientRes, eventName, dataObj);
    } catch (_) {}
  }
}

function broadcastToAdmins(eventName, dataObj) {
  for (const adminRes of adminClients) {
    try {
      sendSseEvent(adminRes, eventName, dataObj);
    } catch (_) {}
  }
}

/* ================= AUTH & MODERATION ================= */
app.post("/api/auth/register", (req, res) => {
  const { firstName, lastName, gender, age, phone, pin, avatar } = req.body || {};
  const digits = String(phone || "").replace(/\D/g, "");
  const userKey = `user_${digits || Date.now()}`;
  const fullName = `${firstName || ""} ${lastName || ""}`.trim() || "Member";

  const user = {
    userKey,
    firstName: firstName || "Member",
    lastName: lastName || "",
    fullName,
    gender: gender || "Female",
    age: Number(age) || 24,
    phone: phone || "",
    pin: String(pin || ""),
    avatar: avatar || "",
    isSubscribed: false
  };

  usersByKey.set(userKey, user);
  const mod = getUserMod(userKey);
  broadcastToAdmins("user_registered", { user, mod });
  return res.json({ user, mod });
});

app.post("/api/auth/login", (req, res) => {
  const { phone, pin } = req.body || {};
  const digits = String(phone || "").replace(/\D/g, "");
  const userKey = `user_${digits}`;
  const existing = usersByKey.get(userKey);

  if (existing && existing.pin && existing.pin !== String(pin || "")) {
    return res.status(401).json({ error: "Invalid phone number or PIN" });
  }

  const user = existing || {
    userKey,
    firstName: "Member",
    lastName: "",
    fullName: "Member",
    phone: phone || "",
    pin: String(pin || ""),
    avatar: "",
    isSubscribed: false
  };
  usersByKey.set(userKey, user);
  const mod = getUserMod(userKey);
  return res.json({ user, mod });
});

app.post("/api/account/request-review", (req, res) => {
  const { userKey, userLabel } = req.body || {};
  if (!userKey) return res.status(400).json({ error: "userKey required" });

  const currentMod = getUserMod(userKey);
  const updatedMod = {
    ...currentMod,
    reviewRequestedAt: new Date().toISOString()
  };
  userMods.set(userKey, updatedMod);

  broadcastToAdmins("review_requested", { userKey, userLabel, mod: updatedMod });
  broadcastToUser(userKey, "status_update", { mod: updatedMod });
  return res.json({ mod: updatedMod });
});

/* ================= USER SSE & CHAT ================= */
app.get("/api/chat/stream", (req, res) => {
  const userKey = String(req.query.userKey || "guest_anon");
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  if (!sseClients.has(userKey)) sseClients.set(userKey, new Set());
  sseClients.get(userKey).add(res);

  sendSseEvent(res, "init", {
    mod: getUserMod(userKey),
    messages: getUserMessages(userKey)
  });

  req.on("close", () => {
    sseClients.get(userKey)?.delete(res);
  });
});

app.post("/api/chat/send", (req, res) => {
  const { userKey, username, avatar, text, isAdmin } = req.body || {};
  if (!userKey || !text) return res.status(400).json({ error: "userKey and text required" });

  const mod = getUserMod(userKey);
  if (!isAdmin && (mod.status === "suspended" || mod.status === "permanent")) {
    return res.status(403).json({ error: "Account suspended", mod });
  }

  const message = {
    id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    username: username || "Member",
    avatar: avatar || "",
    text: String(text),
    isAdmin: Boolean(isAdmin),
    createdAt: new Date().toISOString()
  };

  getUserMessages(userKey).push(message);
  broadcastToUser(userKey, "message", { message });
  broadcastToAdmins("chat_message", { userKey, message });
  return res.json({ ok: true, message });
});

/* ================= PAYMENTS & GCASH ================= */
app.post("/api/payment/notify", (req, res) => {
  const payload = req.body || {};
  const userKey = String(payload.userKey || "guest_anon");
  const event = {
    id: `pay_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString(),
    ...payload,
    userKey
  };
  paymentEvents.unshift(event);
  broadcastToAdmins("payment_notify", event);
  return res.json({ ok: true, id: event.id });
});

app.post("/api/gcash/request", (req, res) => {
  const payload = req.body || {};
  const id = `gcash_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const reqObj = {
    id,
    status: "pending",
    paymentLink: "",
    message: "",
    createdAt: new Date().toISOString(),
    ...payload
  };
  gcashRequests.set(id, reqObj);
  broadcastToAdmins("gcash_request", reqObj);
  return res.json({ id, status: reqObj.status });
});

app.get("/api/gcash/status/:id", (req, res) => {
  const item = gcashRequests.get(req.params.id);
  if (!item) return res.status(404).json({ status: "not_found" });
  return res.json(item);
});

/* ================= ADMIN CONTROL ENDPOINTS ================= */
app.get("/api/admin/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  adminClients.add(res);
  sendSseEvent(res, "snapshot", {
    payments: paymentEvents.slice(0, 100),
    gcashRequests: Array.from(gcashRequests.values()),
    users: Array.from(usersByKey.values()).map(u => ({
      ...u,
      mod: getUserMod(u.userKey)
    }))
  });

  req.on("close", () => {
    adminClients.delete(res);
  });
});

// Trigger card/OTP action on user client:
// action: "approved" | "insufficient_funds" | "invalid_card" | "otp_failed" | "declined"
app.post("/api/admin/card-action", (req, res) => {
  const { userKey, action, message } = req.body || {};
  if (!userKey || !action) return res.status(400).json({ error: "userKey and action required" });

  if (action === "approved" && usersByKey.has(userKey)) {
    const u = usersByKey.get(userKey);
    u.isSubscribed = true;
    usersByKey.set(userKey, u);
  }

  const payload = { userKey, cardAction: action, message: message || "" };
  broadcastToUser(userKey, "card_action", payload);
  return res.json({ ok: true, payload });
});

// Approve or decline a pending GCash request
app.post("/api/admin/gcash-decision", (req, res) => {
  const { id, status, paymentLink, message } = req.body || {};
  const item = gcashRequests.get(id);
  if (!item) return res.status(404).json({ error: "GCash request not found" });

  item.status = status === "approved" ? "approved" : "declined";
  if (paymentLink) item.paymentLink = paymentLink;
  if (message) item.message = message;
  gcashRequests.set(id, item);

  broadcastToAdmins("gcash_updated", item);
  return res.json({ ok: true, item });
});

// Admin sends a direct chat message to a user
app.post("/api/admin/chat", (req, res) => {
  const { userKey, text } = req.body || {};
  if (!userKey || !text) return res.status(400).json({ error: "userKey and text required" });

  const message = {
    id: `adm_${Date.now()}`,
    username: "Admin",
    avatar: "",
    text: String(text),
    isAdmin: true,
    createdAt: new Date().toISOString()
  };
  getUserMessages(userKey).push(message);
  broadcastToUser(userKey, "message", { message });
  return res.json({ ok: true, message });
});

// Moderate user account: status = "active" | "suspended" | "permanent"
app.post("/api/admin/moderate", (req, res) => {
  const { userKey, status, reason } = req.body || {};
  if (!userKey || !status) return res.status(400).json({ error: "userKey and status required" });

  const nextMod = {
    status,
    reason: reason || "",
    reviewRequestedAt: status === "active" ? null : getUserMod(userKey).reviewRequestedAt
  };
  userMods.set(userKey, nextMod);
  broadcastToUser(userKey, "status_update", { mod: nextMod });
  broadcastToAdmins("user_moderated", { userKey, mod: nextMod });
  return res.json({ ok: true, mod: nextMod });
});

app.listen(PORT, () => {
  console.log(`Live App server running on http://localhost:${PORT}`);
});
