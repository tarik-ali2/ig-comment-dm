// Analytics helpers: din (IST), date range, link-click bot filter, KPI / funnel / trend.
// Sirf asli logged data (events / daily_stats / contacts / follower_snapshots) se — kuch bhi andaaza nahi.
const TZ = process.env.STATS_TIMEZONE || "Asia/Kolkata";

// events table ke tracked types (analytics inhi se banta hai)
const TRACKED = [
  "comment_received", "public_reply_sent", "dm_sent", "button_opened",
  "follow_check_failed", "follow_check_passed", "delivered", "link_clicked", "error",
];
const TRACKED_SET = new Set(TRACKED);
// in events par contacts table update hoti hai
const CONTACT_TYPES = new Set(["comment_received", "button_opened", "follow_check_failed", "follow_check_passed", "delivered", "link_clicked"]);

function dayKey(date = new Date(), tz = TZ) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(date));
}

// tz ka UTC offset (minutes) us waqt par
function tzOffsetMin(date, tz = TZ) {
  const d = new Date(date);
  const local = Date.parse(d.toLocaleString("en-US", { timeZone: tz }));
  const utc = Date.parse(d.toLocaleString("en-US", { timeZone: "UTC" }));
  return Math.round((local - utc) / 60000);
}

// "2026-12-01" ka din tz me kab shuru hota hai (UTC Date)
function dayStart(day, tz = TZ) {
  const guess = new Date(`${day}T00:00:00Z`);
  return new Date(guess.getTime() - tzOffsetMin(guess, tz) * 60000);
}

// aakhri n din (aaj samet), purane se naye
function rangeDays(n, now = new Date(), tz = TZ) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(dayKey(new Date(now.getTime() - i * 86400000), tz));
  return [...new Set(out)];
}

const RANGES = [7, 30, 90];
const parseRange = (v) => (RANGES.includes(Number(v)) ? Number(v) : 30);

// Link preview / crawler / HEAD = click nahi. Instagram in-app browser (Mozilla ... Instagram) asli click hai,
// lekin bina "Mozilla" wala Instagram UA (preview fetcher) nahi gina jata.
const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|facebot|meta-external|whatsapp|telegram|discord|slack|twitter|linkedin|skype|embedly|pinterest|vkshare|curl|wget|python|go-http|axios|undici|node-fetch|okhttp|headless|^node$/i;
function isBot(method, ua) {
  if (String(method || "").toUpperCase() === "HEAD") return true;
  const u = String(ua || "").trim();
  if (!u) return true;
  if (BOT_UA.test(u)) return true;
  if (/instagram/i.test(u) && !/mozilla/i.test(u)) return true;
  return false;
}

const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

// rows: daily_stats [{day, rule_id, media_id, type, count}], contacts: {leads, gate_hit, gate_gained}
function buildAnalytics({ days, rows = [], contacts = {}, snapshots = [], rules = [] }) {
  const sum = Object.fromEntries(TRACKED.map((t) => [t, 0]));
  const trend = Object.fromEntries(days.map((d) => [d, { day: d, comments: 0, dms: 0, delivered: 0, clicks: 0 }]));
  const byRule = {}, byMedia = {};
  const blank = () => Object.fromEntries(TRACKED.map((t) => [t, 0]));
  for (const r of rows) {
    const n = Number(r.count) || 0;
    if (!TRACKED_SET.has(r.type)) continue;
    sum[r.type] += n;
    const t = trend[r.day];
    if (t) {
      if (r.type === "comment_received") t.comments += n;
      if (r.type === "dm_sent") t.dms += n;
      if (r.type === "delivered") t.delivered += n;
      if (r.type === "link_clicked") t.clicks += n;
    }
    if (r.rule_id) (byRule[r.rule_id] = byRule[r.rule_id] || blank())[r.type] += n;
    if (r.media_id) (byMedia[r.media_id] = byMedia[r.media_id] || blank())[r.type] += n;
  }

  const snaps = [...snapshots].sort((a, b) => (a.day < b.day ? -1 : 1));
  const first = snaps[0], last = snaps[snaps.length - 1];
  const followers = {
    now: last ? last.followers_count : null,
    change: snaps.length >= 2 ? last.followers_count - first.followers_count : null,
    since: first ? first.day : null,
  };

  const funnelDef = [
    ["comment_received", "Comment aaya"],
    ["button_opened", "DM button dabaya"],
    ["follow_check_passed", "Follow check pass"],
    ["delivered", "Content deliver hua"],
    ["link_clicked", "Link click hua"],
  ];
  const funnel = funnelDef.map(([key, label], i) => {
    const value = sum[key];
    const prev = i ? sum[funnelDef[i - 1][0]] : null;
    return { key, label, value, of_prev: i ? pct(value, prev) : null, of_first: pct(value, sum.comment_received) };
  });

  const ruleById = Object.fromEntries(rules.map((r) => [r.id, r]));
  const topAutomations = Object.entries(byRule)
    .map(([id, s]) => ({
      rule_id: id, name: ruleById[id] ? ruleById[id].name : "(delete ho chuki)", exists: !!ruleById[id],
      comments: s.comment_received, dms: s.dm_sent, delivered: s.delivered, clicks: s.link_clicked, errors: s.error,
      ctr: pct(s.link_clicked, s.delivered),
    }))
    .sort((a, b) => b.comments - a.comments || b.delivered - a.delivered)
    .slice(0, 10);

  const metaByMedia = {};
  for (const r of rules) if (r.post_id && r.post_id !== "any" && r.post_meta) metaByMedia[r.post_id] = r.post_meta;
  const topReels = Object.entries(byMedia)
    .map(([id, s]) => ({ media_id: id, comments: s.comment_received, dms: s.dm_sent, post_meta: metaByMedia[id] || null }))
    .sort((a, b) => b.comments - a.comments || b.dms - a.dms)
    .slice(0, 10);

  return {
    days,
    kpis: {
      comments: sum.comment_received,
      dms_sent: sum.dm_sent,
      delivered: sum.delivered,
      clicks: sum.link_clicked,
      errors: sum.error,
      gate: { hit: contacts.gate_hit || 0, gained: contacts.gate_gained || 0, rate: pct(contacts.gate_gained || 0, contacts.gate_hit || 0) },
      leads: contacts.leads || 0,
      followers,
    },
    trend: days.map((d) => trend[d]),
    funnel,
    topAutomations,
    topReels,
    followers: snaps.map((s) => ({ day: s.day, followers: s.followers_count })),
  };
}

// CSV cell: quote + formula injection se bachao (=, +, -, @ se shuru ho to ')
function csvCell(v) {
  let s = v == null ? "" : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const toCsv = (header, rows) => [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

module.exports = { TZ, TRACKED, TRACKED_SET, CONTACT_TYPES, RANGES, parseRange, dayKey, dayStart, rangeDays, isBot, buildAnalytics, csvCell, toCsv, pct };
