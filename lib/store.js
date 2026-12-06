// Postgres store (Neon). DATABASE_URL na ho to pg-mem (memory Postgres) par wahi SQL chalta hai.
const fs = require("fs");
const { fromLegacy } = require("./rules");

const JSON_COLS = new Set(["post_meta", "keywords", "public_replies", "delivery_steps"]);
const RULE_COLS = [
  "name", "enabled", "draft", "post_id", "post_meta", "keyword_mode", "keywords", "public_replies",
  "opening_message", "opening_button_label", "require_follow", "follow_message", "follow_profile_label",
  "follow_confirm_label", "not_followed_message", "delivery_steps", "utm",
];

// table -> uske create statements (sirf tab chalte hain jab table na ho; pg-mem dobara CREATE ... IF NOT EXISTS nahi jhel pata)
const SCHEMA = {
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

function createStore(pool, kind) {
  const q = async (text, params) => (await pool.query(text, params)).rows;
  const ph = (col, i) => (JSON_COLS.has(col) ? `$${i}::jsonb` : `$${i}`);
  const val = (col, v) => (JSON_COLS.has(col) ? (v == null ? null : JSON.stringify(v)) : v);
  async function tableExists(name) {
    try { await q(`SELECT 1 FROM ${name} LIMIT 1`); return true; }
    catch (e) { if (/does not exist|not found/i.test(e.message)) return false; throw e; }
  }

  const store = {
    kind,

    // tables banao; rules table khaali ho tabhi rules.json se seed (admin ke edits overwrite nahi hote)
    async init(seedFile) {
      for (const [table, statements] of Object.entries(SCHEMA)) {
        if (await tableExists(table)) continue;
        for (const sql of statements) await q(sql);
      }
      const [{ n }] = await q("SELECT COUNT(*)::int AS n FROM rules");
      let seeded = 0;
      if (n === 0 && seedFile && fs.existsSync(seedFile)) {
        const legacy = JSON.parse(fs.readFileSync(seedFile, "utf8")).rules || [];
        for (const r of legacy) {
          const rule = fromLegacy(r);
          if (!rule.id) continue;
          await store.createRule(rule.id, rule);
          seeded++;
        }
      }
      return { seeded };
    },

    ping: () => q("SELECT 1 AS ok"),

    listRules: () => q("SELECT * FROM rules ORDER BY created_at ASC, id ASC"),

    async getRule(id) {
      return (await q("SELECT * FROM rules WHERE id = $1", [String(id || "")]))[0] || null;
    },

    async createRule(id, rule) {
      const cols = ["id", ...RULE_COLS];
      const rows = await q(
        `INSERT INTO rules (${cols.join(", ")}) VALUES (${cols.map((c, i) => ph(c, i + 1)).join(", ")}) RETURNING *`,
        cols.map((c) => (c === "id" ? id : val(c, rule[c])))
      );
      return rows[0];
    },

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

    addEvent: (e) => q(
      "INSERT INTO events (type, ok, rule_id, username, igsid, detail) VALUES ($1, $2, $3, $4, $5, $6)",
      [e.type, e.ok !== false, e.rule_id || null, e.username || null, e.igsid || null, e.detail == null ? null : String(e.detail)]
    ),

    // type: koi event type, ya "errors" (sirf fail wale)
    listEvents({ type, limit = 100 } = {}) {
      const n = Math.max(1, Math.min(500, parseInt(limit, 10) || 100)); // integer, injection-safe
      if (type === "errors") return q(`SELECT * FROM events WHERE ok = false ORDER BY id DESC LIMIT ${n}`);
      if (type) return q(`SELECT * FROM events WHERE type = $1 ORDER BY id DESC LIMIT ${n}`, [String(type)]);
      return q(`SELECT * FROM events ORDER BY id DESC LIMIT ${n}`);
    },

    async stats() {
      const [r] = await q("SELECT COUNT(*)::int AS total, COALESCE(SUM(trigger_count), 0)::int AS triggers FROM rules");
      const [a] = await q("SELECT COUNT(*)::int AS n FROM rules WHERE enabled = true AND draft = false");
      const [d] = await q("SELECT COUNT(*)::int AS n FROM events WHERE type = 'dm_sent'");
      const [v] = await q("SELECT COUNT(*)::int AS n FROM events WHERE type = 'delivered'");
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
