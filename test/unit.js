// Unit tests: rules (validate / match / UTM / rules.json mapping), security (session / redact), store (pg-mem par asli SQL)
const assert = require("assert");
const path = require("path");
const R = require("../lib/rules");
const S = require("../lib/security");
const { openStore } = require("../lib/store");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const base = (over = {}) => R.cleanRule({
  name: "Guide", keyword_mode: "contains", keywords: ["prompt"], opening_message: "Hi", opening_button_label: "Yes",
  require_follow: true, follow_message: "Follow", not_followed_message: "Retry",
  follow_profile_label: "View profile", follow_confirm_label: "Done",
  delivery_steps: [{ type: "text", text: "Here" }], ...over,
});
const live = (over) => ({ ...base(over), enabled: true, draft: false });

// ---------- rules ----------
test("cleanRule: trim, keywords dedupe (case-insensitive), 'button' -> link_button, extra fields drop", () => {
  const r = R.cleanRule({ name: "  X  ", keywords: [" Prompt", "prompt", "LINK", ""], hacker: 1,
    delivery_steps: [{ type: "button", text: "t", title: "Open", url: " https://a.com ", evil: 1 }] });
  assert.strictEqual(r.name, "X");
  assert.deepStrictEqual(r.keywords, ["prompt", "LINK"]);
  assert.deepStrictEqual(r.delivery_steps[0], { type: "link_button", text: "t", title: "Open", url: "https://a.com" });
  assert.strictEqual(r.hacker, undefined);
});

test("validateRule: poora sahi rule -> koi error nahi", () => assert.deepStrictEqual(R.validateRule(base()), []));

test("validateRule: required fields (strict)", () => {
  const e = R.validateRule(base({ keywords: [], opening_message: "", delivery_steps: [] }));
  assert.ok(e.some((x) => x.includes("trigger word")));
  assert.ok(e.some((x) => x.includes("Pehla DM")));
  assert.ok(e.some((x) => x.includes("delivery step")));
});

test("validateRule: any_word me keyword zaruri nahi; follow off ho to follow messages zaruri nahi", () => {
  assert.deepStrictEqual(R.validateRule(base({ keyword_mode: "any_word", keywords: [] })), []);
  assert.deepStrictEqual(R.validateRule(base({ require_follow: false, follow_message: "", not_followed_message: "" })), []);
});

test("validateRule: http link reject, 20+ char button reject, galat type/mode reject", () => {
  const e = R.validateRule(base({ keyword_mode: "regex", delivery_steps: [
    { type: "link_button", title: "x".repeat(21), url: "http://a.com" }, { type: "video", url: "https://a.com/v.mp4" }] }));
  assert.ok(e.some((x) => x.includes("https://")));
  assert.ok(e.some((x) => x.includes("20 characters")));
  assert.ok(e.some((x) => x.includes("type galat")));
  assert.ok(e.some((x) => x.includes("Trigger type galat")));
});

test("validateRule: draft (strict=false) me required skip, lekin format check chalu", () => {
  const empty = R.cleanRule({ name: "D", keywords: [], delivery_steps: [] });
  assert.deepStrictEqual(R.validateRule(empty, { strict: false }), []);
  const bad = R.cleanRule({ name: "D", delivery_steps: [{ type: "image", url: "http://x.com/a.jpg" }] });
  assert.strictEqual(R.validateRule(bad, { strict: false }).length, 1);
});

test("matchRule: specific post ko priority, warna any-post", () => {
  const anyR = { ...live(), id: "any" };
  const postR = { ...live({ post_id: "m1" }), id: "post" };
  const rules = [anyR, postR];
  assert.strictEqual(R.matchRule(rules, "send PROMPT pls", "m1").id, "post");
  assert.strictEqual(R.matchRule(rules, "prompt", "m2").id, "any");
  assert.strictEqual(R.matchRule(rules, "prompt", undefined).id, "any");
  assert.strictEqual(R.matchRule(rules, "nice video", "m1"), null);
});

test("matchRule: off/draft rules ignore", () => {
  const off = { ...live({ post_id: "m1" }), id: "off", enabled: false };
  const draft = { ...live({ post_id: "m1" }), id: "draft", draft: true };
  const anyR = { ...live(), id: "any" };
  assert.strictEqual(R.matchRule([off, draft, anyR], "prompt", "m1").id, "any");
  assert.strictEqual(R.matchRule([off, draft], "prompt", "m1"), null);
});

test("matchRule: exact vs contains, any_word, aur keyword rule 'any word' se pehle", () => {
  const exact = { ...live({ keyword_mode: "exact", keywords: ["pdf"] }), id: "exact" };
  assert.strictEqual(R.matchRule([exact], "  PDF ", "m1").id, "exact");
  assert.strictEqual(R.matchRule([exact], "pdf please", "m1"), null);
  const anyWord = { ...live({ post_id: "m1", keyword_mode: "any_word", keywords: [] }), id: "anyword" };
  const kw = { ...live({ post_id: "m1" }), id: "kw" };
  assert.strictEqual(R.matchRule([anyWord, kw], "prompt", "m1").id, "kw");
  assert.strictEqual(R.matchRule([anyWord, kw], "🔥🔥", "m1").id, "anyword");
  assert.strictEqual(R.matchRule([anyWord], "hello", "m2"), null);
});

test("addUtm: dono params jodta hai, purane params rakhta hai, existing utm_source override nahi", () => {
  const u = new URL(R.addUtm("https://site.com/p?ref=a", "Reel Guide #1"));
  assert.strictEqual(u.searchParams.get("ref"), "a");
  assert.strictEqual(u.searchParams.get("utm_source"), "ig_dm");
  assert.strictEqual(u.searchParams.get("utm_campaign"), "reel-guide-1");
  assert.strictEqual(new URL(R.addUtm("https://s.com/?utm_source=x", "A")).searchParams.get("utm_source"), "x");
  assert.strictEqual(R.addUtm("not a url", "A"), "not a url");
  assert.strictEqual(R.slugify("  !!! "), "automation");
});

test("fromLegacy: rules.json ka purana format DB format me", () => {
  const legacy = require("../rules.json").rules[0];
  const r = R.fromLegacy(legacy);
  assert.strictEqual(r.id, legacy.id);
  assert.strictEqual(r.post_id, "any");
  assert.strictEqual(r.require_follow, legacy.requireFollow === true);
  assert.strictEqual(r.opening_button_label, legacy.openingMessage.button);
  assert.strictEqual(r.follow_confirm_label, legacy.followMessage.confirmButton);
  assert.strictEqual(r.delivery_steps.length, legacy.deliver.length);
  const btn = legacy.deliver.findIndex((d) => d.type === "button");
  if (btn >= 0) assert.strictEqual(r.delivery_steps[btn].type, "link_button");
  assert.deepStrictEqual(R.validateRule(r), []);
});

// ---------- security ----------
test("session cookie: sahi chalta hai, tamper/expire/galat key reject", () => {
  const key = S.sessionKey("pw123456", "appsecret");
  const now = 1_000_000;
  const v = S.makeSession(key, 1000, now);
  assert.ok(S.verifySession(key, v, now + 500));
  assert.ok(!S.verifySession(key, v, now + 1500), "expired");
  assert.ok(!S.verifySession(key, v.slice(0, -2) + "xx", now), "tampered sig");
  assert.ok(!S.verifySession(key, v.replace(String(now + 1000), String(now + 9e9)), now), "tampered expiry");
  assert.ok(!S.verifySession(S.sessionKey("other-pw", "appsecret"), v, now), "password change");
  assert.ok(!S.verifySession(key, undefined, now));
});

test("passwordMatches + parseCookies", () => {
  assert.ok(S.passwordMatches("secret-pw", "secret-pw"));
  assert.ok(!S.passwordMatches("secret-pW", "secret-pw"));
  assert.ok(!S.passwordMatches("", "secret-pw"));
  assert.ok(!S.passwordMatches("x", undefined));
  assert.deepStrictEqual(S.parseCookies("a=1; ig_admin=v1.2.x%3D; b"), { a: "1", ig_admin: "v1.2.x=" });
});

test("redact: secrets hat jaate hain, chhote strings nahi chhede", () => {
  const db = "postgres://user:dbPass123@host/db";
  const red = S.makeRedactor(() => ["EAAtoken123", "abc", undefined, db, S.dbPassword(db)]);
  const out = red(`token=EAAtoken123 url=${db} pw=dbPass123 abc`);
  assert.ok(!out.includes("EAAtoken123") && !out.includes("dbPass123") && !out.includes(db));
  assert.ok(out.includes("abc"));
});

// ---------- store (pg-mem par wahi SQL jo Neon par chalega) ----------
test("store: seed sirf ek baar, CRUD, trigger count, events filter, stats, prune", async () => {
  const s = openStore({});
  assert.strictEqual(s.kind, "memory");
  const seedFile = path.join(__dirname, "..", "rules.json");
  assert.ok((await s.init(seedFile)).seeded >= 1);
  assert.strictEqual((await s.init(seedFile)).seeded, 0, "dobara seed nahi");

  const created = await s.createRule("r1", { ...base({ post_meta: { thumbnail_url: "https://cdn/t.jpg" } }), enabled: true, draft: false });
  assert.deepStrictEqual(created.keywords, ["prompt"]);
  assert.strictEqual(created.post_meta.thumbnail_url, "https://cdn/t.jpg");
  assert.strictEqual(created.trigger_count, 0);

  const updated = await s.updateRule("r1", { ...created, name: "Renamed", delivery_steps: [{ type: "image", url: "https://a/i.jpg" }] });
  assert.strictEqual(updated.name, "Renamed");
  assert.strictEqual(updated.delivery_steps[0].type, "image");
  assert.strictEqual(await s.updateRule("missing", created), null);

  await s.incrementTrigger("r1"); await s.incrementTrigger("r1");
  assert.strictEqual((await s.getRule("r1")).trigger_count, 2);

  await s.addEvent({ type: "dm_sent", rule_id: "r1", username: "u1" });
  await s.addEvent({ type: "dm_failed", ok: false, detail: "boom" });
  await s.addEvent({ type: "delivered", rule_id: "r1" });
  assert.deepStrictEqual((await s.listEvents()).map((e) => e.type), ["delivered", "dm_failed", "dm_sent"]);
  assert.deepStrictEqual((await s.listEvents({ type: "errors" })).map((e) => e.type), ["dm_failed"]);
  assert.strictEqual((await s.listEvents({ type: "dm_sent" })).length, 1);
  assert.strictEqual((await s.listEvents({ limit: 2 })).length, 2);
  assert.strictEqual((await s.listEvents({ limit: "1; DROP TABLE rules" })).length, 1, "limit injection-safe");

  const st = await s.stats();
  assert.strictEqual(st.triggers, 2);
  assert.strictEqual(st.dms_sent, 1);
  assert.strictEqual(st.delivered, 1);
  assert.strictEqual(st.active, st.automations);

  await s.pruneEvents(90);
  assert.strictEqual((await s.listEvents()).length, 3, "naye events rehte hain");
  await s.pruneEvents(-1);
  assert.strictEqual((await s.listEvents()).length, 0, "purane events hat jaate hain");

  assert.strictEqual(await s.deleteRule("r1"), true);
  assert.strictEqual(await s.deleteRule("r1"), false);
  assert.strictEqual(await s.getRule("r1"), null);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log("✔", t.name); }
    catch (e) { failed++; console.error("✘", t.name, "\n   ", e.message); }
  }
  console.log(failed ? `\nUNIT: ${failed} FAILED` : `\nUNIT: ${tests.length} PASSED`);
  process.exitCode = failed ? 1 : 0;
})();
