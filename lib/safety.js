// Meta-safe sending: STOP/START opt-out, per-account pacing (gap + hourly cap), warm-up daily cap, step delays.
// Defaults hamare conservative choices hain (Meta ke official numbers nahi) — env se badal sakte ho.
// Meta ka documented cap: private replies (comment -> DM) 750 calls/hour per account; hum default 200/hour rakhte hain.

const HOUR = 3600 * 1000;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

// "Stop!!", "  BAND karo " -> "stop", "band karo"  (sirf poora message match hota hai, "stop the video" nahi)
const norm = (t) => String(t || "").toLowerCase().normalize("NFKC")
  .replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

const OPT_OUT = new Set([
  "stop", "stop it", "stop karo", "stop kro", "unsubscribe", "opt out", "optout", "remove me", "no more",
  "band", "band karo", "band kro", "band kar do", "mat bhejo", "mat bhejna", "nahi chahiye", "nhi chahiye",
]);
const OPT_IN = new Set(["start", "unstop", "resume", "subscribe", "chalu", "chalu karo", "chalu kro", "shuru karo"]);
const isOptOut = (text) => OPT_OUT.has(norm(text));
const isOptIn = (text) => OPT_IN.has(norm(text));

// env number: khaali / galat value = default ("0" ek valid value hai)
function envNum(v, def) {
  if (v === undefined || v === null || String(v).trim() === "") return def;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : def;
}
const envOn = (v, def = true) => (v === undefined || String(v).trim() === "" ? def : !/^(off|0|false|no)$/i.test(String(v).trim()));

// naya connect hua account: pehle hafte dheere badho. max 0 = koi daily limit nahi.
const WARMUP = [[2, 100], [4, 200], [7, 400]]; // [din se kam, us din ki limit]
function warmupLimit(daysConnected, max, warmup = true) {
  const cap = max > 0 ? max : Infinity;
  if (!warmup) return cap;
  const d = Number.isFinite(daysConnected) ? daysConnected : Infinity;
  for (const [days, limit] of WARMUP) if (d < days) return Math.min(limit, cap);
  return cap;
}

// delivery steps ke beech insaan jaisa gap: base .. 2*base
const stepDelayMs = (base, random = Math.random) => (base > 0 ? Math.round(base + random() * base) : 0);

// har account ki apni line: ek send shuru hone ke baad agla gap*(1..1.5) baad; ghante me hourlyLimit se zyada nahi.
// limit bhar gayi to skip nahi, line me ruk ke baad me jata hai. Pichla send atka ho to bhi line nahi rukti (gap start se ginte hain).
function createPacer({ gapMs = 0, hourlyLimit = 0, sleep = defaultSleep, now = Date.now, random = Math.random } = {}) {
  const lanes = new Map();
  return function paced(key, fn) {
    let lane = lanes.get(key);
    if (!lane) lanes.set(key, (lane = { tail: Promise.resolve(), last: null, starts: [] }));
    const start = lane.tail.then(async () => {
      if (hourlyLimit > 0) {
        lane.starts = lane.starts.filter((t) => now() - t < HOUR);
        if (lane.starts.length >= hourlyLimit) await sleep(lane.starts[0] + HOUR - now());
      }
      if (gapMs > 0 && lane.last !== null) {
        const wait = lane.last + gapMs * (1 + random() * 0.5) - now();
        if (wait > 0) await sleep(wait);
      }
      lane.last = now();
      if (hourlyLimit > 0) lane.starts.push(lane.last);
    });
    lane.tail = start;
    return start.then(fn);
  };
}

// roz ki limit per account. seed(acct, day) = aaj DB me pehle se kitne DM gaye (restart ke baad bhi sahi gin'ti).
// reserve() -> { ok, used, limit, release } ; DM fail ho to release() se slot wapas.
function createDailyCap({ limitFor, seed = async () => 0, today }) {
  const state = new Map();
  async function reserve(acct) {
    const day = today();
    let st = state.get(acct.id);
    if (!st || st.day !== day) {
      st = { day, used: 0 };
      state.set(acct.id, st);
      st.ready = Promise.resolve().then(() => seed(acct, day)).then((n) => { st.used += Number(n) || 0; }, () => {});
    }
    await st.ready;
    const limit = limitFor(acct);
    if (st.used >= limit) return { ok: false, used: st.used, limit, release() {} };
    st.used++;
    let done = false;
    return { ok: true, used: st.used, limit, release() { if (!done) { done = true; st.used = Math.max(0, st.used - 1); } } };
  }
  return { reserve };
}

module.exports = { isOptOut, isOptIn, envNum, envOn, warmupLimit, stepDelayMs, createPacer, createDailyCap, WARMUP };
