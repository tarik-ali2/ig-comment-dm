// Admin login (signed httpOnly cookie) + secrets ko logs/UI se chhupana
const crypto = require("crypto");

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
const sign = (key, payload) => crypto.createHmac("sha256", key).update(payload).digest("base64url");
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function passwordMatches(given, expected) {
  if (!expected || typeof given !== "string" || !given) return false;
  return crypto.timingSafeEqual(sha(given), sha(expected)); // dono 32-byte, length leak nahi
}

// Password ya APP_SECRET badla to purane saare sessions apne aap invalid
const sessionKey = (adminPassword, appSecret) => sha(`ig-admin-session|${adminPassword}|${appSecret || ""}`);

function makeSession(key, ttlMs = 7 * 24 * 3600 * 1000, now = Date.now()) {
  const payload = `v1.${now + ttlMs}`;
  return `${payload}.${sign(key, payload)}`;
}

function verifySession(key, value, now = Date.now()) {
  if (!key || typeof value !== "string") return false;
  const i = value.lastIndexOf(".");
  if (i < 0) return false;
  const payload = value.slice(0, i);
  const [ver, exp] = payload.split(".");
  if (ver !== "v1" || !(Number(exp) > now)) return false;
  return safeEqual(value.slice(i + 1), sign(key, payload));
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      const k = part.slice(0, i).trim();
      try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch (_) { out[k] = part.slice(i + 1).trim(); }
    }
  }
  return out;
}

// Har string se secrets hata do (token, app secret, admin password, DB URL/password)
function makeRedactor(getSecrets) {
  return (input) => {
    let s = String(input == null ? "" : input);
    const secrets = getSecrets().filter((x) => typeof x === "string" && x.length >= 6).sort((a, b) => b.length - a.length);
    for (const x of secrets) s = s.split(x).join("***");
    return s;
  };
}

// Instagram tokens DB me AES-256-GCM se encrypted rehte hain (key: TOKEN_ENC_KEY, na ho to APP_SECRET se)
const tokenKey = (secret) => sha(`click-bro-token|${secret || ""}`);

function encryptToken(key, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return "v1." + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url");
}

// galat key ya chheda hua data -> throw (GCM auth tag)
function decryptToken(key, enc) {
  const s = String(enc || "");
  const buf = s.startsWith("v1.") ? Buffer.from(s.slice(3), "base64url") : Buffer.alloc(0);
  if (buf.length < 29) throw new Error("encrypted token ka format galat hai");
  const d = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}

// token ki pehchaan (wapas token nahi banta): refresh hua token kis .env token se bana tha
const fingerprint = (t) => crypto.createHash("sha256").update(String(t || "")).digest("hex").slice(0, 16);

function dbPassword(url) {
  try { return decodeURIComponent(new URL(url).password || ""); } catch (_) { return ""; }
}

module.exports = {
  passwordMatches, sessionKey, makeSession, verifySession, parseCookies, makeRedactor, dbPassword,
  tokenKey, encryptToken, decryptToken, fingerprint,
};
