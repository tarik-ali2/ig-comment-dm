// Postgres store (Neon). DATABASE_URL na ho to pg-mem (memory Postgres) par wahi SQL chalta hai.
// Multi-account base: users -> ig_accounts (token encrypted) -> rules/events (ig_account_id)
const fs = require("fs");
const crypto = require("crypto");
const { fromLegacy } = require("./rules");
const { TRACKED_SET, dayKey } = require("./analytics");

const JSON_COLS = new Set(["post_meta", "keywords", "public_replies", "delivery_steps"]);
const RULE_COLS = [
  "name", "enabled", "draft", "post_id", "post_meta", "keyword_mode", "keywords", "public_replies",
  "opening_message", "opening_button_label", "require_follow", "follow_message", "follow_profile_label",
  "follow_confirm_label", "not_followed_message", "delivery_steps", "utm",
];
const newId = (prefix) => prefix + crypto.randomBytes(5).toString("hex");

// table -> uske create statements (sirf tab chalte hain jab table na ho; pg-mem dobara CREATE ... IF NOT EXISTS nahi jhel pata)
const SCHEMA = {
  users: [`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE,
    password_hash TEXT,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user',
    invite_code TEXT,
    plan TEXT NOT NULL DEFAULT 'free',
    plan_expires_at TIMESTAMPTZ,
    last_login TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS users_email_idx ON users (email)`,
  `CREATE INDEX IF NOT EXISTS users_invite_idx ON users (invite_code)`],
  ig_accounts: [`CREATE TABLE IF NOT EXISTS ig_accounts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id),
    ig_user_id TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL DEFAULT '',
    token_enc TEXT NOT NULL,
    token_origin TEXT NOT NULL DEFAULT '',
    token_kind TEXT NOT NULL DEFAULT 'IGAA',
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS ig_accounts_user_idx ON ig_accounts (user_id)`],
  rules: [`CREATE TABLE IF NOT EXISTS rules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    draft BOOLEAN NOT NULL DEFAULT FALSE,
    post_id TEXT NOT NULL DEFAULT 'any',
    post_meta JSONB,
    keyword_mode TEXT NOT NULL DEFAULT 'contains',
    keywords JSONB NOT NULL DEFAULT '[]'::jsonb,
    public_replies JSONB NOT NULL DEFAULT '[]'::jsonb,
    opening_message TEXT NOT NULL DEFAULT '',
    opening_button_label TEXT NOT NULL DEFAULT '',
    require_follow BOOLEAN NOT NULL DEFAULT TRUE,
    follow_message TEXT NOT NULL DEFAULT '',
    follow_profile_label TEXT NOT NULL DEFAULT '',
    follow_confirm_label TEXT NOT NULL DEFAULT '',
    not_followed_message TEXT NOT NULL DEFAULT '',
    delivery_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
    utm BOOLEAN NOT NULL DEFAULT FALSE,
    trigger_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`],
  events: [`CREATE TABLE IF NOT EXISTS events (
    id BIGSERIAL PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    type TEXT NOT NULL,
    ok BOOLEAN NOT NULL DEFAULT TRUE,
    rule_id TEXT,
    username TEXT,
    igsid TEXT,
    detail TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS events_type_idx ON events (type)`],
  // ek insaan (igsid) per account: pehli/aakhri baar, kitne comment/delivery/click, follow-gate se aaya ya nahi
  contacts: [`CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY,
    ig_account_id TEXT NOT NULL,
    igsid TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
    first_rule_id TEXT,
    last_rule_id TEXT,
    comments INTEGER NOT NULL DEFAULT 0,
    delivered INTEGER NOT NULL DEFAULT 0,
    clicks INTEGER NOT NULL DEFAULT 0,
    gate_failed_at TIMESTAMPTZ,
    gate_passed_at TIMESTAMPTZ,
    followed_via_gate BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE (ig_account_id, igsid)
  )`,
  `CREATE INDEX IF NOT EXISTS contacts_account_idx ON contacts (ig_account_id)`],
  // roz ka rollup: events 90 din baad delete hon to bhi analytics rahe
  daily_stats: [`CREATE TABLE IF NOT EXISTS daily_stats (
    ig_account_id TEXT NOT NULL,
    day TEXT NOT NULL,
    rule_id TEXT NOT NULL DEFAULT '',
    media_id TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (ig_account_id, day, rule_id, media_id, type)
  )`],
  // tracked links: /r/<code> -> asli URL (har contact + link ka alag code)
  links: [`CREATE TABLE IF NOT EXISTS links (
    code TEXT PRIMARY KEY,
    ig_account_id TEXT NOT NULL,
    rule_id TEXT,
    igsid TEXT,
    url TEXT NOT NULL,
    clicks INTEGER NOT NULL DEFAULT 0,
    last_click_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`],
  follower_snapshots: [`CREATE TABLE IF NOT EXISTS follower_snapshots (
    ig_account_id TEXT NOT NULL,
    day TEXT NOT NULL,
    followers_count INTEGER,
    media_count INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (ig_account_id, day)
  )`],
  // jisne DM me STOP bola: us account se automation DM nahi (START se hat jata hai). contacts se alag taaki leads na bigde.
  opt_outs: [`CREATE TABLE IF NOT EXISTS opt_outs (
    ig_account_id TEXT NOT NULL,
    igsid TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (ig_account_id, igsid)
  )`],
};
// purane DB me ye columns baad me judte hain: [table, column, type, index?]
const ADDED_COLUMNS = [
  ["rules", "ig_account_id", "TEXT", true],
  ["events", "ig_account_id", "TEXT", true],
  ["events", "media_id", "TEXT", false],
];
const ACCOUNT_SCOPED = ["rules", "events"];
// pichhle version ke event types -> naye tracked types
const OLD_TYPES = {
  comment_received: ["comment_matched"],
  follow_check_failed: ["follow_gate", "not_following"],
  system: ["startup_check", "token_refreshed"],
  error: ["dm_failed", "public_reply_failed", "follow_check_error", "deliver_failed", "rule_missing", "rule_off",
    "comment_error", "postback_error", "token_refresh_failed", "account_unknown", "webhook_error"],
};
const CONTACT_COLS = "id, ig_account_id, igsid, username, first_seen, last_seen, first_rule_id, last_rule_id, comments, delivered, clicks, gate_failed_at, gate_passed_at, followed_via_gate";

function createStore(pool, kind, { today = () => dayKey() } = {}) {
  const q = async (text, params) => (await pool.query(text, params)).rows;
  const ph = (col, i) => (JSON_COLS.has(col) ? `$${i}::jsonb` : `$${i}`);
  const val = (col, v) => (JSON_COLS.has(col) ? (v == null ? null : JSON.stringify(v)) : v);
  const missing = (e) => /does not exist|not found/i.test(e.message);
  async function tableExists(name) {
    try { await q(`SELECT 1 FROM ${name} LIMIT 1`); return true; }
    catch (e) { if (missing(e)) return false; throw e; }
  }
  async function columnExists(table, col) {
    try { await q(`SELECT ${col} FROM ${table} LIMIT 1`); return true; }
    catch (e) { if (missing(e)) return false; throw e; }
  }
  // accountId diya ho to us account ka data; events me bina-account wale (system) events bhi
  const scope = (accountId, params, { orNull = false } = {}) => {
    if (!accountId) return null;
    params.push(String(accountId));
    return orNull ? `(ig_account_id = $${params.length} OR ig_account_id IS NULL)` : `ig_account_id = $${params.length}`;
  };
  const where = (conds) => (conds.filter(Boolean).length ? " WHERE " + conds.filter(Boolean).join(" AND ") : "");

  // live (ON + published) rules ka memory cache: har comment pe DB query nahi.
  // App se koi bhi rule change (create/update/delete/bootstrap) cache turant saaf karta hai;
  // DB me bahar se kuch badle to bhi RULE_CACHE_MS me fresh ho jata hai.
  const RULE_CACHE_MS = 5 * 60 * 1000;
  const ruleCache = new Map(); // accountId -> { t, rules: Promise<rule[]> }
  const dropRuleCache = () => ruleCache.clear();

  const store = {
    kind,

    // tables banao + purane DB me ig_account_id column jodo (data safe rehta hai)
    async migrate() {
      const created = [];
      for (const [table, statements] of Object.entries(SCHEMA)) {
        if (await tableExists(table)) continue;
        for (const sql of statements) await q(sql);
        created.push(table);
      }
      for (const [table, col, type, index] of ADDED_COLUMNS) {
        if (await columnExists(table, col)) continue;
        await q(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
        if (index) await q(`CREATE INDEX IF NOT EXISTS ${table}_${col}_idx ON ${table} (${col})`);
      }
      for (const [type, old] of Object.entries(OLD_TYPES))
        await q(`UPDATE events SET type = $1 WHERE type IN (${old.map((_, i) => "$" + (i + 2)).join(", ")})`, [type, ...old]);
      store.dailyFresh = created.includes("daily_stats"); // naya bana to bootstrap purane events se bharega
      return { created };
    },

    // owner user + .env wala account pakka karo, bina-account purana data usko do,
    // rules table khaali ho tabhi rules.json se seed (admin ke edits overwrite nahi hote)
    async bootstrap({ owner, account, seedFile } = {}) {
      const user = await store.ensureUser(owner || { id: "u_owner", name: "Owner" });
      const acct = await store.upsertAccount({ ...account, user_id: user.id });
      for (const table of ACCOUNT_SCOPED) await q(`UPDATE ${table} SET ig_account_id = $1 WHERE ig_account_id IS NULL`, [acct.id]);
      if (store.dailyFresh) { await store.rollupFromEvents(); store.dailyFresh = false; }
      const [{ n }] = await q("SELECT COUNT(*)::int AS n FROM rules");
      let seeded = 0;
      if (n === 0 && seedFile && fs.existsSync(seedFile)) {
        const legacy = JSON.parse(fs.readFileSync(seedFile, "utf8")).rules || [];
        for (const r of legacy) {
          const rule = fromLegacy(r);
          if (!rule.id) continue;
          await store.createRule(rule.id, rule, acct.id);
          seeded++;
        }
      }
      dropRuleCache(); // purane rules ko account mila ho sakta hai
      return { user, account: acct, seeded };
    },

    ping: () => q("SELECT 1 AS ok"),

    // ---------- users / accounts ----------
    async ensureUser({ id, email = null, name = "", role = "owner" }) {
      const found = (await q("SELECT * FROM users WHERE id = $1", [id]))[0];
      if (found) return found;
      return (await q("INSERT INTO users (id, email, name, role) VALUES ($1, $2, $3, $4) RETURNING *", [id, email, name, role]))[0];
    },

    async findUserByEmail(email) {
      return (await q("SELECT * FROM users WHERE email = $1", [String(email || "")]))[0] || null;
    },

    async findUserByInviteCode(code) {
      return (await q("SELECT * FROM users WHERE invite_code = $1 AND role = 'admin'", [String(code || "")]))[0] || null;
    },

    async createUser({ email, password, name = "", role = "user", inviteCode = null }) {
      const pwHash = password ? crypto.pbkdf2Sync(password, "clickbro-salt", 100000, 32, "sha256").toString("hex") : null;
      const id = newId("u");
      const rows = await q(
        "INSERT INTO users (id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, $5) RETURNING *",
        [id, email, pwHash, name, role]
      );
      return rows[0];
    },

    async verifyPassword(email, password) {
      const user = await store.findUserByEmail(email);
      if (!user || !user.password_hash) return null;
      const hash = crypto.pbkdf2Sync(password, "clickbro-salt", 100000, 32, "sha256").toString("hex");
      if (hash !== user.password_hash) return null;
      await q("UPDATE users SET last_login = now() WHERE id = $1", [user.id]);
      return user;
    },

    async updateUserRole(userId, role) {
      return (await q("UPDATE users SET role = $1 WHERE id = $2 RETURNING *", [role, userId]))[0] || null;
    },

    async listUsers() {
      return q("SELECT id, email, name, role, plan, created_at, last_login FROM users ORDER BY created_at ASC");
    },

    async getUserWithAccounts(userId) {
      const user = (await q("SELECT * FROM users WHERE id = $1", [String(userId)]))[0];
      if (!user) return null;
      const accounts = await q("SELECT * FROM ig_accounts WHERE user_id = $1 ORDER BY created_at ASC", [userId]);
      return { ...user, accounts };
    },

    async getAccountByIgUserId(igUserId, userId = null) {
      const sql = userId ? "SELECT * FROM ig_accounts WHERE ig_user_id = $1 AND user_id = $2" : "SELECT * FROM ig_accounts WHERE ig_user_id = $1";
      const params = userId ? [String(igUserId || ""), String(userId)] : [String(igUserId || "")];
      return (await q(sql, params))[0] || null;
    },

    listAccounts: (userId = null) => userId ? q("SELECT * FROM ig_accounts WHERE user_id = $1 ORDER BY created_at ASC", [userId]) : q("SELECT * FROM ig_accounts ORDER BY created_at ASC"),

    // ig_user_id same ho to update (id wahi rehta hai), warna naya account; reconnect pe enabled phir TRUE
    async upsertAccount({ user_id, ig_user_id, username = "", token_enc, token_origin = "", token_kind = "IGAA" }) {
      if (!ig_user_id || !token_enc) throw new Error("account ke liye ig_user_id aur token_enc chahiye");
      const prev = await store.getAccountByIgUserId(ig_user_id, user_id);
      if (prev) {
        return (await q(
          `UPDATE ig_accounts SET user_id = $1, username = $2, token_enc = $3, token_origin = $4, token_kind = $5, enabled = TRUE, updated_at = now()
           WHERE id = $6 RETURNING *`,
          [user_id, username || prev.username || "", token_enc, token_origin, token_kind, prev.id]
        ))[0];
      }
      return (await q(
        `INSERT INTO ig_accounts (id, user_id, ig_user_id, username, token_enc, token_origin, token_kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [newId("a"), user_id, String(ig_user_id), username || "", token_enc, token_origin, token_kind]
      ))[0];
    },

    updateAccountToken: (id, tokenEnc) => q("UPDATE ig_accounts SET token_enc = $1, updated_at = now() WHERE id = $2", [tokenEnc, id]),
    setAccountUsername: (id, username) => q("UPDATE ig_accounts SET username = $1, updated_at = now() WHERE id = $2", [username, id]),
    setAccountEnabled: (id, on) => q("UPDATE ig_accounts SET enabled = $1, updated_at = now() WHERE id = $2", [Boolean(on), String(id)]),
    getAccount: (id) => q("SELECT * FROM ig_accounts WHERE id = $1", [String(id || "")]).then((r) => r[0] || null),

    // ---------- rules ----------
    listRules({ accountId } = {}) {
      const params = [];
      return q(`SELECT * FROM rules${where([scope(accountId, params)])} ORDER BY created_at ASC, id ASC`, params);
    },

    // webhook ke liye: sirf live rules, memory cache se (upar dekho)
    activeRules(accountId) {
      const key = String(accountId || "");
      const hit = ruleCache.get(key);
      if (hit && Date.now() - hit.t < RULE_CACHE_MS) return hit.rules;
      const entry = { t: Date.now(), rules: store.listRules({ accountId }).then((rows) => rows.filter((r) => r.enabled && !r.draft)) };
      ruleCache.set(key, entry);
      entry.rules.catch(() => { if (ruleCache.get(key) === entry) ruleCache.delete(key); }); // fail hua to agli baar dobara try
      return entry.rules;
    },

    async getRule(id) {
      return (await q("SELECT * FROM rules WHERE id = $1", [String(id || "")]))[0] || null;
    },

    async createRule(id, rule, accountId = null) {
      const cols = ["id", "ig_account_id", ...RULE_COLS];
      const rows = await q(
        `INSERT INTO rules (${cols.join(", ")}) VALUES (${cols.map((c, i) => ph(c, i + 1)).join(", ")}) RETURNING *`,
        [id, accountId, ...RULE_COLS.map((c) => val(c, rule[c]))]
      );
      dropRuleCache();
      return rows[0];
    },

    // ig_account_id update me kabhi nahi badalta
    async updateRule(id, rule) {
      const sets = RULE_COLS.map((c, i) => `${c} = ${ph(c, i + 1)}`).join(", ");
      const rows = await q(
        `UPDATE rules SET ${sets}, updated_at = now() WHERE id = $${RULE_COLS.length + 1} RETURNING *`,
        [...RULE_COLS.map((c) => val(c, rule[c])), id]
      );
      dropRuleCache();
      return rows[0] || null;
    },

    async deleteRule(id) {
      const gone = (await q("DELETE FROM rules WHERE id = $1 RETURNING id", [id])).length > 0;
      dropRuleCache();
      return gone;
    },

    incrementTrigger: (id) => q("UPDATE rules SET trigger_count = trigger_count + 1 WHERE id = $1", [id]),

    // ---------- events + daily rollup ----------
    addEvent: (e) => q(
      "INSERT INTO events (type, ok, ig_account_id, rule_id, media_id, username, igsid, detail) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [e.type, e.ok !== false, e.ig_account_id || null, e.rule_id || null, e.media_id || null, e.username || null, e.igsid || null,
        e.detail == null ? null : String(e.detail)]
    ),

    bumpDaily: ({ accountId, day, ruleId, mediaId, type, n = 1 }) => q(
      `INSERT INTO daily_stats (ig_account_id, day, rule_id, media_id, type, count) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (ig_account_id, day, rule_id, media_id, type) DO UPDATE SET count = daily_stats.count + EXCLUDED.count`,
      [accountId, day || today(), ruleId || "", mediaId || "", type, n]
    ),

    // event + (tracked ho aur account ho to) aaj ka rollup
    async recordEvent(e) {
      await store.addEvent(e);
      if (e.ig_account_id && TRACKED_SET.has(e.type))
        await store.bumpDaily({ accountId: e.ig_account_id, ruleId: e.rule_id, mediaId: e.media_id, type: e.type });
    },

    // daily_stats pehli baar bana: maujooda events (90 din) se bhar do
    async rollupFromEvents() {
      const agg = new Map();
      for (const e of await q("SELECT ig_account_id, created_at, rule_id, media_id, type FROM events WHERE ig_account_id IS NOT NULL")) {
        if (!TRACKED_SET.has(e.type)) continue;
        const k = JSON.stringify([e.ig_account_id, dayKey(e.created_at), e.rule_id || "", e.media_id || "", e.type]);
        agg.set(k, (agg.get(k) || 0) + 1);
      }
      for (const [k, n] of agg) {
        const [accountId, day, ruleId, mediaId, type] = JSON.parse(k);
        await store.bumpDaily({ accountId, day, ruleId, mediaId, type, n });
      }
      return agg.size;
    },

    // type: koi event type, ya "errors" (sirf fail wale); ruleId: ek automation; system events sirf includeSystem par
    listEvents({ type, limit = 100, accountId, ruleId, includeSystem = true } = {}) {
      const n = Math.max(1, Math.min(500, parseInt(limit, 10) || 100)); // integer, injection-safe
      const params = [];
      const conds = [scope(accountId, params, { orNull: includeSystem })];
      if (type === "errors") conds.push("ok = false");
      else if (type) { params.push(String(type)); conds.push(`type = $${params.length}`); }
      if (ruleId) { params.push(String(ruleId)); conds.push(`rule_id = $${params.length}`); }
      return q(`SELECT * FROM events${where(conds)} ORDER BY id DESC LIMIT ${n}`, params);
    },

    dailyStats({ accountId, fromDay, ruleId } = {}) {
      const params = [String(accountId), String(fromDay)];
      let sql = "SELECT day, rule_id, media_id, type, SUM(count)::int AS count FROM daily_stats WHERE ig_account_id = $1 AND day >= $2";
      if (ruleId) { params.push(String(ruleId)); sql += " AND rule_id = $3"; }
      return q(sql + " GROUP BY day, rule_id, media_id, type", params);
    },

    // ---------- contacts ----------
    async contactEvent(type, { accountId, igsid, username = "", ruleId = null }) {
      if (!accountId || !igsid) return null;
      const sets = [
        "last_seen = now()",
        "username = CASE WHEN EXCLUDED.username <> '' THEN EXCLUDED.username ELSE contacts.username END",
        "first_rule_id = COALESCE(contacts.first_rule_id, EXCLUDED.first_rule_id)",
        "last_rule_id = COALESCE(EXCLUDED.last_rule_id, contacts.last_rule_id)",
      ];
      if (type === "comment_received") sets.push("comments = contacts.comments + 1");
      if (type === "delivered") sets.push("delivered = contacts.delivered + 1");
      if (type === "link_clicked") sets.push("clicks = contacts.clicks + 1");
      if (type === "follow_check_failed") sets.push("gate_failed_at = COALESCE(contacts.gate_failed_at, now())");
      // "follow-gate se aaya" = pehle follow check fail, baad me pass
      if (type === "follow_check_passed") sets.push(
        "gate_passed_at = CASE WHEN contacts.gate_failed_at IS NOT NULL AND contacts.followed_via_gate = false THEN now() ELSE contacts.gate_passed_at END",
        "followed_via_gate = CASE WHEN contacts.gate_failed_at IS NOT NULL THEN true ELSE contacts.followed_via_gate END",
      );
      const is = (t) => (type === t ? 1 : 0);
      return (await q(
        `INSERT INTO contacts (id, ig_account_id, igsid, username, first_rule_id, last_rule_id, comments, delivered, clicks, gate_failed_at)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9)
         ON CONFLICT (ig_account_id, igsid) DO UPDATE SET ${sets.join(", ")} RETURNING *`,
        [newId("ct"), String(accountId), String(igsid), username || "", ruleId, is("comment_received"), is("delivered"), is("link_clicked"),
          type === "follow_check_failed" ? new Date() : null]
      ))[0];
    },

    // ---------- opt-out (STOP / START) ----------
    async setOptOut({ accountId, igsid, optedOut = true }) {
      if (!accountId || !igsid) return false;
      const params = [String(accountId), String(igsid)];
      if (optedOut) await q("INSERT INTO opt_outs (ig_account_id, igsid) VALUES ($1, $2) ON CONFLICT (ig_account_id, igsid) DO NOTHING", params);
      else await q("DELETE FROM opt_outs WHERE ig_account_id = $1 AND igsid = $2", params);
      return true;
    },
    async isOptedOut(accountId, igsid) {
      if (!accountId || !igsid) return false;
      return (await q("SELECT 1 AS ok FROM opt_outs WHERE ig_account_id = $1 AND igsid = $2", [String(accountId), String(igsid)])).length > 0;
    },

    // q: username/igsid search; gate: sirf follow-gate se aaye; delivered: jinhe content mila; ruleId: pehli/aakhri automation
    async listContacts({ accountId, q: text, gate, delivered, ruleId, limit = 50, offset = 0 } = {}) {
      const params = [String(accountId)];
      const conds = ["ig_account_id = $1"];
      if (text) { params.push(`%${String(text).replace(/^@/, "")}%`); conds.push(`(username ILIKE $${params.length} OR igsid ILIKE $${params.length})`); }
      if (gate) conds.push("followed_via_gate = true");
      if (delivered) conds.push("delivered > 0");
      if (ruleId) { params.push(String(ruleId)); conds.push(`(first_rule_id = $${params.length} OR last_rule_id = $${params.length})`); }
      const n = Math.max(1, Math.min(10000, parseInt(limit, 10) || 50));
      const off = Math.max(0, parseInt(offset, 10) || 0);
      const [{ total }] = await q(`SELECT COUNT(*)::int AS total FROM contacts${where(conds)}`, params);
      const rows = await q(`SELECT ${CONTACT_COLS} FROM contacts${where(conds)} ORDER BY last_seen DESC, id ASC LIMIT ${n} OFFSET ${off}`, params);
      return { total, contacts: rows };
    },

    // leads = range me naye contacts; gate_hit = range me pehli baar follow check fail; gate_gained = unme se baad me pass
    async contactStats({ accountId, from, ruleId } = {}) {
      const params = [String(accountId), from];
      let extra = "";
      if (ruleId) { params.push(String(ruleId)); extra = " AND first_rule_id = $3"; }
      const [l] = await q(`SELECT COUNT(*)::int AS n FROM contacts WHERE ig_account_id = $1 AND first_seen >= $2${extra}`, params);
      const [g] = await q(
        `SELECT COUNT(*)::int AS hit, SUM(CASE WHEN followed_via_gate THEN 1 ELSE 0 END)::int AS gained
         FROM contacts WHERE ig_account_id = $1 AND gate_failed_at >= $2${extra}`, params);
      return { leads: l.n, gate_hit: g.hit, gate_gained: g.gained || 0 };
    },

    // ---------- tracked links ----------
    createLink: ({ code, accountId, ruleId, igsid, url }) => q(
      "INSERT INTO links (code, ig_account_id, rule_id, igsid, url) VALUES ($1, $2, $3, $4, $5)",
      [code, accountId, ruleId || null, igsid || null, url]
    ),
    async getLink(code) {
      return (await q("SELECT * FROM links WHERE code = $1", [String(code || "")]))[0] || null;
    },
    // same link (= same contact) pe dedupeMs ke andar dobara click nahi gina jata
    async registerClick(code, dedupeMs = 10000) {
      const rows = await q(
        "UPDATE links SET clicks = clicks + 1, last_click_at = now() WHERE code = $1 AND (last_click_at IS NULL OR last_click_at < $2) RETURNING *",
        [String(code), new Date(Date.now() - dedupeMs)]
      );
      return rows[0] || null;
    },

    // ---------- follower snapshots ----------
    saveSnapshot: ({ accountId, day, followers, media }) => q(
      `INSERT INTO follower_snapshots (ig_account_id, day, followers_count, media_count) VALUES ($1, $2, $3, $4)
       ON CONFLICT (ig_account_id, day) DO UPDATE SET followers_count = EXCLUDED.followers_count, media_count = EXCLUDED.media_count`,
      [accountId, day || today(), followers == null ? null : Number(followers), media == null ? null : Number(media)]
    ),
    async hasSnapshot(accountId, day) {
      return (await q("SELECT 1 AS ok FROM follower_snapshots WHERE ig_account_id = $1 AND day = $2", [accountId, day || today()])).length > 0;
    },
    listSnapshots: (accountId, fromDay) => q(
      "SELECT day, followers_count, media_count FROM follower_snapshots WHERE ig_account_id = $1 AND day >= $2 AND followers_count IS NOT NULL ORDER BY day ASC",
      [accountId, fromDay]
    ),

    async stats({ accountId } = {}) {
      const run = async (sql, extra = []) => {
        const params = [];
        const [row] = await q(sql + where([...extra, scope(accountId, params)]), params);
        return row;
      };
      const r = await run("SELECT COUNT(*)::int AS total, COALESCE(SUM(trigger_count), 0)::int AS triggers FROM rules");
      const a = await run("SELECT COUNT(*)::int AS n FROM rules", ["enabled = true", "draft = false"]);
      const d = await run("SELECT COALESCE(SUM(count), 0)::int AS n FROM daily_stats", ["type = 'dm_sent'"]);
      const v = await run("SELECT COALESCE(SUM(count), 0)::int AS n FROM daily_stats", ["type = 'delivered'"]);
      return { automations: r.total, triggers: r.triggers, active: a.n, dms_sent: d.n, delivered: v.n };
    },

    pruneEvents: (days) => q("DELETE FROM events WHERE created_at < $1", [new Date(Date.now() - days * 24 * 3600 * 1000)]),
  };
  return store;
}

function openStore({ databaseUrl, today } = {}) {
  if (databaseUrl) {
    const { Pool } = require("pg");
    const pool = new Pool({ connectionString: databaseUrl, max: 3, connectionTimeoutMillis: 15000, idleTimeoutMillis: 30000 });
    pool.on("error", () => {}); // Neon idle connection band kare to process crash na ho; agla query naya connection lega
    return createStore(pool, "postgres", { today });
  }
  const { newDb } = require("pg-mem");
  const { Pool } = newDb().adapters.createPg();
  return createStore(new Pool(), "memory", { today });
}

module.exports = { openStore, createStore, RULE_COLS };
