// Instagram ManyChat-style: comment -> public reply (@mention) + DM button -> follow gate -> deliver
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
try { require("dotenv").config(); } catch (_) {}

const { APP_SECRET, VERIFY_TOKEN, IG_ACCESS_TOKEN, IG_USER_ID, PORT = 3000 } = process.env;
// EAA... = Unified/Facebook-login (system user) token -> graph.facebook.com
// IGAA... = Instagram-login token -> graph.instagram.com
const IS_FB_TOKEN = (IG_ACCESS_TOKEN || "").startsWith("EAA");
const GRAPH_BASE = process.env.GRAPH_BASE || (IS_FB_TOKEN ? "https://graph.facebook.com" : "https://graph.instagram.com");
const GRAPH_VERSION = process.env.GRAPH_VERSION || (IS_FB_TOKEN ? "v27.0" : "v21.0");
let IG_USERNAME = process.env.IG_USERNAME || "";

for (const [k, v] of Object.entries({ APP_SECRET, VERIFY_TOKEN, IG_ACCESS_TOKEN, IG_USER_ID })) {
  if (!v) { console.error(`Missing env: ${k}`); process.exit(1); }
}

// ---------- token (60 din ka long-lived token, auto-refresh) ----------
const TOKEN_FILE = path.join(__dirname, "data", "token.json");
const fingerprint = (t) => crypto.createHash("sha256").update(t).digest("hex").slice(0, 16);
let TOKEN = IG_ACCESS_TOKEN;
try {
  // refreshed token file tabhi use hoti hai jab .env ka token wahi ho jisse wo bani thi
  const s = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
  if (s.token && s.origin === fingerprint(IG_ACCESS_TOKEN)) TOKEN = s.token;
} catch (_) {}

async function refreshToken() {
  if (IS_FB_TOKEN) return; // system-user token (EAA) expire nahi hota, refresh ki zarurat nahi
  try {
    const r = await fetch(`${GRAPH_BASE}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(TOKEN)}`);
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.access_token) throw new Error(JSON.stringify(d));
    TOKEN = d.access_token;
    try {
      fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
      fs.writeFileSync(TOKEN_FILE, JSON.stringify({ token: TOKEN, origin: fingerprint(IG_ACCESS_TOKEN), refreshedAt: new Date().toISOString() }));
    } catch (_) {}
    console.log(`[token] refreshed, valid ~${Math.round((d.expires_in || 0) / 86400)} din`);
  } catch (e) {
    console.error("[token] refresh fail (token 24 ghante se purana aur expire nahi hona chahiye):", e.message);
  }
}

const RULES_PATH = path.join(__dirname, "rules.json");
const loadRules = () => JSON.parse(fs.readFileSync(RULES_PATH, "utf8")).rules || [];
const ruleById = (id) => loadRules().find((r) => r.id === id);

const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

// ---------- helpers ----------
const seen = new Map();
function alreadyHandled(id) {
  const now = Date.now();
  for (const [k, t] of seen) if (now - t > 24 * 3600 * 1000) seen.delete(k);
  if (seen.has(id)) return true;
  seen.set(id, now);
  return false;
}
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fill = (s, vars) => String(s || "").replace(/{{(\w+)}}/g, (_, k) => vars[k] ?? "");

const APP_SECRETS = String(APP_SECRET || "").split(",").map((x) => x.trim()).filter(Boolean);
function verifySignature(req) {
  const sig = req.get("x-hub-signature-256");
  if (!sig || !req.rawBody) return false;
  const b = Buffer.from(sig);
  return APP_SECRETS.some((secret) => {
    const a = Buffer.from("sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex"));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

async function api(method, pathname, body) {
  const res = await fetch(`${GRAPH_BASE}/${GRAPH_VERSION}${pathname}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Graph ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

// recipient: {id: IGSID} (button/postback ke baad) ya {comment_id} (private reply)
const send = (recipient, message) => api("POST", `/${IG_USER_ID}/messages`, { recipient, message });
const publicReply = (commentId, text) => api("POST", `/${commentId}/replies`, { message: text });

async function profileUrl() {
  if (!IG_USERNAME) {
    try { IG_USERNAME = (await api("GET", `/${IG_USER_ID}?fields=username`)).username || ""; } catch (e) { console.error("[username]", e.message); }
  }
  return `https://www.instagram.com/${IG_USERNAME}/`;
}

const buttonMsg = (text, buttons) => ({
  attachment: { type: "template", payload: { template_type: "button", text, buttons } },
});
const postbackBtn = (title, payload) => ({ type: "postback", title: title.slice(0, 20), payload });

async function isFollowing(igsid) {
  const d = await api("GET", `/${igsid}?fields=is_user_follow_business`);
  return d.is_user_follow_business === true;
}

// ---------- rule matching ----------
function matchRule(text, mediaId) {
  const t = (text || "").toLowerCase().trim();
  for (const rule of loadRules()) {
    if (rule.mediaId && rule.mediaId !== mediaId) continue;
    const hit = rule.keywords.some((kw) => {
      const k = kw.toLowerCase().trim();
      return rule.match === "exact" ? t === k : t.includes(k);
    });
    if (hit) return rule;
  }
  return null;
}

// ---------- flow steps ----------
const openingMsg = (rule) =>
  buttonMsg(rule.openingMessage.text, [postbackBtn(rule.openingMessage.button, `OPEN:${rule.id}`)]);

async function followGateMsg(rule, textOverride) {
  const fm = rule.followMessage;
  return buttonMsg(textOverride || fm.text, [
    { type: "web_url", url: await profileUrl(), title: fm.profileButton.slice(0, 20) },
    postbackBtn(fm.confirmButton, `CHECK:${rule.id}`),
  ]);
}

async function deliver(igsid, rule) {
  for (const item of rule.deliver || []) {
    let msg;
    if (item.type === "text") msg = { text: item.text };
    else if (item.type === "button")
      msg = buttonMsg(item.text, [{ type: "web_url", url: item.url, title: (item.title || "Open").slice(0, 20) }]);
    else if (["image", "video", "audio", "file"].includes(item.type))
      msg = { attachment: { type: item.type, payload: { url: item.url } } };
    else continue;
    try { await send({ id: igsid }, msg); } catch (e) { console.error("[deliver]", item.type, e.message); }
    await sleep(700);
  }
}

// ---------- event handlers ----------
async function handleComment(c) {
  const { id: commentId, text, from = {}, media } = c;
  if (!commentId || alreadyHandled("c:" + commentId)) return;
  if (from.id === IG_USER_ID) return; // apne hi reply pe loop nahi

  const rule = matchRule(text, media && media.id);
  if (!rule) return;
  console.log(`[match] ${rule.id} @${from.username}: ${text}`);

  const vars = { username: from.username || "" };

  // Public reply (@mention) aur DM dono TURANT, parallel me
  const tasks = [send({ comment_id: commentId }, openingMsg(rule))];
  if (rule.publicReplies && rule.publicReplies.length)
    tasks.push(publicReply(commentId, fill(pick(rule.publicReplies), vars)));

  const [dm, pub] = await Promise.allSettled(tasks);
  console.log(dm.status === "fulfilled" ? `[dm sent] @${from.username}` : `[dm failed] ${dm.reason.message}`);
  if (pub) console.log(pub.status === "fulfilled" ? `[public reply sent]` : `[public reply failed] ${pub.reason.message}`);
}

async function handlePostback(ev) {
  const igsid = ev.sender && ev.sender.id;
  const pb = ev.postback || {};
  if (!igsid || igsid === IG_USER_ID || !pb.payload) return;
  if (pb.mid && alreadyHandled("p:" + pb.mid)) return;

  const [action, ruleId] = pb.payload.split(":");
  const rule = ruleById(ruleId);
  if (!rule) return console.error("[postback] rule not found:", ruleId);

  if (action === "OPEN") {
    if (rule.requireFollow) {
      // pehle hi follow kar chuka hai to seedha de do
      try { if (await isFollowing(igsid)) return deliver(igsid, rule); } catch (_) {}
      return send({ id: igsid }, await followGateMsg(rule));
    }
    return deliver(igsid, rule);
  }

  if (action === "CHECK") {
    let following = false;
    try { following = await isFollowing(igsid); }
    catch (e) { console.error("[follow check]", e.message); }
    if (following) return deliver(igsid, rule);
    return send({ id: igsid }, await followGateMsg(rule, rule.notFollowedMessage));
  }
}

// ---------- webhook ----------
app.get("/webhook", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === VERIFY_TOKEN)
    return res.status(200).send(req.query["hub.challenge"]);
  res.sendStatus(403);
});

app.post("/webhook", (req, res) => {
  if (!verifySignature(req)) return res.sendStatus(401);
  res.sendStatus(200);
  const body = req.body;
  if (body.object !== "instagram") return;
  for (const entry of body.entry || []) {
    for (const ch of entry.changes || [])
      if (ch.field === "comments") handleComment(ch.value).catch((e) => console.error("[comment]", e.message));
    for (const ev of entry.messaging || [])
      if (ev.postback) handlePostback(ev).catch((e) => console.error("[postback]", e.message));
  }
});

app.get("/", (_req, res) => res.send("IG comment->DM bot running ✅"));
app.get("/privacy", (_req, res) =>
  res.send("Privacy Policy: Ye bot sirf comment aur DM automation ke liye data process karta hai. Koi data third party ko nahi bechta."));

app.get("/health", (_req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));

async function verifyAccount() {
  try {
    const d = await api("GET", `/${IG_USER_ID}?fields=username`);
    const ok = !IG_USERNAME || !d.username || d.username === IG_USERNAME;
    console.log(`[startup] token OK -> @${d.username || "?"} (${IS_FB_TOKEN ? "Unified/EAA, graph.facebook.com" : "Instagram login, graph.instagram.com"})${ok ? "" : "  WARNING: IG_USERNAME match nahi karta"}`);
  } catch (e) {
    console.error("[startup] TOKEN/ID CHECK FAIL:", e.message);
  }
}

app.listen(PORT, () => {
  console.log(`Server on :${PORT}`);
  setTimeout(verifyAccount, 500);
  if (!IS_FB_TOKEN) {
    // IGAA token: startup ke baad ek baar, phir har 24 ghante refresh (har refresh se 60 din aur)
    setTimeout(refreshToken, Number(process.env.TOKEN_REFRESH_DELAY_MS || 60000));
    setInterval(refreshToken, 24 * 3600 * 1000);
  }
});
