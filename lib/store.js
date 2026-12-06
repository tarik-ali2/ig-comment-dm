// Postgres store (Neon). DATABASE_URL na ho to pg-mem (memory Postgres) par wahi SQL chalta hai.
// Multi-account base: users -> ig_accounts (token encrypted) -> rules/events (ig_account_id)
const fs = require("fs");
const crypto = require("crypto");
const { fromLegacy } = require("./rules");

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
    email TEXT,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'owner',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`],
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
  )`],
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
};
// purane (single-account) DB me ye column baad me judta hai
const ACCOUNT_SCOPED = ["rules", "events"];

function createStore(pool, kind) {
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

  const store = {
    kind,

    // tables banao + purane DB me ig_account_id column jodo (data safe rehta hai)
    async migrate() {
      for (const [table, statements] of Object.entries(SCHEMA)) {
        if (await tableExists(table)) continue;
        for (const sql of statements) await q(sql);
      }
      for (const table of ACCOUNT_SCOPED) {
        if (await columnExists(table, "ig_account_id")) continue;
        await q(`ALTER TABLE ${table} ADD COLUMN ig_account_id TEXT`);
        await q(`CREATE INDEX IF NOT EXISTS ${table}_account_idx ON ${table} (ig_account_id)`);
      }
    },

    // owner user + .env wala account pakka karo, bina-account purana data usko do,
    // rules table khaali ho tabhi rules.json se seed (admin ke edits overwrite nahi hote)
    async bootstrap({ owner, account, seedFile } = {}) {
      const user = await store.ensureUser(owner || { id: "u_owner", name: "Owner" });
      const acct = await store.upsertAccount({ ...account, user_id: user.id });
      for (const table of ACCOUNT_SCOPED) await q(`UPDATE ${table} SET ig_account_id = $1 WHERE ig_account_id IS NULL`, [acct.id]);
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
      return { user, account: acct, seeded };
    },

    ping: () => q("SELECT 1 AS ok"),

    // ---------- users / accounts ----------
    async ensureUser({ id, email = null, name = "", role = "owner" }) {
      const found = (await q("SELECT * FROM users WHERE id = $1", [id]))[0];
      if (found) return found;
      return (await q("INSERT INTO users (id, email, name, role) VALUES ($1, $2, $3, $4) RETURNING *", [id, email, name, role]))[0];
    },

    async getAccountByIgUserId(igUserId) {
      return (await q("SELECT * FROM ig_accounts WHERE ig_user_id = $1", [String(igUserId || "")]))[0] || null;
    },

    listAccounts: () => q("SELECT * FROM ig_accounts ORDER BY created_at ASC, id ASC"),

    // ig_user_id same ho to update (id wahi rehta hai), warna naya account
    async upsertAccount({ user_id, ig_user_id, username = "", token_enc, token_origin = "", token_kind = "IGAA" }) {
      if (!ig_user_id || !token_enc) throw new Error("account ke liye ig_user_id aur token_enc chahiye");
      const prev = await store.getAccountByIgUserId(ig_user_id);
      if (prev) {
        return (await q(
          `UPDATE ig_accounts SET user_id = $1, username = $2, token_enc = $3, token_origin = $4, token_kind = $5, updated_at = now()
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

    // ---------- rules ----------
    listRules({ accountId } = {}) {
      const params = [];
      return q(`SELECT * FROM rules${where([scope(accountId, params)])} ORDER BY created_at ASC, id ASC`, params);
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
      return rows[0];
    },

    // ig_account_id update me kabhi nahi badalta
    async updateRule(id, rule) {
      const sets = RULE_COLS.map((c, i) => `${c} = ${ph(c, i + 1)}`).join(", ");
      const rows = await q(
        `UPDATE rules SET ${sets}, updated_at = now() WHERE id = $${RULE_COLS.length + 1} RETURNING *`,
        [...RULE_COLS.map((c) => val(c, rule[c])), id]
      );
      return rows[0] || null;
    },

    async deleteRule(id) {
      return (await q("DELETE FROM rules WHERE id = $1 RETURNING id", [id])).length > 0;
    },

    incrementTrigger: (id) => q("UPDATE rules SET trigger_count = trigger_count + 1 WHERE id = $1", [id]),

    // ---------- events ----------
    addEvent: (e) => q(
      "INSERT INTO events (type, ok, ig_account_id, rule_id, username, igsid, detail) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [e.type, e.ok !== false, e.ig_account_id || null, e.rule_id || null, e.username || null, e.igsid || null,
        e.detail == null ? null : String(e.detail)]
    ),

    // type: koi event type, ya "errors" (sirf fail wale)
    listEvents({ type, limit = 100, accountId } = {}) {
      const n = Math.max(1, Math.min(500, parseInt(limit, 10) || 100)); // integer, injection-safe
      const params = [];
      const conds = [scope(accountId, params, { orNull: true })];
      if (type === "errors") conds.push("ok = false");
      else if (type) { params.push(String(type)); conds.push(`type = $${params.length}`); }
      return q(`SELECT * FROM events${where(conds)} ORDER BY id DESC LIMIT ${n}`, params);
    },

    async stats({ accountId } = {}) {
      const run = async (sql, extra = []) => {
        const params = [];
        const [row] = await q(sql + where([...extra, scope(accountId, params)]), params);
        return row;
      };
      const r = await run("SELECT COUNT(*)::int AS total, COALESCE(SUM(trigger_count), 0)::int AS triggers FROM rules");
      const a = await run("SELECT COUNT(*)::int AS n FROM rules", ["enabled = true", "draft = false"]);
      const d = await run("SELECT COUNT(*)::int AS n FROM events", ["type = 'dm_sent'"]);
      const v = await run("SELECT COUNT(*)::int AS n FROM events", ["type = 'delivered'"]);
      return { automations: r.total, triggers: r.triggers, active: a.n, dms_sent: d.n, delivered: v.n };
    },

    pruneEvents: (days) => q("DELETE FROM events WHERE created_at < $1", [new Date(Date.now() - days * 24 * 3600 * 1000)]),
  };
  return store;
}

function openStore({ databaseUrl } = {}) {
  if (databaseUrl) {
    const { Pool } = require("pg");
    const pool = new Pool({ connectionString: databaseUrl, max: 3, connectionTimeoutMillis: 15000, idleTimeoutMillis: 30000 });
    pool.on("error", () => {}); // Neon idle connection band kare to process crash na ho; agla query naya connection lega
    return createStore(pool, "postgres");
  }
  const { newDb } = require("pg-mem");
  const { Pool } = newDb().adapters.createPg();
  return createStore(new Pool(), "memory");
}

module.exports = { openStore, createStore, RULE_COLS };
