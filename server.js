// Click Bro — Instagram comment -> public reply (@mention) + DM button -> follow gate -> deliver
// Rules DB (Postgres/Neon) me rehte hain aur /admin dashboard se edit hote hain — bina redeploy turant effect.
// Multi-account base: webhook ka entry.id -> ig_accounts row (token DB me encrypted) -> usi account ke rules + token.
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
try { require("dotenv").config(); } catch (_) {}
const { matchRule, addUtm } = require("./lib/rules");
const { openStore } = require("./lib/store");
const { makeRedactor, dbPassword, tokenKey, encryptToken, decryptToken, fingerprint } = require("./lib/security");
const { tokenKind, graphTarget, resolveAccount, publicAccount } = require("./lib/accounts");
const { createAdmin } = require("./lib/admin");

const { APP_SECRET, VERIFY_TOKEN, IG_ACCESS_TOKEN, IG_USER_ID, PORT = 3000, DATABASE_URL, ADMIN_PASSWORD, TOKEN_ENC_KEY } = process.env;

for (const [k, v] of Object.entries({ APP_SECRET, VERIFY_TOKEN, IG_ACCESS_TOKEN, IG_USER_ID })) {
  if (!v) { console.error(`Missing env: ${k}`); process.exit(1); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const APP_SECRETS = String(APP_SECRET || "").split(",").map((x) => x.trim()).filter(Boolean);

const ENC_KEY = tokenKey(TOKEN_ENC_KEY || APP_SECRET); // ig_accounts.token_enc ki key
const OWNER = { id: "u_owner", name: "Owner", role: "owner" };

// ---------- .env wala (primary) account ----------
// EAA... = Unified/Facebook-login token -> graph.facebook.com | IGAA... = Instagram-login token -> graph.instagram.com (60 din, auto-refresh)
const TOKEN_FILE = path.join(__dirname, "data", "token.json");
const ORIGIN = fingerprint(IG_ACCESS_TOKEN);
let envToken = IG_ACCESS_TOKEN;
try {
  // refreshed token file tabhi use hoti hai jab .env ka token wahi ho jisse wo bani thi
  const s = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
  if (s.token && s.origin === ORIGIN) envToken = s.token;
} catch (_) {}

const accounts = new Map(); // id -> { id, ig_user_id, username, token, kind, enabled } (token sirf memory me, DB me encrypted)
// DB connect hone se pehle bhi startup check / refresh .env wale account se chal sake
let primary = { id: null, ig_user_id: IG_USER_ID, username: process.env.IG_USERNAME || "", token: envToken, kind: tokenKind(IG_ACCESS_TOKEN), enabled: true };

// logs, events aur UI me kabhi koi secret na jaye
const redact = makeRedactor(() => [
  IG_ACCESS_TOKEN, primary.token, ...[...accounts.values()].map((a) => a.token),
  ...APP_SECRETS, ADMIN_PASSWORD, TOKEN_ENC_KEY, DATABASE_URL, dbPassword(DATABASE_URL),
]);
const log = (...a) => console.log(redact(a.join(" ")));
const logErr = (...a) => console.error(redact(a.join(" ")));

// ---------- database ----------
const store = openStore({ databaseUrl: DATABASE_URL });
let storeOk = false;
async function loadAccounts() {
  const next = new Map();
  for (const r of await store.listAccounts()) {
    let token;
    try { token = decryptToken(ENC_KEY, r.token_enc); }
    catch (_) { logErr(`[account] @${r.username || r.ig_user_id}: token decrypt nahi hua (TOKEN_ENC_KEY badla?), skip`); continue; }
    next.set(r.id, { id: r.id, ig_user_id: r.ig_user_id, username: r.username || "", token, kind: r.token_kind || tokenKind(token), enabled: r.enabled !== false });
  }
  accounts.clear();
  for (const [k, v] of next) accounts.set(k, v);
}

const storeReady = (async () => {
  for (let i = 1; ; i++) {
    try {
      await store.migrate();
      // DB me pehle se refresh hua token (isi .env token se bana) ho to wahi, warna .env / file wala
      const envAcct = primary, startToken = envAcct.token;
      let token = startToken;
      const prev = await store.getAccountByIgUserId(IG_USER_ID);
      if (prev && prev.token_origin === ORIGIN && primary.token === envToken) {
        try { token = decryptToken(ENC_KEY, prev.token_enc); } catch (_) { log("[account] saved token decrypt nahi hua -> .env wala token use"); }
      }
      const r = await store.bootstrap({
        owner: OWNER, seedFile: path.join(__dirname, "rules.json"),
        account: { ig_user_id: IG_USER_ID, username: primary.username, token_enc: encryptToken(ENC_KEY, token), token_origin: ORIGIN, token_kind: tokenKind(token) },
      });
      await loadAccounts();
      const next = accounts.get(r.account.id) || { ...envAcct, id: r.account.id, token };
      if (!next.username) next.username = envAcct.username;
      // setup ke beech token refresh ho gaya ho to wahi naya token rakho (DB me bhi)
      if (envAcct.token !== startToken) {
        next.token = envAcct.token;
        await store.updateAccountToken(next.id, encryptToken(ENC_KEY, next.token));
      }
      primary = next;
      storeOk = true;
      log(store.kind === "postgres" ? "[db] Postgres connected" : "[db] DATABASE_URL nahi hai -> memory DB (restart pe dashboard ke changes chale jayenge)");
      log(`[account] ${accounts.size} Instagram account connected (primary @${primary.username || primary.ig_user_id})`);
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

function event(type, { account, rule, ok = true, username, igsid, detail } = {}) {
  ready()
    .then(() => store.addEvent({
      type, ok, ig_account_id: (account && account.id) || (rule && rule.ig_account_id) || null,
      rule_id: rule && rule.id, username, igsid, detail: detail == null ? null : redact(detail).slice(0, 500),
    }))
    .catch((e) => logErr("[event]", e.message));
}

async function refreshToken() {
  await ready().catch(() => {}); // DB / account load ke beech refresh na ho (warna naya token kho sakta hai)
  const acct = primary;
  if (acct.kind === "EAA") return; // system-user token (EAA) expire nahi hota, refresh ki zarurat nahi
  try {
    const { base } = graphTarget("IGAA");
    const r = await fetch(`${base}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(acct.token)}`);
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.access_token) throw new Error(JSON.stringify(d));
    const target = primary; // request ke beech DB wala account aa gaya ho to usi pe lagao
    acct.token = target.token = d.access_token;
    try {
      fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
      fs.writeFileSync(TOKEN_FILE, JSON.stringify({ token: target.token, origin: ORIGIN, refreshedAt: new Date().toISOString() }));
    } catch (_) {}
    // DB me bhi (encrypted) taaki Render restart/redeploy ke baad bhi naya token mile
    if (target.id) await store.updateAccountToken(target.id, encryptToken(ENC_KEY, target.token)).catch((e) => logErr("[token] DB save fail:", e.message));
    const days = Math.round((d.expires_in || 0) / 86400);
    log(`[token] refreshed, valid ~${days} din`);
    event("token_refreshed", { account: target, detail: `~${days} din valid` });
  } catch (e) {
    logErr("[token] refresh fail (token 24 ghante se purana aur expire nahi hona chahiye):", e.message);
    event("token_refresh_failed", { account: acct, ok: false, detail: e.message });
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

// har call us account ke token + uske Graph host/version se
async function graph(acct, method, pathname, body) {
  const { base, version } = graphTarget(acct.kind);
  const res = await fetch(`${base}/${version}${pathname}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${acct.token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Graph ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

// recipient: {id: IGSID} (button/postback ke baad) ya {comment_id} (private reply)
const send = (acct, recipient, message) => graph(acct, "POST", `/${acct.ig_user_id}/messages`, { recipient, message });
const publicReply = (acct, commentId, text) => graph(acct, "POST", `/${commentId}/replies`, { message: text });

async function profileUrl(acct) {
  if (!acct.username) {
    try { acct.username = (await graph(acct, "GET", `/${acct.ig_user_id}?fields=username`)).username || ""; } catch (e) { logErr("[username]", e.message); }
  }
  return `https://www.instagram.com/${acct.username}/`;
}

const buttonMsg = (text, buttons) => ({
  attachment: { type: "template", payload: { template_type: "button", text, buttons } },
});
const postbackBtn = (title, payload) => ({ type: "postback", title: title.slice(0, 20), payload });

async function isFollowing(acct, igsid) {
  const d = await graph(acct, "GET", `/${igsid}?fields=is_user_follow_business`);
  return d.is_user_follow_business === true;
}

// ---------- flow steps ----------
const openingMsg = (rule) =>
  buttonMsg(rule.opening_message, [postbackBtn(rule.opening_button_label || "Yes, send it", `OPEN:${rule.id}`)]);

async function followGateMsg(acct, rule, textOverride) {
  return buttonMsg(textOverride || rule.follow_message, [
    { type: "web_url", url: await profileUrl(acct), title: (rule.follow_profile_label || "View profile").slice(0, 20) },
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

async function deliver(acct, igsid, rule) {
  let sent = 0, failed = 0;
  for (const step of rule.delivery_steps || []) {
    const msg = stepMessage(step, rule);
    if (!msg) continue;
    try { await send(acct, { id: igsid }, msg); sent++; }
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
async function handleComment(acct, c) {
  const { id: commentId, text, from = {}, media } = c;
  if (!commentId || alreadyHandled("c:" + commentId)) return;
  if (from.id === acct.ig_user_id) return; // apne hi reply pe loop nahi

  const rule = matchRule(await store.listRules({ accountId: acct.id }), text, media && media.id);
  if (!rule) return;
  log(`[match] ${rule.id} @${from.username}: ${text}`);
  const username = from.username || "";
  store.incrementTrigger(rule.id).catch((e) => logErr("[trigger_count]", e.message));
  event("comment_matched", { rule, username, detail: String(text || "").slice(0, 200) });

  // Public reply (@mention) aur DM dono TURANT, parallel me
  const tasks = [send(acct, { comment_id: commentId }, openingMsg(rule))];
  if (rule.public_replies && rule.public_replies.length)
    tasks.push(publicReply(acct, commentId, fill(pick(rule.public_replies), { username })));

  const [dm, pub] = await Promise.allSettled(tasks);
  if (dm.status === "fulfilled") { log(`[dm sent] @${username}`); event("dm_sent", { rule, username }); }
  else { logErr(`[dm failed] ${dm.reason.message}`); event("dm_failed", { rule, username, ok: false, detail: dm.reason.message }); }
  if (pub) {
    if (pub.status === "fulfilled") { log("[public reply sent]"); event("public_reply_sent", { rule, username }); }
    else { logErr(`[public reply failed] ${pub.reason.message}`); event("public_reply_failed", { rule, username, ok: false, detail: pub.reason.message }); }
  }
}

async function handlePostback(acct, ev) {
  const igsid = ev.sender && ev.sender.id;
  const pb = ev.postback || {};
  if (!igsid || igsid === acct.ig_user_id || !pb.payload) return;
  if (pb.mid && alreadyHandled("p:" + pb.mid)) return;

  const [action, ruleId] = String(pb.payload).split(":");
  const found = await store.getRule(ruleId);
  // dusre account ki automation ka button is account pe nahi chalta
  const rule = found && (!found.ig_account_id || found.ig_account_id === acct.id) ? found : null;
  if (!rule) {
    logErr("[postback] rule not found:", ruleId);
    return event("rule_missing", { account: acct, igsid, ok: false, detail: `Button ki automation nahi mili (${ruleId})` });
  }
  if (!rule.enabled || rule.draft) {
    log(`[postback] ${rule.id} off hai, skip`);
    return event("rule_off", { rule, igsid, ok: false, detail: "Automation off hai, button ignore kiya" });
  }

  if (action === "OPEN") {
    if (rule.require_follow) {
      // pehle hi follow kar chuka hai to seedha de do
      try { if (await isFollowing(acct, igsid)) return deliver(acct, igsid, rule); } catch (_) {}
      await send(acct, { id: igsid }, await followGateMsg(acct, rule));
      return event("follow_gate", { rule, igsid, detail: "Follow karne ko bola" });
    }
    return deliver(acct, igsid, rule);
  }

  if (action === "CHECK") {
    let following = false;
    try { following = await isFollowing(acct, igsid); }
    catch (e) {
      logErr("[follow check]", e.message);
      event("follow_check_error", { rule, igsid, ok: false, detail: e.message });
    }
    if (following) return deliver(acct, igsid, rule);
    await send(acct, { id: igsid }, await followGateMsg(acct, rule, rule.not_followed_message));
    event("not_following", { rule, igsid, detail: "Follow nahi mila, dobara bola" });
  }
}

// ---------- webhook (public) ----------
app.get("/webhook", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === VERIFY_TOKEN)
    return res.status(200).send(req.query["hub.challenge"]);
  res.sendStatus(403);
});

let warnedFallback = false;
async function handleEntry(entry) {
  const comments = (entry.changes || []).filter((ch) => ch.field === "comments");
  const postbacks = (entry.messaging || []).filter((ev) => ev.postback);
  if (!comments.length && !postbacks.length) return;

  await ready();
  const { account: acct, matched } = resolveAccount([...accounts.values()], entry.id);
  if (!acct) {
    log(`[webhook] account ${entry.id} connected nahi hai, skip`);
    return event("account_unknown", { ok: false, detail: `Webhook account ${entry.id} connected nahi hai` });
  }
  if (!matched && entry.id && !warnedFallback) {
    warnedFallback = true;
    log(`[webhook] entry.id ${entry.id} kisi account se match nahi hua -> akela account @${acct.username || acct.ig_user_id} use kiya`);
  }
  for (const ch of comments) handleComment(acct, ch.value).catch((e) => {
    logErr("[comment]", e.message);
    event("comment_error", { account: acct, ok: false, detail: e.message });
  });
  for (const ev of postbacks) handlePostback(acct, ev).catch((e) => {
    logErr("[postback]", e.message);
    event("postback_error", { account: acct, ok: false, igsid: ev.sender && ev.sender.id, detail: e.message });
  });
}

app.post("/webhook", (req, res) => {
  if (!verifySignature(req)) return res.sendStatus(401);
  res.sendStatus(200);
  const body = req.body;
  if (body.object !== "instagram") return;
  for (const entry of body.entry || []) handleEntry(entry).catch((e) => {
    logErr("[webhook]", e.message);
    event("webhook_error", { ok: false, detail: e.message });
  });
});

app.get("/", (_req, res) => res.send("Click Bro — IG comment->DM bot running ✅"));
app.get("/privacy", (_req, res) =>
  res.send("Privacy Policy: Ye bot sirf comment aur DM automation ke liye data process karta hai. Koi data third party ko nahi bechta."));

app.get("/health", (_req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()), db: storeOk ? store.kind : "connecting" }));

// ---------- admin dashboard ----------
let tokenCache = { t: 0, v: null };
async function tokenStatus() {
  if (tokenCache.v && Date.now() - tokenCache.t < 60 * 1000) return tokenCache.v;
  let v;
  try {
    const d = await graph(primary, "GET", `/${primary.ig_user_id}?fields=username`);
    v = { token: "OK", username: d.username || primary.username };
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
    account: tok.username || primary.username,
    accounts: accounts.size,
    token: tok.token,
    token_error: tok.error || null,
    token_mode: primary.kind === "EAA" ? "EAA (Unified login)" : "IGAA (Instagram login)",
    db,
    webhook_url: `${base}/webhook`,
    health_url: `${base}/health`,
    uptime: Math.round(process.uptime()),
  };
}

// dashboard abhi primary (.env wale) account ko manage karta hai; baaki accounts ke liye base taiyaar hai
app.use(createAdmin({
  store, ready, adminPassword: ADMIN_PASSWORD, appSecret: APP_SECRET, getStatus, redact, logErr,
  account: () => primary,
  graph: (method, pathname, body) => graph(primary, method, pathname, body),
  listAccounts: async () => (await store.listAccounts()).map((a) => publicAccount(a, primary.id)),
}));

async function verifyAccount() {
  const acct = primary;
  const envName = process.env.IG_USERNAME || "";
  try {
    const d = await graph(acct, "GET", `/${acct.ig_user_id}?fields=username`);
    const ok = !envName || !d.username || d.username === envName;
    if (d.username && !acct.username) {
      acct.username = d.username;
      if (acct.id) store.setAccountUsername(acct.id, d.username).catch(() => {});
    }
    log(`[startup] token OK -> @${d.username || "?"} (${acct.kind === "EAA" ? "Unified/EAA, graph.facebook.com" : "Instagram login, graph.instagram.com"})${ok ? "" : "  WARNING: IG_USERNAME match nahi karta"}`);
    event("startup_check", { account: acct, detail: `token OK -> @${d.username || "?"}` });
  } catch (e) {
    logErr("[startup] TOKEN/ID CHECK FAIL:", e.message);
    event("startup_check", { account: acct, ok: false, detail: `TOKEN/ID CHECK FAIL: ${e.message}` });
  }
}

const pruneEvents = () => ready().then(() => store.pruneEvents(90)).catch((e) => logErr("[prune]", e.message));

app.listen(PORT, () => {
  log(`Server on :${PORT}`);
  if (!ADMIN_PASSWORD) log("[admin] ADMIN_PASSWORD nahi hai -> /admin dashboard band");
  setTimeout(verifyAccount, 500);
  setTimeout(pruneEvents, 10 * 1000);
  setInterval(pruneEvents, 24 * 3600 * 1000); // events 90 din tak rakhte hain
  if (tokenKind(IG_ACCESS_TOKEN) === "IGAA") {
    // IGAA token: startup ke baad ek baar, phir har 24 ghante refresh (har refresh se 60 din aur)
    setTimeout(refreshToken, Number(process.env.TOKEN_REFRESH_DELAY_MS || 60000));
    setInterval(refreshToken, 24 * 3600 * 1000);
  }
});
