// Unit tests: rules (validate / match / UTM / rules.json mapping), security (session / redact), store (pg-mem par asli SQL)
const assert = require("assert");
const path = require("path");
const R = require("../lib/rules");
const S = require("../lib/security");
const { openStore, createStore } = require("../lib/store");
const A = require("../lib/accounts");
const AN = require("../lib/analytics");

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

test("token encryption: round trip, har baar alag ciphertext, tamper / galat key reject", () => {
  const key = S.tokenKey("app-secret-1");
  const plain = "EAAsuperSecretToken123";
  const e1 = S.encryptToken(key, plain), e2 = S.encryptToken(key, plain);
  assert.ok(e1.startsWith("v1.") && e1 !== e2, "random IV");
  assert.ok(!e1.includes(plain) && !Buffer.from(e1.slice(3), "base64url").toString("latin1").includes(plain), "plain text nahi dikhna chahiye");
  assert.strictEqual(S.decryptToken(key, e1), plain);
  const bad = e1.slice(0, -3) + (e1.slice(-3) === "AAA" ? "BBB" : "AAA");
  assert.throws(() => S.decryptToken(key, bad), "tampered");
  assert.throws(() => S.decryptToken(S.tokenKey("other"), e1), "galat key");
  assert.throws(() => S.decryptToken(key, "garbage"));
  assert.strictEqual(S.fingerprint(plain).length, 16);
  assert.ok(!S.fingerprint(plain).includes("EAA"));
});

test("accounts: entry.id se sahi account, single-account fallback, disabled skip, graph target", () => {
  const a1 = { id: "a1", ig_user_id: "111" }, a2 = { id: "a2", ig_user_id: "222" }, off = { id: "a3", ig_user_id: "333", enabled: false };
  assert.strictEqual(A.resolveAccount([a1, a2], "222").account, a2);
  assert.strictEqual(A.resolveAccount([a1, a2], 111).account, a1, "number id bhi chale");
  assert.deepStrictEqual(A.resolveAccount([a1, a2], "999"), { account: null, matched: false }, "multi-account me unknown = skip");
  assert.deepStrictEqual(A.resolveAccount([a1], "999"), { account: a1, matched: false }, "single account fallback");
  assert.deepStrictEqual(A.resolveAccount([a1], undefined), { account: a1, matched: false });
  assert.strictEqual(A.resolveAccount([a1, off], "333").account, a1, "disabled account match nahi hota");
  assert.strictEqual(A.resolveAccount([], "1").account, null);
  assert.strictEqual(A.tokenKind("EAAxx"), "EAA");
  assert.strictEqual(A.tokenKind("IGAAxx"), "IGAA");
  assert.deepStrictEqual(A.graphTarget("EAA", {}), { base: "https://graph.facebook.com", version: "v27.0" });
  assert.deepStrictEqual(A.graphTarget("IGAA", {}), { base: "https://graph.instagram.com", version: "v21.0" });
  const pub = A.publicAccount({ id: "a1", ig_user_id: "111", username: "u", token_enc: "v1.x", token: "EAAx", token_kind: "EAA" }, "a1");
  assert.deepStrictEqual(Object.keys(pub).sort(), ["created_at", "enabled", "id", "ig_user_id", "primary", "token_kind", "username"]);
  assert.strictEqual(pub.primary, true);
});

// ---------- store (pg-mem par wahi SQL jo Neon par chalega) ----------
const KEY = S.tokenKey("unit-secret");
const acctInput = (over = {}) => ({ ig_user_id: "1784", username: "brand", token_enc: S.encryptToken(KEY, "EAAunitToken999"), token_origin: "f1", token_kind: "EAA", ...over });

test("store: users + ig_accounts (token encrypted), upsert same id, seed ek baar, rules account-wise", async () => {
  const s = openStore({});
  assert.strictEqual(s.kind, "memory");
  const seedFile = path.join(__dirname, "..", "rules.json");
  await s.migrate();
  await s.migrate(); // dobara chalane par bhi theek
  const b1 = await s.bootstrap({ owner: { id: "u_owner", name: "Owner" }, account: acctInput(), seedFile });
  assert.ok(b1.seeded >= 1);
  assert.strictEqual(b1.user.id, "u_owner");
  assert.strictEqual(b1.account.user_id, "u_owner");
  assert.ok(!JSON.stringify(b1.account).includes("EAAunitToken999"), "DB me token encrypted");
  assert.strictEqual(S.decryptToken(KEY, b1.account.token_enc), "EAAunitToken999");

  const b2 = await s.bootstrap({ owner: { id: "u_owner" }, account: acctInput({ username: "", token_enc: S.encryptToken(KEY, "EAAnewer") }), seedFile });
  assert.strictEqual(b2.seeded, 0, "dobara seed nahi");
  assert.strictEqual(b2.account.id, b1.account.id, "same ig_user_id = same account");
  assert.strictEqual(b2.account.username, "brand", "khaali username purana naam nahi mitata");
  assert.strictEqual(S.decryptToken(KEY, b2.account.token_enc), "EAAnewer");
  assert.strictEqual((await s.listAccounts()).length, 1);

  const seeded = await s.listRules({ accountId: b1.account.id });
  assert.ok(seeded.length >= 1 && seeded.every((r) => r.ig_account_id === b1.account.id));

  // dusra account: uske rules alag
  const other = await s.upsertAccount({ ...acctInput({ ig_user_id: "2000", username: "second" }), user_id: "u_owner" });
  assert.notStrictEqual(other.id, b1.account.id);
  await s.createRule("ro", { ...base(), enabled: true, draft: false }, other.id);
  assert.deepStrictEqual((await s.listRules({ accountId: other.id })).map((r) => r.id), ["ro"]);
  assert.ok(!(await s.listRules({ accountId: b1.account.id })).some((r) => r.id === "ro"));
  assert.strictEqual((await s.listRules()).length, seeded.length + 1, "bina filter sab");
  await s.recordEvent({ type: "dm_sent", ig_account_id: other.id });
  await s.recordEvent({ type: "dm_sent", ig_account_id: b1.account.id });
  await s.recordEvent({ type: "system" }); // system event (bina account)
  assert.strictEqual((await s.stats({ accountId: other.id })).dms_sent, 1);
  assert.strictEqual((await s.stats({ accountId: other.id })).automations, 1);
  assert.deepStrictEqual((await s.listEvents({ accountId: other.id })).map((e) => e.type), ["system", "dm_sent"]);
  assert.deepStrictEqual((await s.listEvents({ accountId: other.id, includeSystem: false })).map((e) => e.type), ["dm_sent"]);
  assert.strictEqual((await s.listEvents({ accountId: b1.account.id, type: "dm_sent" })).length, 1);

  await s.updateAccountToken(other.id, S.encryptToken(KEY, "IGAArefreshed"));
  await s.setAccountUsername(other.id, "renamed");
  const o2 = await s.getAccountByIgUserId("2000");
  assert.strictEqual(S.decryptToken(KEY, o2.token_enc), "IGAArefreshed");
  assert.strictEqual(o2.username, "renamed");
  assert.strictEqual(await s.getAccountByIgUserId("nope"), null);
});

test("store: purana single-account DB migrate hota hai (rules/events safe, account ko assign)", async () => {
  const { newDb } = require("pg-mem");
  const { Pool } = newDb().adapters.createPg();
  const pool = new Pool();
  // pichhle version ka schema (bina ig_account_id)
  await pool.query(`CREATE TABLE rules (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE, draft BOOLEAN NOT NULL DEFAULT FALSE,
    post_id TEXT NOT NULL DEFAULT 'any', post_meta JSONB, keyword_mode TEXT NOT NULL DEFAULT 'contains', keywords JSONB NOT NULL DEFAULT '[]'::jsonb,
    public_replies JSONB NOT NULL DEFAULT '[]'::jsonb, opening_message TEXT NOT NULL DEFAULT '', opening_button_label TEXT NOT NULL DEFAULT '',
    require_follow BOOLEAN NOT NULL DEFAULT TRUE, follow_message TEXT NOT NULL DEFAULT '', follow_profile_label TEXT NOT NULL DEFAULT '',
    follow_confirm_label TEXT NOT NULL DEFAULT '', not_followed_message TEXT NOT NULL DEFAULT '', delivery_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
    utm BOOLEAN NOT NULL DEFAULT FALSE, trigger_count INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE events (id BIGSERIAL PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), type TEXT NOT NULL,
    ok BOOLEAN NOT NULL DEFAULT TRUE, rule_id TEXT, username TEXT, igsid TEXT, detail TEXT)`);
  await pool.query("INSERT INTO rules (id, name, trigger_count) VALUES ('old1', 'Purani automation', 7)");
  await pool.query("INSERT INTO events (type) VALUES ('dm_sent')");
  await pool.query("INSERT INTO events (type, rule_id) VALUES ('comment_matched', 'old1')");
  await pool.query("INSERT INTO events (type, ok) VALUES ('dm_failed', false)");

  const s = createStore(pool, "memory");
  await s.migrate();
  const { account, seeded } = await s.bootstrap({ owner: { id: "u_owner" }, account: acctInput(), seedFile: path.join(__dirname, "..", "rules.json") });
  assert.strictEqual(seeded, 0, "purane rules hain to seed nahi");
  const rules = await s.listRules({ accountId: account.id });
  assert.deepStrictEqual(rules.map((r) => [r.id, r.trigger_count]), [["old1", 7]], "purana data safe + account ko mila");
  assert.deepStrictEqual((await s.listEvents({ accountId: account.id })).map((e) => e.type).sort(), ["comment_received", "dm_sent", "error"], "purane event types naye naam");
  // daily_stats naya bana -> purane events se bhar gaya
  assert.strictEqual((await s.stats({ accountId: account.id })).dms_sent, 1);
  const rows = await s.dailyStats({ accountId: account.id, fromDay: "2000-01-01" });
  assert.strictEqual(rows.find((r) => r.type === "comment_received").rule_id, "old1");
  // dobara migrate/bootstrap: double count nahi
  await s.migrate();
  await s.bootstrap({ owner: { id: "u_owner" }, account: acctInput() });
  assert.strictEqual((await s.stats({ accountId: account.id })).dms_sent, 1);
});

test("analytics helpers: din (IST), range, bot filter, CSV safe", () => {
  assert.strictEqual(AN.dayKey(new Date("2026-12-06T20:00:00Z"), "Asia/Kolkata"), "2026-12-07", "IST me agla din");
  assert.strictEqual(AN.dayKey(new Date("2026-12-06T18:29:00Z"), "Asia/Kolkata"), "2026-12-06");
  assert.strictEqual(AN.dayStart("2026-12-07", "Asia/Kolkata").toISOString(), "2026-12-06T18:30:00.000Z");
  const days = AN.rangeDays(7, new Date("2026-12-06T10:00:00Z"), "Asia/Kolkata");
  assert.deepStrictEqual([days.length, days[0], days[6]], [7, "2026-11-30", "2026-12-06"]);
  assert.strictEqual(AN.parseRange("90"), 90);
  assert.strictEqual(AN.parseRange("5"), 30, "galat range = 30");
  const chrome = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36";
  const igApp = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 320.0.0.0";
  assert.strictEqual(AN.isBot("GET", chrome), false);
  assert.strictEqual(AN.isBot("GET", igApp), false, "Instagram in-app browser asli click");
  assert.strictEqual(AN.isBot("HEAD", chrome), true, "HEAD = bot");
  assert.strictEqual(AN.isBot("GET", "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)"), true);
  assert.strictEqual(AN.isBot("GET", "Instagram 219.0.0.12.117 Android"), true, "bina Mozilla Instagram fetcher");
  assert.strictEqual(AN.isBot("GET", "meta-externalagent/1.1"), true);
  assert.strictEqual(AN.isBot("GET", ""), true, "khaali UA");
  assert.strictEqual(AN.csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)", "formula injection");
  assert.strictEqual(AN.csvCell('a,"b"'), '"a,""b"""');
  assert.strictEqual(AN.toCsv(["a", "b"], [[1, null]]), "a,b\r\n1,\r\n");
});

test("analytics: KPI, funnel %, trend, top automations/reels, followers change", () => {
  const days = ["2026-12-01", "2026-12-02"];
  const rows = [
    { day: "2026-12-01", rule_id: "r1", media_id: "m1", type: "comment_received", count: 10 },
    { day: "2026-12-02", rule_id: "r1", media_id: "m1", type: "comment_received", count: 10 },
    { day: "2026-12-02", rule_id: "r2", media_id: "m2", type: "comment_received", count: 5 },
    { day: "2026-12-01", rule_id: "r1", media_id: "m1", type: "dm_sent", count: 18 },
    { day: "2026-12-02", rule_id: "r1", media_id: "", type: "button_opened", count: 15 },
    { day: "2026-12-02", rule_id: "r1", media_id: "", type: "follow_check_passed", count: 9 },
    { day: "2026-12-02", rule_id: "r1", media_id: "", type: "delivered", count: 12 },
    { day: "2026-12-02", rule_id: "r1", media_id: "", type: "link_clicked", count: 3 },
    { day: "2026-11-01", rule_id: "r1", media_id: "", type: "link_clicked", count: 99 }, // range se bahar: trend me nahi
    { day: "2026-12-02", rule_id: "", media_id: "", type: "system", count: 4 }, // untracked: ignore
  ];
  const a = AN.buildAnalytics({
    days, rows, contacts: { leads: 7, gate_hit: 8, gate_gained: 2 },
    snapshots: [{ day: "2026-12-02", followers_count: 1050 }, { day: "2026-12-01", followers_count: 1000 }],
    rules: [{ id: "r1", name: "Guide", post_id: "m1", post_meta: { thumbnail_url: "https://cdn/t.jpg" } }],
  });
  assert.strictEqual(a.kpis.comments, 25);
  assert.strictEqual(a.kpis.delivered, 12);
  assert.strictEqual(a.kpis.clicks, 102, "KPI me jo rows aayi sab (query hi range filter karti hai)");
  assert.deepStrictEqual(a.kpis.gate, { hit: 8, gained: 2, rate: 25 });
  assert.strictEqual(a.kpis.leads, 7);
  assert.deepStrictEqual(a.kpis.followers, { now: 1050, change: 50, since: "2026-12-01" });
  assert.deepStrictEqual(a.trend.map((t) => t.comments), [10, 15]);
  assert.deepStrictEqual(a.funnel.map((f) => f.value), [25, 15, 9, 12, 102]);
  assert.strictEqual(a.funnel[1].of_prev, 60);
  assert.strictEqual(a.funnel[0].of_prev, null);
  assert.strictEqual(a.topAutomations[0].rule_id, "r1");
  assert.strictEqual(a.topAutomations[0].name, "Guide");
  assert.strictEqual(a.topAutomations.find((t) => t.rule_id === "r2").exists, false, "delete hui automation");
  assert.deepStrictEqual(a.topReels.map((r) => r.media_id), ["m1", "m2"]);
  assert.strictEqual(a.topReels[0].post_meta.thumbnail_url, "https://cdn/t.jpg");
  const empty = AN.buildAnalytics({ days, rows: [], contacts: {}, snapshots: [], rules: [] });
  assert.deepStrictEqual([empty.kpis.gate.rate, empty.kpis.followers.now, empty.kpis.followers.change], [null, null, null], "data nahi to null, 0% nahi");
});

test("store: contacts (follow-gate se aaya), tracked link dedupe, snapshots, daily stats", async () => {
  let day = "2026-12-05";
  const s = openStore({ today: () => day });
  await s.migrate();
  const { account } = await s.bootstrap({ owner: { id: "u_owner" }, account: acctInput() });
  const A1 = account.id;
  const ev = (type, igsid, extra = {}) => s.contactEvent(type, { accountId: A1, igsid, ...extra });

  await ev("comment_received", "u1", { username: "alice", ruleId: "r1" });
  await ev("comment_received", "u1", { username: "", ruleId: "r2" });
  await ev("follow_check_passed", "u1"); // pehle fail nahi hua -> gate se nahi aaya
  let c = (await s.listContacts({ accountId: A1 })).contacts[0];
  assert.deepStrictEqual([c.username, c.comments, c.first_rule_id, c.last_rule_id, c.followed_via_gate], ["alice", 2, "r1", "r2", false]);

  await ev("comment_received", "u2", { username: "bob", ruleId: "r1" });
  await ev("follow_check_failed", "u2");
  await ev("follow_check_failed", "u2");
  await ev("follow_check_passed", "u2");
  await ev("delivered", "u2");
  await ev("link_clicked", "u2");
  c = (await s.listContacts({ accountId: A1, q: "@bo" })).contacts[0];
  assert.ok(c.followed_via_gate && c.gate_passed_at && c.gate_failed_at, "fail -> pass = gate se aaya");
  assert.deepStrictEqual([c.delivered, c.clicks], [1, 1]);
  assert.strictEqual((await s.listContacts({ accountId: A1, gate: true })).total, 1);
  assert.strictEqual((await s.listContacts({ accountId: A1, delivered: true })).total, 1);
  assert.strictEqual((await s.listContacts({ accountId: A1, ruleId: "r2" })).total, 1);
  assert.strictEqual((await s.listContacts({ accountId: "other" })).total, 0, "dusre account ke contacts nahi");
  assert.strictEqual((await s.listContacts({ accountId: A1, q: "%" })).total, 2);
  assert.strictEqual((await s.listContacts({ accountId: A1, limit: 1, offset: 1 })).contacts.length, 1);
  assert.deepStrictEqual(await s.contactStats({ accountId: A1, from: new Date(Date.now() - 3600e3) }), { leads: 2, gate_hit: 1, gate_gained: 1 });
  assert.deepStrictEqual(await s.contactStats({ accountId: A1, from: new Date(Date.now() + 3600e3) }), { leads: 0, gate_hit: 0, gate_gained: 0 });
  assert.strictEqual(await s.contactEvent("delivered", { accountId: A1, igsid: "" }), null, "bina igsid kuch nahi");

  await s.createLink({ code: "abc12345", accountId: A1, ruleId: "r1", igsid: "u2", url: "https://example.com/x" });
  assert.strictEqual((await s.getLink("abc12345")).url, "https://example.com/x");
  assert.ok(await s.registerClick("abc12345", 10000), "pehla click gina");
  assert.strictEqual(await s.registerClick("abc12345", 10000), null, "10 sec ke andar dobara nahi");
  assert.ok(await s.registerClick("abc12345", 0), "dedupe window ke baad gina");
  assert.strictEqual((await s.getLink("abc12345")).clicks, 2);
  assert.strictEqual(await s.getLink("nope"), null);

  assert.strictEqual(await s.hasSnapshot(A1), false);
  await s.saveSnapshot({ accountId: A1, followers: 100, media: 9 });
  await s.saveSnapshot({ accountId: A1, followers: 101, media: 9 }); // same din = update
  day = "2026-12-06";
  await s.saveSnapshot({ accountId: A1, followers: 120, media: 10 });
  assert.ok(await s.hasSnapshot(A1, "2026-12-05"));
  assert.deepStrictEqual((await s.listSnapshots(A1, "2026-12-01")).map((x) => [x.day, x.followers_count]), [["2026-12-05", 101], ["2026-12-06", 120]]);

  await s.recordEvent({ type: "comment_received", ig_account_id: A1, rule_id: "r1", media_id: "m1" });
  await s.recordEvent({ type: "comment_received", ig_account_id: A1, rule_id: "r1", media_id: "m1" });
  await s.recordEvent({ type: "system", ig_account_id: A1 }); // untracked: rollup me nahi
  const rows = await s.dailyStats({ accountId: A1, fromDay: "2026-12-06" });
  assert.deepStrictEqual(rows.map((r) => [r.day, r.type, r.count]), [["2026-12-06", "comment_received", 2]]);
  assert.strictEqual((await s.dailyStats({ accountId: A1, fromDay: "2026-12-06", ruleId: "r9" })).length, 0);
});

test("store: CRUD, trigger count, events filter, stats, prune", async () => {
  const s = openStore({});
  await s.migrate();
  const { account: crudAcct } = await s.bootstrap({ owner: { id: "u_owner" }, account: acctInput() });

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

  await s.recordEvent({ type: "dm_sent", rule_id: "r1", username: "u1", ig_account_id: crudAcct.id });
  await s.recordEvent({ type: "error", ok: false, detail: "boom", ig_account_id: crudAcct.id });
  await s.recordEvent({ type: "delivered", rule_id: "r1", ig_account_id: crudAcct.id });
  assert.deepStrictEqual((await s.listEvents()).map((e) => e.type), ["delivered", "error", "dm_sent"]);
  assert.deepStrictEqual((await s.listEvents({ type: "errors" })).map((e) => e.type), ["error"]);
  assert.strictEqual((await s.listEvents({ type: "dm_sent" })).length, 1);
  assert.deepStrictEqual((await s.listEvents({ ruleId: "r1" })).map((e) => e.type), ["delivered", "dm_sent"], "automation filter");
  assert.strictEqual((await s.listEvents({ limit: 2 })).length, 2);
  assert.strictEqual((await s.listEvents({ limit: "1; DROP TABLE rules" })).length, 1, "limit injection-safe");

  const st = await s.stats();
  assert.strictEqual(st.triggers, 2);
  assert.strictEqual(st.dms_sent, 1);
  assert.strictEqual(st.delivered, 1);
  assert.strictEqual(st.active, st.automations);

  await s.pruneEvents(90);
  assert.strictEqual((await s.listEvents()).length, 3, "naye events rehte hain");
  assert.strictEqual((await s.updateRule("r1", { ...created, ig_account_id: "hacked" })).ig_account_id, null, "update se account nahi badalta");
  await s.pruneEvents(-1);
  assert.strictEqual((await s.listEvents()).length, 0, "purane events hat jaate hain");

  assert.strictEqual(await s.deleteRule("r1"), true);
  assert.strictEqual(await s.deleteRule("r1"), false);
  assert.strictEqual(await s.getRule("r1"), null);
});

test("store: live rules cache — sirf ON+published, cache se, app ke har rule change pe fresh", async () => {
  const { newDb } = require("pg-mem");
  const { Pool } = newDb().adapters.createPg();
  const pool = new Pool();
  const s = createStore(pool, "memory");
  await s.migrate();
  const { account } = await s.bootstrap({ owner: { id: "u_owner" }, account: acctInput() });
  const other = await s.upsertAccount({ ...acctInput({ ig_user_id: "2000" }), user_id: "u_owner" });
  const ids = async (acc) => (await s.activeRules(acc)).map((r) => r.id).sort();
  await s.createRule("on1", live(), account.id);
  await s.createRule("off1", { ...live(), enabled: false }, account.id);
  await s.createRule("dr1", { ...live(), draft: true }, account.id);
  await s.createRule("oth", live(), other.id);
  assert.deepStrictEqual(await ids(account.id), ["on1"]);
  assert.deepStrictEqual(await ids(other.id), ["oth"], "account-wise");
  // DB me seedha (app ke bahar) badla: cache hit, purana hi milta hai
  await pool.query("UPDATE rules SET enabled = false WHERE id = 'on1'");
  assert.deepStrictEqual(await ids(account.id), ["on1"], "cache se aaya, DB query nahi");
  // app se koi bhi change -> turant fresh
  await s.updateRule("off1", { ...(await s.getRule("off1")), enabled: true });
  assert.deepStrictEqual(await ids(account.id), ["off1"]);
  await s.createRule("new1", live(), account.id);
  assert.deepStrictEqual(await ids(account.id), ["new1", "off1"]);
  await s.deleteRule("new1");
  assert.deepStrictEqual(await ids(account.id), ["off1"]);
  await s.incrementTrigger("off1"); // trigger count se matching nahi badalti
  assert.deepStrictEqual(await ids(account.id), ["off1"]);
});

// ---------- safety (Meta-safe sending) ----------
const SF = require("../lib/safety");

test("safety: STOP/START sirf poore message par, Hinglish + punctuation", () => {
  for (const t of ["STOP", "Stop!!", " band karo ", "Mat bhejo.", "unsubscribe", "nahi chahiye"]) assert.ok(SF.isOptOut(t), t);
  for (const t of ["stop the video", "price?", "", null, "don't stop"]) assert.ok(!SF.isOptOut(t), String(t));
  for (const t of ["START", "start", "Chalu karo"]) assert.ok(SF.isOptIn(t), t);
  assert.ok(!SF.isOptIn("start kab hoga"));
});

test("safety: env numbers + warm-up limits", () => {
  assert.strictEqual(SF.envNum(undefined, 5), 5);
  assert.strictEqual(SF.envNum("", 5), 5);
  assert.strictEqual(SF.envNum("0", 5), 0, "0 valid hai");
  assert.strictEqual(SF.envNum("abc", 5), 5);
  assert.strictEqual(SF.envNum("-3", 5), 5);
  assert.ok(SF.envOn(undefined) && SF.envOn("on") && !SF.envOn("off") && !SF.envOn("0") && !SF.envOn("FALSE"));
  assert.strictEqual(SF.warmupLimit(0, 1000), 100);
  assert.strictEqual(SF.warmupLimit(3, 1000), 200);
  assert.strictEqual(SF.warmupLimit(6.9, 1000), 400);
  assert.strictEqual(SF.warmupLimit(7, 1000), 1000);
  assert.strictEqual(SF.warmupLimit(0, 50), 50, "max warm-up se kam ho to max");
  assert.strictEqual(SF.warmupLimit(0, 1000, false), 1000, "warm-up off");
  assert.strictEqual(SF.warmupLimit(30, 0), Infinity, "0 = no limit");
  assert.strictEqual(SF.warmupLimit(NaN, 1000), 1000, "connect date pata nahi = warm-up nahi");
  assert.strictEqual(SF.stepDelayMs(1000, () => 0), 1000);
  assert.strictEqual(SF.stepDelayMs(1000, () => 1), 2000);
  assert.strictEqual(SF.stepDelayMs(0), 0);
});

test("safety: pacer — account-wise line, gap, hourly cap queue karta hai (skip nahi)", async () => {
  let t = 0;
  const waits = [];
  const sleep = async (ms) => { waits.push(Math.round(ms)); t += ms; };
  const paced = SF.createPacer({ gapMs: 2000, hourlyLimit: 3, sleep, now: () => t, random: () => 0 });
  const order = [];
  await Promise.all([1, 2, 3, 4].map((i) => paced("a1", async () => order.push(["a1", i, t]))));
  assert.deepStrictEqual(order.map((o) => o[1]), [1, 2, 3, 4], "order same");
  assert.deepStrictEqual(order.slice(0, 3).map((o) => o[2]), [0, 2000, 4000], "2 sec gap");
  assert.strictEqual(order[3][2], 3600 * 1000, "4th ghante ke baad (hourly cap 3)");
  const before = waits.length;
  await paced("b2", async () => order.push(["b2", 1, t]));
  assert.strictEqual(waits.length, before, "dusre account ki line alag, wait nahi");
  // fail hua kaam line nahi todta
  await assert.rejects(paced("a1", async () => { throw new Error("x"); }));
  assert.strictEqual(await paced("a1", async () => "ok"), "ok");
});

test("safety: daily cap — DB se seed, limit, release, din badle to reset", async () => {
  let day = "2026-12-01", seeds = 0;
  const cap = SF.createDailyCap({ today: () => day, limitFor: () => 3, seed: async () => { seeds++; return 2; } });
  const a = { id: "a1" };
  const r1 = await cap.reserve(a);
  assert.deepStrictEqual([r1.ok, r1.used, r1.limit], [true, 3, 3], "restart se pehle ke 2 + ye 1");
  const r2 = await cap.reserve(a);
  assert.strictEqual(r2.ok, false, "limit poori");
  r1.release(); r1.release(); // dobara release se double nahi
  assert.strictEqual((await cap.reserve(a)).ok, true, "fail DM ka slot wapas");
  assert.strictEqual((await cap.reserve(a)).ok, false);
  assert.strictEqual(seeds, 1, "seed din me ek baar");
  day = "2026-12-02";
  assert.strictEqual((await cap.reserve(a)).used, 3, "naya din: seed + 1");
  const broken = SF.createDailyCap({ today: () => day, limitFor: () => 1, seed: async () => { throw new Error("db"); } });
  assert.strictEqual((await broken.reserve(a)).ok, true, "seed fail ho to bhi chale");
});

test("store: opt-out (STOP/START) account-wise, contacts/leads par asar nahi", async () => {
  const s = openStore({});
  await s.migrate();
  const { account } = await s.bootstrap({ owner: { id: "u_owner" }, account: acctInput() });
  assert.strictEqual(await s.isOptedOut(account.id, "u9"), false);
  assert.ok(await s.setOptOut({ accountId: account.id, igsid: "u9" }));
  await s.setOptOut({ accountId: account.id, igsid: "u9" }); // dobara STOP: error nahi
  assert.strictEqual(await s.isOptedOut(account.id, "u9"), true);
  assert.strictEqual(await s.isOptedOut("other", "u9"), false, "dusre account par nahi");
  assert.strictEqual((await s.listContacts({ accountId: account.id })).total, 0, "STOP se lead nahi banta");
  await s.setOptOut({ accountId: account.id, igsid: "u9", optedOut: false });
  assert.strictEqual(await s.isOptedOut(account.id, "u9"), false);
  assert.strictEqual(await s.setOptOut({ accountId: account.id, igsid: "" }), false);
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
