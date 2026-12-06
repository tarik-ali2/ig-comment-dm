// Instagram ManyChat-style: comment -> public reply (@mention) + DM button -> follow gate -> deliver
// Rules DB (Postgres/Neon) me rehte hain aur /admin dashboard se edit hote hain — bina redeploy turant effect.
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
try { require("dotenv").config(); } catch (_) {}
const { matchRule, addUtm } = require("./lib/rules");
const { openStore } = require("./lib/store");
const { makeRedactor, dbPassword } = require("./lib/security");
const { createAdmin } = require("./lib/admin");

const { APP_SECRET, VERIFY_TOKEN, IG_ACCESS_TOKEN, IG_USER_ID, PORT = 3000, DATABASE_URL, ADMIN_PASSWORD } = process.env;
// EAA... = Unified/Facebook-login (system user) token -> graph.facebook.com
// IGAA... = Instagram-login token -> graph.instagram.com
const IS_FB_TOKEN = (IG_ACCESS_TOKEN || "").startsWith("EAA");
const GRAPH_BASE = process.env.GRAPH_BASE || (IS_FB_TOKEN ? "https://graph.facebook.com" : "https://graph.instagram.com");
const GRAPH_VERSION = process.env.GRAPH_VERSION || (IS_FB_TOKEN ? "v27.0" : "v21.0");
let IG_USERNAME = process.env.IG_USERNAME || "";

for (const [k, v] of Object.entries({ APP_SECRET, VERIFY_TOKEN, IG_ACCESS_TOKEN, IG_USER_ID })) {
  if (!v) { console.error(`Missing env: ${k}`); process.exit(1); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const APP_SECRETS = String(APP_SECRET || "").split(",").map((x) => x.trim()).filter(Boolean);

// ---------- token (60 din ka long-lived token, auto-refresh) ----------
const TOKEN_FILE = path.join(__dirname, "data", "token.json");
const fingerprint = (t) => crypto.createHash("sha256").update(t).digest("hex").slice(0, 16);
let TOKEN = IG_ACCESS_TOKEN;
try {
  // refreshed token file tabhi use hoti hai jab .env ka token wahi ho jisse wo bani thi
  const s = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
  if (s.token && s.origin === fingerprint(IG_ACCESS_TOKEN)) TOKEN = s.token;
} catch (_) {}

// logs, events aur UI me kabhi koi secret na jaye
const redact = makeRedactor(() => [TOKEN, IG_ACCESS_TOKEN, ...APP_SECRETS, ADMIN_PASSWORD, DATABASE_URL, dbPassword(DATABASE_URL)]);
const log = (...a) => console.log(redact(a.join(" ")));
const logErr = (...a) => console.error(redact(a.join(" ")));

// ---------- database ----------
const store = openStore({ databaseUrl: DATABASE_URL });
let storeOk = false;
const storeReady = (async () => {
  for (let i = 1; ; i++) {
    try {
      const r = await store.init(path.join(__dirname, "rules.json"));
      storeOk = true;
      log(store.kind === "postgres" ? "[db] Postgres connected" : "[db] DATABASE_URL nahi hai -> memory DB (restart pe dashboard ke changes chale jayenge)");
      if (r.seeded) log(`[db] rules.json se ${r.seeded} rule seed kiye`);
      return;
    } catch (e) {
      logErr(`[db] connect fail (try ${i}):`, e.message);
      await sleep(Math.min(30000, 2000 * i));
    }
  }
})();
// Render free sleep se uthte waqt pehla webhook DB connect hone tak ruk jaye (event miss na ho)
function ready(ms = 20000) {
  if (storeOk) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("database ready nahi hua")), ms);
    storeReady.then(() => { clearTimeout(t); resolve(); });
  });
}

function event(type, { rule, ok = true, username, igsid, detail } = {}) {
  ready()
    .then(() => store.addEvent({ type, ok, rule_id: rule && rule.id, username, igsid, detail: detail == null ? null : redact(detail).slice(0, 500) }))
    .catch((e) => logErr("[event]", e.message));
}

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
    const days = Math.round((d.expires_in || 0) / 86400);
    log(`[token] refreshed, valid ~${days} din`);
    event("token_refreshed", { detail: `~${days} din valid` });
  } catch (e) {
    logErr("[token] refresh fail (token 24 ghante se purana aur expire nahi hona chahiye):", e.message);
    event("token_refresh_failed", { ok: false, detail: e.message });
  }
}

const app = express();
app.set("trust proxy", 1); // Render proxy ke peeche https/secure cookie sahi pehchane
app.use(express.json({ limit: "200kb", verify: (req, _res, buf) => { req.rawBody = buf; } }));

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
const fill = (s, vars) => String(s || "").replace(/{{(\w+)}}/g, (_, k) => vars[k] ?? "");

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
    try { IG_USERNAME = (await api("GET", `/${IG_USER_ID}?fields=username`)).username || ""; } catch (e) { logErr("[username]", e.message); }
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

// ---------- flow steps ----------
const openingMsg = (rule) =>
  buttonMsg(rule.opening_message, [postbackBtn(rule.opening_button_label || "Yes, send it", `OPEN:${rule.id}`)]);

async function followGateMsg(rule, textOverride) {
  return buttonMsg(textOverride || rule.follow_message, [
    { type: "web_url", url: await profileUrl(), title: (rule.follow_profile_label || "View profile").slice(0, 20) },
    postbackBtn(rule.follow_confirm_label || "I've followed", `CHECK:${rule.id}`),
  ]);
}

function stepMessage(step, rule) {
  if (step.type === "text") return step.text ? { text: step.text } : null;
  if (step.type === "link_button" || step.type === "button") {
    if (!step.url) return null;
    const url = rule.utm ? addUtm(step.url, rule.name) : step.url;
    return buttonMsg(step.text || "👇", [{ type: "web_url", url, title: (step.title || "Open").slice(0, 20) }]);
  }
  if (["image", "video", "audio", "file"].includes(step.type) && step.url)
    return { attachment: { type: step.type, payload: { url: step.url } } };
  return null;
}

async function deliver(igsid, rule) {
  let sent = 0, failed = 0;
  for (const step of rule.delivery_steps || []) {
    const msg = stepMessage(step, rule);
    if (!msg) continue;
    try { await send({ id: igsid }, msg); sent++; }
    catch (e) {
      failed++;
      logErr("[deliver]", step.type, e.message);
      event("deliver_failed", { rule, igsid, ok: false, detail: `${step.type}: ${e.message}` });
    }
    await sleep(700);
  }
  event("delivered", { rule, igsid, ok: failed === 0, detail: `${sent} message bheje${failed ? `, ${failed} fail` : ""}` });
}

// ---------- event handlers ----------
async function handleComment(c) {
  const { id: commentId, text, from = {}, media } = c;
  if (!commentId || alreadyHandled("c:" + commentId)) return;
  if (from.id === IG_USER_ID) return; // apne hi reply pe loop nahi

  await ready();
  const rule = matchRule(await store.listRules(), text, media && media.id);
  if (!rule) return;
  log(`[match] ${rule.id} @${from.username}: ${text}`);
  const username = from.username || "";
  store.incrementTrigger(rule.id).catch((e) => logErr("[trigger_count]", e.message));
  event("comment_matched", { rule, username, detail: String(text || "").slice(0, 200) });

  // Public reply (@mention) aur DM dono TURANT, parallel me
  const tasks = [send({ comment_id: commentId }, openingMsg(rule))];
  if (rule.public_replies && rule.public_replies.length)
    tasks.push(publicReply(commentId, fill(pick(rule.public_replies), { username })));

  const [dm, pub] = await Promise.allSettled(tasks);
  if (dm.status === "fulfilled") { log(`[dm sent] @${username}`); event("dm_sent", { rule, username }); }
  else { logErr(`[dm failed] ${dm.reason.message}`); event("dm_failed", { rule, username, ok: false, detail: dm.reason.message }); }
  if (pub) {
    if (pub.status === "fulfilled") { log("[public reply sent]"); event("public_reply_sent", { rule, username }); }
    else { logErr(`[public reply failed] ${pub.reason.message}`); event("public_reply_failed", { rule, username, ok: false, detail: pub.reason.message }); }
  }
}

async function handlePostback(ev) {
  const igsid = ev.sender && ev.sender.id;
  const pb = ev.postback || {};
  if (!igsid || igsid === IG_USER_ID || !pb.payload) return;
  if (pb.mid && alreadyHandled("p:" + pb.mid)) return;

  const [action, ruleId] = String(pb.payload).split(":");
  await ready();
  const rule = await store.getRule(ruleId);
  if (!rule) {
    logErr("[postback] rule not found:", ruleId);
    return event("rule_missing", { igsid, ok: false, detail: `Button ki automation nahi mili (${ruleId})` });
  }
  if (!rule.enabled || rule.draft) {
    log(`[postback] ${rule.id} off hai, skip`);
    return event("rule_off", { rule, igsid, ok: false, detail: "Automation off hai, button ignore kiya" });
  }

  if (action === "OPEN") {
    if (rule.require_follow) {
      // pehle hi follow kar chuka hai to seedha de do
      try { if (await isFollowing(igsid)) return deliver(igsid, rule); } catch (_) {}
      await send({ id: igsid }, await followGateMsg(rule));
      return event("follow_gate", { rule, igsid, detail: "Follow karne ko bola" });
    }
    return deliver(igsid, rule);
  }

  if (action === "CHECK") {
    let following = false;
    try { following = await isFollowing(igsid); }
    catch (e) {
      logErr("[follow check]", e.message);
      event("follow_check_error", { rule, igsid, ok: false, detail: e.message });
    }
    if (following) return deliver(igsid, rule);
    await send({ id: igsid }, await followGateMsg(rule, rule.not_followed_message));
    event("not_following", { rule, igsid, detail: "Follow nahi mila, dobara bola" });
  }
}

// ---------- webhook (public) ----------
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
      if (ch.field === "comments") handleComment(ch.value).catch((e) => {
        logErr("[comment]", e.message);
        event("comment_error", { ok: false, detail: e.message });
      });
    for (const ev of entry.messaging || [])
      if (ev.postback) handlePostback(ev).catch((e) => {
        logErr("[postback]", e.message);
        event("postback_error", { ok: false, igsid: ev.sender && ev.sender.id, detail: e.message });
      });
  }
});

app.get("/", (_req, res) => res.send("IG comment->DM bot running ✅"));
app.get("/privacy", (_req, res) =>
  res.send("Privacy Policy: Ye bot sirf comment aur DM automation ke liye data process karta hai. Koi data third party ko nahi bechta."));

app.get("/health", (_req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()), db: storeOk ? store.kind : "connecting" }));

// ---------- admin dashboard ----------
let tokenCache = { t: 0, v: null };
async function tokenStatus() {
  if (tokenCache.v && Date.now() - tokenCache.t < 60 * 1000) return tokenCache.v;
  let v;
  try {
    const d = await api("GET", `/${IG_USER_ID}?fields=username`);
    v = { token: "OK", username: d.username || IG_USERNAME };
  } catch (e) {
    v = { token: "FAIL", error: redact(e.message).slice(0, 200) };
  }
  tokenCache = { t: Date.now(), v };
  return v;
}

async function getStatus(req) {
  const tok = await tokenStatus();
  const db = { kind: store.kind, ok: false };
  try { await store.ping(); db.ok = true; } catch (e) { db.error = redact(e.message).slice(0, 200); }
  const base = `${req.protocol}://${req.get("host")}`;
  return {
    account: tok.username || IG_USERNAME,
    token: tok.token,
    token_error: tok.error || null,
    token_mode: IS_FB_TOKEN ? "EAA (Unified login)" : "IGAA (Instagram login)",
    db,
    webhook_url: `${base}/webhook`,
    health_url: `${base}/health`,
    uptime: Math.round(process.uptime()),
  };
}

app.use(createAdmin({
  store, ready, api, igUserId: IG_USER_ID, adminPassword: ADMIN_PASSWORD, appSecret: APP_SECRET, getStatus, redact, logErr,
}));

async function verifyAccount() {
  try {
    const d = await api("GET", `/${IG_USER_ID}?fields=username`);
    const ok = !IG_USERNAME || !d.username || d.username === IG_USERNAME;
    log(`[startup] token OK -> @${d.username || "?"} (${IS_FB_TOKEN ? "Unified/EAA, graph.facebook.com" : "Instagram login, graph.instagram.com"})${ok ? "" : "  WARNING: IG_USERNAME match nahi karta"}`);
    event("startup_check", { detail: `token OK -> @${d.username || "?"}` });
  } catch (e) {
    logErr("[startup] TOKEN/ID CHECK FAIL:", e.message);
    event("startup_check", { ok: false, detail: `TOKEN/ID CHECK FAIL: ${e.message}` });
  }
}

const pruneEvents = () => ready().then(() => store.pruneEvents(90)).catch((e) => logErr("[prune]", e.message));

app.listen(PORT, () => {
  log(`Server on :${PORT}`);
  if (!ADMIN_PASSWORD) log("[admin] ADMIN_PASSWORD nahi hai -> /admin dashboard band");
  setTimeout(verifyAccount, 500);
  setTimeout(pruneEvents, 10 * 1000);
  setInterval(pruneEvents, 24 * 3600 * 1000); // events 90 din tak rakhte hain
  if (!IS_FB_TOKEN) {
    // IGAA token: startup ke baad ek baar, phir har 24 ghante refresh (har refresh se 60 din aur)
    setTimeout(refreshToken, Number(process.env.TOKEN_REFRESH_DELAY_MS || 60000));
    setInterval(refreshToken, 24 * 3600 * 1000);
  }
});
