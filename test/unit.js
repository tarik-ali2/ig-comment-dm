// Unit tests: rules (validate / match / UTM / rules.json mapping), security (session / redact), store (pg-mem par asli SQL)
const assert = require("assert");
const path = require("path");
const R = require("../lib/rules");
const S = require("../lib/security");
const { openStore, createStore } = require("../lib/store");
const A = require("../lib/accounts");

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
  await s.addEvent({ type: "dm_sent", ig_account_id: other.id });
  await s.addEvent({ type: "dm_sent", ig_account_id: b1.account.id });
  await s.addEvent({ type: "startup_check" }); // system event (bina account)
  assert.strictEqual((await s.stats({ accountId: other.id })).dms_sent, 1);
  assert.strictEqual((await s.stats({ accountId: other.id })).automations, 1);
  assert.deepStrictEqual((await s.listEvents({ accountId: other.id })).map((e) => e.type), ["startup_check", "dm_sent"]);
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

  const s = createStore(pool, "memory");
  await s.migrate();
  const { account, seeded } = await s.bootstrap({ owner: { id: "u_owner" }, account: acctInput(), seedFile: path.join(__dirname, "..", "rules.json") });
  assert.strictEqual(seeded, 0, "purane rules hain to seed nahi");
  const rules = await s.listRules({ accountId: account.id });
  assert.deepStrictEqual(rules.map((r) => [r.id, r.trigger_count]), [["old1", 7]], "purana data safe + account ko mila");
  assert.strictEqual((await s.stats({ accountId: account.id })).dms_sent, 1);
});

test("store: CRUD, trigger count, events filter, stats, prune", async () => {
  const s = openStore({});
  await s.migrate();
  await s.bootstrap({ owner: { id: "u_owner" }, account: acctInput() });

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
  assert.strictEqual((await s.updateRule("r1", { ...created, ig_account_id: "hacked" })).ig_account_id, null, "update se account nahi badalta");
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
