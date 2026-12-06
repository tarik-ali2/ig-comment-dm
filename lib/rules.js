// Rule ka shape, validation, matching aur UTM — sirf pure functions (DB/HTTP se alag, unit-testable)
const crypto = require("crypto");

const KEYWORD_MODES = ["any_word", "contains", "exact"];
const STEP_TYPES = ["text", "link_button", "image"];
const LIMITS = { name: 80, keyword: 50, keywords: 30, reply: 300, replies: 10, dm: 640, label: 20, text: 1000, steps: 10, url: 2000 };

const DEFAULTS = Object.freeze({
  name: "",
  enabled: true,
  draft: false,
  post_id: "any",
  post_meta: null,
  keyword_mode: "contains",
  keywords: [],
  public_replies: [],
  opening_message: "",
  opening_button_label: "Yes, send it",
  require_follow: true,
  follow_message: "",
  follow_profile_label: "View profile",
  follow_confirm_label: "I've followed",
  not_followed_message: "",
  delivery_steps: [],
  utm: false,
});
const EDITABLE = Object.keys(DEFAULTS);

const str = (v) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim());
const strList = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);
const isHttps = (u) => { try { return new URL(u).protocol === "https:"; } catch (_) { return false; } };
const newRuleId = () => "r" + crypto.randomBytes(5).toString("hex");

function cleanStep(s) {
  const type = str(s && s.type);
  if (type === "text") return { type, text: str(s.text) };
  if (type === "link_button" || type === "button") return { type: "link_button", text: str(s.text), title: str(s.title), url: str(s.url) };
  if (type === "image") return { type, url: str(s.url) };
  return { type, url: str(s && s.url) }; // anjaan type -> validation me error
}

function cleanMeta(m) {
  if (!m || typeof m !== "object") return null;
  return {
    thumbnail_url: str(m.thumbnail_url).slice(0, LIMITS.url),
    caption: str(m.caption).slice(0, 200),
    permalink: str(m.permalink).slice(0, LIMITS.url),
    media_type: str(m.media_type).slice(0, 30),
  };
}

// API body -> saaf rule object. base = purana rule (edit ke time missing fields wahi rehte hain)
function cleanRule(input = {}, base = DEFAULTS) {
  const v = (k) => (input[k] === undefined ? base[k] : input[k]);
  return {
    name: str(v("name")),
    enabled: Boolean(v("enabled")),
    draft: Boolean(v("draft")),
    post_id: str(v("post_id")) || "any",
    post_meta: cleanMeta(v("post_meta")),
    keyword_mode: str(v("keyword_mode")) || "contains",
    keywords: [...new Map(strList(v("keywords")).map((k) => [k.toLowerCase(), k])).values()],
    public_replies: strList(v("public_replies")),
    opening_message: str(v("opening_message")),
    opening_button_label: str(v("opening_button_label")),
    require_follow: Boolean(v("require_follow")),
    follow_message: str(v("follow_message")),
    follow_profile_label: str(v("follow_profile_label")),
    follow_confirm_label: str(v("follow_confirm_label")),
    not_followed_message: str(v("not_followed_message")),
    delivery_steps: (Array.isArray(v("delivery_steps")) ? v("delivery_steps") : []).map(cleanStep),
    utm: Boolean(v("utm")),
  };
}

// strict=false (draft): sirf format check, "required" wale nahi
function validateRule(r, { strict = true } = {}) {
  const e = [];
  const tooLong = (val, max, label) => { if (val && val.length > max) e.push(`${label} ${max} characters se chhota rakho.`); };

  if (!r.name) e.push("Automation ka naam likho.");
  tooLong(r.name, LIMITS.name, "Naam");
  if (!(r.post_id === "any" || /^[0-9A-Za-z_]{1,64}$/.test(r.post_id))) e.push("Post sahi se chuno.");
  if (!KEYWORD_MODES.includes(r.keyword_mode)) e.push("Trigger type galat hai (any_word / contains / exact).");
  if (r.keywords.length > LIMITS.keywords) e.push(`Zyada se zyada ${LIMITS.keywords} trigger words.`);
  if (r.keywords.some((k) => k.length > LIMITS.keyword)) e.push(`Har trigger word ${LIMITS.keyword} characters se chhota rakho.`);
  if (r.public_replies.length > LIMITS.replies) e.push(`Zyada se zyada ${LIMITS.replies} public replies.`);
  if (r.public_replies.some((x) => x.length > LIMITS.reply)) e.push(`Har public reply ${LIMITS.reply} characters se chhota rakho.`);
  tooLong(r.opening_message, LIMITS.dm, "Pehla DM");
  tooLong(r.opening_button_label, LIMITS.label, "DM button ka naam");
  tooLong(r.follow_message, LIMITS.dm, "Follow message");
  tooLong(r.not_followed_message, LIMITS.dm, "Retry message");
  tooLong(r.follow_profile_label, LIMITS.label, "Profile button ka naam");
  tooLong(r.follow_confirm_label, LIMITS.label, "Confirm button ka naam");
  if (r.delivery_steps.length > LIMITS.steps) e.push(`Zyada se zyada ${LIMITS.steps} delivery steps.`);

  r.delivery_steps.forEach((s, i) => {
    const n = `Step ${i + 1}`;
    if (!STEP_TYPES.includes(s.type)) return e.push(`${n}: type galat hai.`);
    if (s.type === "text") {
      tooLong(s.text, LIMITS.text, `${n} ka text`);
      if (strict && !s.text) e.push(`${n}: text khaali hai.`);
    }
    if (s.type === "link_button") {
      tooLong(s.title, LIMITS.label, `${n} ke button ka naam`);
      tooLong(s.text, LIMITS.dm, `${n} ka message`);
      if (strict && !s.title) e.push(`${n}: button ka naam likho.`);
    }
    if (s.type === "link_button" || s.type === "image") {
      if (s.url && !isHttps(s.url)) e.push(`${n}: link https:// se shuru hona chahiye.`);
      if (strict && !s.url) e.push(`${n}: link/URL daalo.`);
    }
  });

  if (strict) {
    if (r.keyword_mode !== "any_word" && !r.keywords.length) e.push("Kam se kam ek trigger word daalo (ya 'Any word' chuno).");
    if (!r.opening_message) e.push("Pehla DM message likho.");
    if (!r.opening_button_label) e.push("DM button ka naam likho.");
    if (r.require_follow) {
      if (!r.follow_message) e.push("Follow message likho.");
      if (!r.not_followed_message) e.push("Follow na karne wala retry message likho.");
      if (!r.follow_profile_label || !r.follow_confirm_label) e.push("Follow wale dono buttons ke naam likho.");
    }
    if (!r.delivery_steps.length) e.push("Kam se kam ek delivery step daalo.");
  }
  return e;
}

// ---------- matching ----------
const norm = (s) => String(s || "").toLowerCase().trim();

function keywordHit(rule, text) {
  if (rule.keyword_mode === "any_word") return true;
  const t = norm(text);
  return (rule.keywords || []).map(norm).filter(Boolean)
    .some((k) => (rule.keyword_mode === "exact" ? t === k : t.includes(k)));
}

// Specific-post rules pehle, phir "any" post. Har group me keyword wale rules "any word" se pehle.
function matchRule(rules, text, mediaId) {
  const live = rules.filter((r) => r.enabled && !r.draft);
  const byKind = (list) => [...list.filter((r) => r.keyword_mode !== "any_word"), ...list.filter((r) => r.keyword_mode === "any_word")];
  const specific = byKind(live.filter((r) => r.post_id !== "any" && mediaId && r.post_id === mediaId));
  const anyPost = byKind(live.filter((r) => r.post_id === "any"));
  return [...specific, ...anyPost].find((r) => keywordHit(r, text)) || null;
}

// ---------- UTM ----------
const slugify = (s) => norm(s).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "automation";

function addUtm(url, ruleName) {
  try {
    const u = new URL(url);
    if (!u.searchParams.has("utm_source")) u.searchParams.set("utm_source", "ig_dm");
    if (!u.searchParams.has("utm_campaign")) u.searchParams.set("utm_campaign", slugify(ruleName));
    return u.toString();
  } catch (_) {
    return url;
  }
}

// ---------- rules.json (purana format) -> DB format ----------
function fromLegacy(r) {
  const om = r.openingMessage || {};
  const fm = r.followMessage || {};
  return {
    ...DEFAULTS,
    id: str(r.id),
    name: str(r.name) || str(r.id),
    post_id: str(r.mediaId) || "any",
    keyword_mode: r.match === "exact" ? "exact" : "contains",
    keywords: strList(r.keywords),
    public_replies: strList(r.publicReplies),
    opening_message: str(om.text),
    opening_button_label: str(om.button) || DEFAULTS.opening_button_label,
    require_follow: r.requireFollow === true,
    follow_message: str(fm.text),
    follow_profile_label: str(fm.profileButton) || DEFAULTS.follow_profile_label,
    follow_confirm_label: str(fm.confirmButton) || DEFAULTS.follow_confirm_label,
    not_followed_message: str(r.notFollowedMessage),
    delivery_steps: (r.deliver || []).map((d) =>
      d.type === "text" ? { type: "text", text: str(d.text) }
        : d.type === "button" ? { type: "link_button", text: str(d.text), title: str(d.title), url: str(d.url) }
        : { type: str(d.type), url: str(d.url) }),
  };
}

module.exports = {
  KEYWORD_MODES, STEP_TYPES, LIMITS, DEFAULTS, EDITABLE,
  newRuleId, cleanRule, validateRule, keywordHit, matchRule, slugify, addUtm, fromLegacy, isHttps,
};
