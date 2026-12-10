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
const { createAdmin, createSession, getSession, SESSION_COOKIE } = require("./lib/admin");
const { CONTACT_TYPES, dayKey, isBot } = require("./lib/analytics");
const { isOptOut, isOptIn, envNum, envOn, warmupLimit, stepDelayMs, createPacer, createDailyCap } = require("./lib/safety");

const { APP_SECRET, VERIFY_TOKEN, IG_ACCESS_TOKEN, IG_USER_ID, PORT = 3000, DATABASE_URL, ADMIN_PASSWORD, TOKEN_ENC_KEY } = process.env;

for (const [k, v] of Object.entries({ APP_SECRET, VERIFY_TOKEN, IG_ACCESS_TOKEN, IG_USER_ID, ADMIN_PASSWORD })) {
  if (!v) { console.error(`Missing env: ${k}`); process.exit(1); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const APP_SECRETS = String(APP_SECRET || "").split(",").map((x) => x.trim()).filter(Boolean);

// Meta-safe sending (README "Account safety"). Ye hamare conservative defaults hain, Meta ke official numbers nahi.
const SAFETY = {
  gapMs: envNum(process.env.DM_GAP_MS, 2000),            // ek account se do comment-DM ke beech kam se kam (2-3 sec)
  hourlyLimit: envNum(process.env.DM_HOURLY_LIMIT, 200), // ghante me max comment-DM (Meta cap 750); zyada aaye to line me rukte hain
  dailyLimit: envNum(process.env.DM_DAILY_LIMIT, 1000),  // din me max comment-DM (0 = no limit); upar wale skip + log
  stepDelayMs: envNum(process.env.DM_STEP_DELAY_MS, 1000), // delivery messages ke beech (1-2 sec)
  warmup: envOn(process.env.DM_WARMUP),                  // naya account: din 1-2: 100, 3-4: 200, 5-7: 400
};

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

// dashboard ka "abhi manage kar raha account": primary ke alawa koi bhi connected account.
// primary hamesha enabled rehta hai (disconnect ke aage guard hai); activeId primary ho to primary hi use hota hai.
let activeId = null; // account id, ya null = primary
const activeAccount = () => (activeId && activeId !== primary.id ? (accounts.get(activeId) || primary) : primary);

async function activateAccount(id) {
  if (id == null || String(id) === String(primary.id)) { activeId = null; return primary; } // primary
  const row = accounts.get(id);
  if (!row) { const err = new Error("account connected nahi hai (disconnect hai ya nahi hai)"); err.status = 400; throw err; }
  activeId = String(id);
  if (row.enabled === false) { await store.setAccountEnabled(id, true); row.enabled = true; }
  return row;
}

// OAuth / reconnect: DB row ko decrypt karke memory me laao, phir active banao
async function connectAccount(id) {
  const row = await store.getAccount(id);
  if (!row) { const err = new Error("account nahi mila"); err.status = 404; throw err; }
  if (String(row.id) === String(primary.id)) return activateAccount(primary.id);
  let token;
  try { token = decryptToken(ENC_KEY, row.token_enc); }
  catch (_) { const err = new Error("token decrypt nahi hua (TOKEN_ENC_KEY badli?), reconnect karo"); err.status = 400; throw err; }
  accounts.set(row.id, { id: row.id, ig_user_id: row.ig_user_id, username: row.username || "", token, kind: row.token_kind || tokenKind(token), enabled: true,
    connectedAt: row.created_at ? new Date(row.created_at).getTime() : NaN });
  await store.setAccountEnabled(row.id, true);
  activeId = String(row.id);
  log(`[account] @${row.username || row.ig_user_id} connected`);
  return accounts.get(row.id);
}

async function disconnectAccount(id) {
  if (String(id) === String(primary.id)) throw new Error("primary (.env) account disconnect nahi ho sakta — .env se hatao");
  await store.setAccountEnabled(id, false);
  accounts.delete(id);
  if (activeId === String(id)) activeId = null;
  log(`[account] ${String(id)} disconnected (rules/logs save rehte hain; reconnect pe phir active)`);
}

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
    next.set(r.id, { id: r.id, ig_user_id: r.ig_user_id, username: r.username || "", token, kind: r.token_kind || tokenKind(token), enabled: r.enabled !== false,
      connectedAt: r.created_at ? new Date(r.created_at).getTime() : NaN }); // warm-up ke liye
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

// Tracked types: comment_received, public_reply_sent, dm_sent, button_opened, follow_check_failed,
// follow_check_passed, delivered, link_clicked, error (+ "system" for startup/token). Event + daily rollup + contact update.
function event(type, { account, rule, ok = true, username, igsid, mediaId, detail } = {}) {
  const accountId = (account && account.id) || (rule && rule.ig_account_id) || null;
  ready()
    .then(async () => {
      await store.recordEvent({
        type, ok: type === "error" ? false : ok, ig_account_id: accountId, rule_id: rule && rule.id, media_id: mediaId,
        username, igsid, detail: detail == null ? null : redact(detail).slice(0, 500),
      });
      if (CONTACT_TYPES.has(type) && accountId && igsid)
        await store.contactEvent(type, { accountId, igsid, username, ruleId: rule && rule.id });
    })
    .catch((e) => logErr("[event]", e.message));
}
const fail = (where, opts, message) => event("error", { ...opts, detail: `${where}: ${message}` });

async function refreshToken() {
  await ready().catch(() => {}); // DB / account load ke beech refresh na ho (warna naya token kho sakta hai)
  // har connected (enabled) IGAA account ka token refresh (EAA expire nahi hota). Primary (.env wala) ke liye token file bhi.
  const targets = [primary, ...[...accounts.values()].filter((a) => a.enabled && a.id !== primary.id)];
  for (const acct of targets) {
    if (acct.kind !== "IGAA") continue; // system-user token (EAA) refresh nahi hota
    const isPrimary = acct.id === primary.id || !acct.id;
    try {
      const { base } = graphTarget("IGAA");
      const r = await fetch(`${base}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(acct.token)}`);
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.access_token) throw new Error(JSON.stringify(d));
      acct.token = d.access_token;
      if (isPrimary) {
        // .env wale account ka refreshed token file me bhi (fingerprint-based), DB me bhi
        try {
          fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
          fs.writeFileSync(TOKEN_FILE, JSON.stringify({ token: acct.token, origin: ORIGIN, refreshedAt: new Date().toISOString() }));
        } catch (_) {}
        if (primary.id) await store.updateAccountToken(primary.id, encryptToken(ENC_KEY, acct.token)).catch((e) => logErr("[token] DB save fail:", e.message));
      } else {
        await store.updateAccountToken(acct.id, encryptToken(ENC_KEY, acct.token)).catch((e) => logErr("[token] DB save fail:", e.message));
      }
      const days = Math.round((d.expires_in || 0) / 86400);
      log(`[token] @${acct.username || acct.ig_user_id || "?"} refreshed, valid ~${days} din`);
      event("system", { account: acct, detail: `Token refresh: ~${days} din valid` });
    } catch (e) {
      logErr(`[token] @${acct.username || acct.ig_user_id || "?"} refresh fail (token 24 ghante se purana aur expire nahi hona chahiye):`, e.message);
      fail("Token refresh fail", { account: acct }, e.message);
    }
  }
}

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "200kb", verify: (req, _res, buf) => { req.rawBody = buf; } }));

// ---------- auth routes ----------
app.post("/auth/register", async (req, res) => {
  try {
    const { email, password, name, inviteCode } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: "Email aur password chahiye" });
    if (password.length < 6) return res.status(400).json({ error: "Password kam se kam 6 character ka hona chahiye" });
    const existing = await store.findUserByEmail(email);
    if (existing) return res.status(409).json({ error: "Ye email pehle se registered hai" });
    // invite code check
    let role = "user";
    if (inviteCode) {
      const admin = await store.findUserByInviteCode(inviteCode);
      if (!admin) return res.status(400).json({ error: "Galat invite code" });
      role = "user";
    }
    const user = await store.createUser({ email, password, name: name || email.split("@")[0], role });
    const token = createSession(user);
    res.cookie(SESSION_COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV !== "development", sameSite: "lax", maxAge: 30 * 86400000 });
    res.json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: "Email aur password chahiye" });
    const user = await store.verifyPassword(email, password);
    if (!user) return res.status(401).json({ error: "Galat email ya password" });
    const token = createSession(user);
    res.cookie(SESSION_COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV !== "development", sameSite: "lax", maxAge: 30 * 86400000 });
    res.json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/auth/logout", (req, res) => {
  res.clearCookie(SESSION_COOKIE);
  res.json({ ok: true });
});

app.get("/auth/me", (req, res) => {
  const user = getSession(req);
  if (!user) return res.status(401).json({ error: "Login karo" });
  res.json({ user });
});

// OAuth routes are in lib/admin.js under /api/admin/oauth/instagram

// ---------- helpers ----------
const seen = new Map();
function alreadyHandled(id) {
  const now = Date.now();
  for (const [k, t] of seen) if (now - t > 24 * 3600 * 1000) seen.delete(k);
  if (seen.has(id)) return true;
  seen.set(id, now);
  return false;
}
// har account ki apni line (gap + hourly cap) aur roz ki limit (warm-up ke saath, restart ke baad DB se gin'ti)
const paced = createPacer({ gapMs: SAFETY.gapMs, hourlyLimit: SAFETY.hourlyLimit });
const dailyCap = createDailyCap({
  today: () => dayKey(),
  limitFor: (acct) => warmupLimit((Date.now() - acct.connectedAt) / 86400000, SAFETY.dailyLimit, SAFETY.warmup),
  seed: async (acct, day) => (await store.dailyStats({ accountId: acct.id, fromDay: day }))
    .filter((r) => r.day === day && r.type === "dm_sent").reduce((n, r) => n + r.count, 0),
});
const STOP_REPLY = "Theek hai 👍 Ab aapko automatic messages nahi aayenge. Wapas chalu karne ke liye START likhein.";
const START_REPLY = "Done ✅ Automatic messages phir se chalu. Band karne ke liye STOP likhein.";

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

// ---------- tracked links ----------
// public URL: PUBLIC_URL > Render ka RENDER_EXTERNAL_URL > jis host pe signed webhook aaya
let webhookBase = "";
const publicBase = () => (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || webhookBase || "").replace(/\/+$/, "");
const newCode = () => crypto.randomBytes(6).toString("base64url").replace(/[-_]/g, "x");

// link button ka URL -> https://<host>/r/<code> (click count ke liye). DB/host na mile to seedha asli link.
async function trackedUrl(acct, rule, igsid, url) {
  const base = publicBase();
  if (!base || !acct.id) return url;
  try {
    const code = newCode();
    await store.createLink({ code, accountId: acct.id, ruleId: rule.id, igsid, url });
    return `${base}/r/${code}`;
  } catch (e) {
    logErr("[link]", e.message);
    return url;
  }
}

async function stepMessage(step, rule, acct, igsid) {
  if (step.type === "text") return step.text ? { text: step.text } : null;
  if (step.type === "link_button" || step.type === "button") {
    if (!step.url) return null;
    const dest = rule.utm ? addUtm(step.url, rule.name) : step.url;
    const url = await trackedUrl(acct, rule, igsid, dest);
    return buttonMsg(step.text || "👇", [{ type: "web_url", url, title: (step.title || "Open").slice(0, 20) }]);
  }
  if (["image", "video", "audio", "file"].includes(step.type) && step.url)
    return { attachment: { type: step.type, payload: { url: step.url } } };
  return null;
}

async function deliver(acct, igsid, rule) {
  let sent = 0, failed = 0, first = true;
  for (const step of rule.delivery_steps || []) {
    const msg = await stepMessage(step, rule, acct, igsid);
    if (!msg) continue;
    if (!first) await sleep(stepDelayMs(SAFETY.stepDelayMs)); // messages ke beech insaan jaisa gap
    first = false;
    try { await send(acct, { id: igsid }, msg); sent++; }
    catch (e) {
      failed++;
      logErr("[deliver]", step.type, e.message);
      fail(`Delivery fail (${step.type})`, { rule, igsid }, e.message);
    }
  }
  if (sent) event("delivered", { rule, igsid, detail: `${sent} message bheje${failed ? `, ${failed} fail` : ""}` });
}

// ---------- event handlers ----------
async function handleComment(acct, c) {
  const { id: commentId, text, from = {}, media } = c;
  if (!commentId || alreadyHandled("c:" + commentId)) return;
  if (from.id === acct.ig_user_id) return; // apne hi reply pe loop nahi

  const rule = matchRule(await store.activeRules(acct.id), text, media && media.id); // memory cache, DB query nahi
  if (!rule) return;
  log(`[match] ${rule.id} @${from.username}: ${text}`);
  const username = from.username || "";
  const mediaId = media && media.id;
  const who = { rule, username, igsid: from.id, mediaId };
  store.incrementTrigger(rule.id).catch((e) => logErr("[trigger_count]", e.message));
  event("comment_received", { ...who, detail: String(text || "").slice(0, 200) });

  // safety: jisne DM me STOP bola use bot na DM kare na reply
  if (from.id && await store.isOptedOut(acct.id, from.id)) {
    log(`[opt-out] @${username} ne STOP bola tha -> skip`);
    return event("opt_out", { ...who, detail: "Pehle STOP bola tha, isliye DM / reply nahi bheja" });
  }
  // safety: roz ki limit (naye account pe warm-up) — limit ke upar skip + log
  const slot = await dailyCap.reserve(acct);
  if (!slot.ok) {
    logErr(`[limit] aaj ki DM limit (${slot.limit}) poori -> @${username} skip`);
    return fail("Daily DM limit", who, `aaj ${slot.limit} DM ho chuke, ye comment skip kiya (kal se phir chalega)`);
  }

  // Public reply (@mention) aur DM saath me, lekin account ki line me: gap + hourly cap (ek saath burst nahi)
  await paced(acct.id, async () => {
    const tasks = [send(acct, { comment_id: commentId }, openingMsg(rule))];
    if (rule.public_replies && rule.public_replies.length)
      tasks.push(publicReply(acct, commentId, fill(pick(rule.public_replies), { username })));

    const [dm, pub] = await Promise.allSettled(tasks);
    if (dm.status === "fulfilled") { log(`[dm sent] @${username}`); event("dm_sent", who); }
    else { slot.release(); logErr(`[dm failed] ${dm.reason.message}`); fail("DM fail", who, dm.reason.message); }
    if (pub) {
      if (pub.status === "fulfilled") { log("[public reply sent]"); event("public_reply_sent", who); }
      else { logErr(`[public reply failed] ${pub.reason.message}`); fail("Public reply fail", who, pub.reason.message); }
    }
  });
}

// DM me sirf STOP / START jaise poore message ko bot sambhalta hai; baaki DMs insaan ke liye chhod deta hai
async function handleMessage(acct, ev) {
  const igsid = ev.sender && ev.sender.id;
  const msg = ev.message || {};
  if (!igsid || igsid === acct.ig_user_id || msg.is_echo || !msg.text) return;
  const stop = isOptOut(msg.text);
  if (!stop && !isOptIn(msg.text)) return;
  if (msg.mid && alreadyHandled("m:" + msg.mid)) return;
  if (!stop && !(await store.isOptedOut(acct.id, igsid))) return; // START tabhi jab pehle STOP kiya ho
  await store.setOptOut({ accountId: acct.id, igsid, optedOut: stop });
  log(`[${stop ? "opt-out" : "opt-in"}] ${igsid}`);
  event(stop ? "opt_out" : "opt_in", { account: acct, igsid,
    detail: stop ? "DM me STOP bola: ab is insaan ko automation DM nahi jayenge" : "DM me START bola: automation DM phir chalu" });
  await send(acct, { id: igsid }, { text: stop ? STOP_REPLY : START_REPLY });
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
    return fail("Automation nahi mili", { account: acct, igsid }, `button wali automation (${ruleId}) delete ho chuki`);
  }
  if (!rule.enabled || rule.draft) {
    log(`[postback] ${rule.id} off hai, skip`);
    return fail("Automation off", { rule, igsid }, "button dabaya gaya par automation off hai, kuch nahi bheja");
  }

  if (action === "OPEN") {
    event("button_opened", { rule, igsid });
    if (rule.require_follow) {
      // pehle hi follow kar chuka hai to seedha de do
      let already = false;
      try { already = await isFollowing(acct, igsid); } catch (_) {}
      if (already) { event("follow_check_passed", { rule, igsid, detail: "Pehle se follower" }); return deliver(acct, igsid, rule); }
      await send(acct, { id: igsid }, await followGateMsg(acct, rule));
      return event("follow_check_failed", { rule, igsid, detail: "Follow nahi tha, follow karne ko bola" });
    }
    return deliver(acct, igsid, rule);
  }

  if (action === "CHECK") {
    let following = false;
    try { following = await isFollowing(acct, igsid); }
    catch (e) {
      logErr("[follow check]", e.message);
      fail("Follow check fail", { rule, igsid }, e.message);
    }
    if (following) { event("follow_check_passed", { rule, igsid, detail: "Follow ho gaya" }); return deliver(acct, igsid, rule); }
    await send(acct, { id: igsid }, await followGateMsg(acct, rule, rule.not_followed_message));
    event("follow_check_failed", { rule, igsid, detail: "Abhi bhi follow nahi, dobara bola" });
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
  const optMsgs = (entry.messaging || []).filter((ev) => ev.message && !ev.message.is_echo && (isOptOut(ev.message.text) || isOptIn(ev.message.text)));
  if (!comments.length && !postbacks.length && !optMsgs.length) return;

  await ready();
  const { account: acct, matched } = resolveAccount([...accounts.values()], entry.id);
  if (!acct) {
    log(`[webhook] account ${entry.id} connected nahi hai, skip`);
    return fail("Anjaan account", {}, `webhook account ${entry.id} connected nahi hai`);
  }
  if (!matched && entry.id && !warnedFallback) {
    warnedFallback = true;
    log(`[webhook] entry.id ${entry.id} kisi account se match nahi hua -> akela account @${acct.username || acct.ig_user_id} use kiya`);
  }
  for (const ch of comments) handleComment(acct, ch.value).catch((e) => {
    logErr("[comment]", e.message);
    fail("Comment error", { account: acct }, e.message);
  });
  for (const ev of postbacks) handlePostback(acct, ev).catch((e) => {
    logErr("[postback]", e.message);
    fail("Button error", { account: acct, igsid: ev.sender && ev.sender.id }, e.message);
  });
  for (const ev of optMsgs) handleMessage(acct, ev).catch((e) => {
    logErr("[message]", e.message);
    fail("STOP/START error", { account: acct, igsid: ev.sender && ev.sender.id }, e.message);
  });
}

app.post("/webhook", (req, res) => {
  if (!verifySignature(req)) return res.sendStatus(401);
  res.sendStatus(200);
  webhookBase = `${req.protocol}://${req.get("host")}`; // sirf signed request ka host (tracked links ke liye)
  const body = req.body;
  if (body.object !== "instagram") return;
  for (const entry of body.entry || []) handleEntry(entry).catch((e) => {
    logErr("[webhook]", e.message);
    fail("Webhook error", {}, e.message);
  });
});

// ---------- tracked link click (public) ----------
const LINK_404 = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Link nahi mila</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#FAF8F4;color:#1F1B16;font-family:system-ui,sans-serif;padding:16px">
<p>Ye link ab kaam nahi karta.</p></body>`;
app.get("/r/:code", async (req, res) => {
  const code = String(req.params.code || "");
  if (!/^[A-Za-z0-9]{6,16}$/.test(code)) return res.status(404).type("html").send(LINK_404);
  try {
    await ready();
    const link = await store.getLink(code);
    if (!link) return res.status(404).type("html").send(LINK_404);
    // crawler / preview / HEAD ko click nahi ginte; same contact ka 10 sec me dobara click bhi nahi
    if (!isBot(req.method, req.get("user-agent"))) {
      const counted = await store.registerClick(code, 10000);
      if (counted) event("link_clicked", { account: { id: link.ig_account_id }, rule: link.rule_id ? { id: link.rule_id, ig_account_id: link.ig_account_id } : null, igsid: link.igsid });
    }
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" });
    res.redirect(302, link.url);
  } catch (e) {
    logErr("[link]", e.message);
    res.status(503).type("html").send(LINK_404.replace("Ye link ab kaam nahi karta.", "Thodi der me dobara try karo."));
  }
});

app.get("/", (_req, res) => res.send("Click Bro — IG comment->DM bot running ✅"));
app.get("/privacy", (_req, res) =>
  res.send("Privacy Policy: Ye bot sirf comment aur DM automation ke liye data process karta hai. Koi data third party ko nahi bechta."));

app.get("/health", (_req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()), db: storeOk ? store.kind : "connecting" }));

// ---------- user management (admin, inside admin router already handles auth) ----------
// (moved to lib/admin.js)

// ---------- public user registration (before admin router) ----------
app.post("/api/users", async (req, res) => {
  try {
    const { email, password, name, inviteCode } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: "Email aur password chahiye" });
    if (password.length < 6) return res.status(400).json({ error: "Password kam se kam 6 character" });
    const existing = await store.findUserByEmail(email);
    if (existing) return res.status(409).json({ error: "Ye email pehle se registered hai" });
    if (inviteCode) {
      const admin = await store.findUserByInviteCode(inviteCode);
      if (!admin) return res.status(400).json({ error: "Galat invite code" });
    }
    const user = await store.createUser({ email, password, name: name || email.split("@")[0] });
    const token = createSession(user);
    res.cookie(SESSION_COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV !== "development", sameSite: "lax", maxAge: 30 * 86400000 });
    res.status(201).json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- admin dashboard ----------
let tokenCache = { key: "", t: 0, v: null };
async function tokenStatus() {
  const acct = activeAccount(), key = acct.id || "env";
  if (tokenCache.v && tokenCache.key === key && Date.now() - tokenCache.t < 60 * 1000) return tokenCache.v;
  let v;
  try {
    const d = await graph(acct, "GET", `/${acct.ig_user_id}?fields=username`);
    v = { token: "OK", username: d.username || acct.username };
    if (d.username && !acct.username) { acct.username = d.username; if (acct.id) store.setAccountUsername(acct.id, d.username).catch(() => {}); }
  } catch (e) {
    v = { token: "FAIL", error: redact(e.message).slice(0, 200) };
  }
  tokenCache = { key, t: Date.now(), v };
  return v;
}

async function getStatus(req) {
  const tok = await tokenStatus();
  const acct = activeAccount();
  const db = { kind: store.kind, ok: false };
  try { await store.ping(); db.ok = true; } catch (e) { db.error = redact(e.message).slice(0, 200); }
  const base = `${req.protocol}://${req.get("host")}`;
  return {
    account: tok.username || acct.username,
    active_account: acct.id,
    accounts: accounts.size,
    token: tok.token,
    token_error: tok.error || null,
    token_mode: acct.kind === "EAA" ? "EAA (Unified login)" : "IGAA (Instagram login)",
    db,
    webhook_url: `${base}/webhook`,
    health_url: `${base}/health`,
    uptime: Math.round(process.uptime()),
  };
}

// dashboard ab active account ko manage karta hai (primary .env wala ya dashboard se connect kiya gaya)
app.use(createAdmin({
  store, ready, adminPassword: ADMIN_PASSWORD, appSecret: APP_SECRET, getStatus, redact, logErr,
  account: () => activeAccount(),
  graph: (method, pathname, body) => graph(activeAccount(), method, pathname, body),
  listAccounts: async () => {
    const rows = await store.listAccounts();
    const activeNow = activeId || primary.id;
    return rows.map((a) => ({
      ...publicAccount(a, primary.id),
      active: String(a.id) === String(activeNow),
      connected: a.id === primary.id || accounts.has(a.id),
    }));
  },
  switchAccount: activateAccount,   // already-connected account ko active karo
  connectAccount,                   // OAuth: DB se decrypt + memory + active
  disconnectAccount,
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
    event("system", { account: acct, detail: `Bot start: token OK -> @${d.username || "?"}` });
  } catch (e) {
    logErr("[startup] TOKEN/ID CHECK FAIL:", e.message);
    fail("Bot start: token/ID check fail", { account: acct }, e.message);
  }
}

// ---------- roz ka follower snapshot (growth chart) ----------
async function snapshotFollowers() {
  try { await ready(); } catch (_) { return; }
  const day = dayKey();
  for (const acct of accounts.values()) {
    if (!acct.enabled) continue;
    try {
      if (await store.hasSnapshot(acct.id, day)) continue;
      const d = await graph(acct, "GET", `/${acct.ig_user_id}?fields=followers_count,media_count,username`);
      if (d.followers_count == null) continue;
      await store.saveSnapshot({ accountId: acct.id, day, followers: d.followers_count, media: d.media_count });
      log(`[followers] @${d.username || acct.username}: ${d.followers_count}`);
    } catch (e) {
      logErr("[followers]", e.message);
    }
  }
}

const pruneEvents = () => ready().then(() => store.pruneEvents(90)).catch((e) => logErr("[prune]", e.message));

app.listen(PORT, () => {
  log(`Server on :${PORT}`);
  if (!ADMIN_PASSWORD) log("[admin] ADMIN_PASSWORD nahi hai -> /admin dashboard band");
  log(`[safety] comment-DM gap ${SAFETY.gapMs}ms, max ${SAFETY.hourlyLimit || "∞"}/ghanta, ${SAFETY.dailyLimit || "∞"}/din` +
    `${SAFETY.warmup ? " (naye account pe 7 din warm-up)" : ""}, STOP/START opt-out on`);
  setTimeout(verifyAccount, 500);
  // har 6 ghante check, din me ek hi snapshot save hota hai
  setTimeout(snapshotFollowers, Number(process.env.FOLLOWER_SNAPSHOT_DELAY_MS || 15000));
  setInterval(snapshotFollowers, 6 * 3600 * 1000);
  setTimeout(pruneEvents, 10 * 1000);
  setInterval(pruneEvents, 24 * 3600 * 1000); // events 90 din tak rakhte hain
  if (tokenKind(IG_ACCESS_TOKEN) === "IGAA") {
    // IGAA token: startup ke baad ek baar, phir har 24 ghante refresh (har refresh se 60 din aur)
    setTimeout(refreshToken, Number(process.env.TOKEN_REFRESH_DELAY_MS || 60000));
    setInterval(refreshToken, 24 * 3600 * 1000);
  }
});
