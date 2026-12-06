// /admin dashboard + /api/admin/* (sab login ke peeche). Webhook routes yahan nahi hain, wo public rehte hain.
// PWA files (manifest, service worker, icons) public hain: unme koi data/secret nahi.
const express = require("express");
const path = require("path");
const { cleanRule, validateRule, newRuleId, LIMITS } = require("./rules");
const { passwordMatches, sessionKey, makeSession, verifySession, parseCookies } = require("./security");
const A = require("./analytics");

const COOKIE = "ig_admin";
const PAGES = path.join(__dirname, "..", "public", "admin");
const PWA = path.join(__dirname, "..", "public", "pwa");
const SESSION_SECONDS = 7 * 24 * 3600;
const MEDIA_FIELDS = "id,caption,media_type,media_product_type,thumbnail_url,media_url,permalink,timestamp";
const PAGE_SIZE = 24;
// instagram.com/reel/<code>/, /p/<code>/, /tv/<code>/ -> shortcode
const shortcodeOf = (url) => {
  const m = String(url || "").match(/instagram\.com\/(?:[^/?#]+\/)?(?:reel|reels|p|tv)\/([A-Za-z0-9_-]{5,})/i);
  return m ? m[1] : null;
};

const DISABLED_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Click Bro · Dashboard band hai</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#07080c;color:#e8e2d4;font-family:system-ui,sans-serif;padding:16px">
<div style="max-width:420px;text-align:center"><h1 style="color:#dcc07f;font-weight:600">Dashboard band hai</h1>
<p>Render ke Environment me <b>ADMIN_PASSWORD</b> set karo, phir service restart karo.</p></div></body>`;

// account(): dashboard jis IG account ko manage kar raha hai (abhi primary), graph(): usi account ke token se Graph call
function createAdmin({ store, ready, account, graph, listAccounts, adminPassword, appSecret, getStatus, redact, logErr }) {
  const router = express.Router();
  const enabled = Boolean(adminPassword);
  const key = enabled ? sessionKey(adminPassword, appSecret) : null;
  const isAuthed = (req) => enabled && verifySession(key, parseCookies(req.headers.cookie)[COOKIE]);
  const cookie = (req, value, maxAge) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? "; Secure" : ""}`;
  const h = (fn) => (req, res) => fn(req, res).catch((e) => {
    logErr("[admin]", e.message);
    res.status(500).json({ error: redact(e.message).slice(0, 300) });
  });

  // ---------- PWA (install on Android / iPhone) ----------
  router.get("/admin/manifest.webmanifest", (req, res) => {
    res.set("Cache-Control", "public, max-age=3600").type("application/manifest+json");
    res.sendFile(path.join(PWA, "manifest.webmanifest"));
  });
  // scope "/admin" (bina slash) chahiye, isliye Service-Worker-Allowed header
  router.get("/admin/sw.js", (req, res) => {
    res.set({ "Cache-Control": "no-cache", "Service-Worker-Allowed": "/admin" }).type("application/javascript");
    res.sendFile(path.join(PWA, "sw.js"));
  });
  router.get("/admin/offline.html", (req, res) => res.sendFile(path.join(PWA, "offline.html")));
  router.use("/admin/icons", express.static(path.join(PWA, "icons"), { index: false, maxAge: "30d" }));

  // ---------- pages ----------
  router.get(["/admin", "/admin/"], (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!enabled) return res.status(503).type("html").send(DISABLED_PAGE);
    res.sendFile(path.join(PAGES, isAuthed(req) ? "index.html" : "login.html"));
  });

  // ---------- auth ----------
  const attempts = new Map(); // ip -> {n, t}: 15 min me 10 galat try ke baad block
  router.post("/api/admin/login", (req, res) => {
    if (!enabled) return res.status(503).json({ error: "ADMIN_PASSWORD set nahi hai" });
    const ip = req.ip || "?";
    const now = Date.now();
    const a = attempts.get(ip) || { n: 0, t: now };
    if (now - a.t > 15 * 60 * 1000) { a.n = 0; a.t = now; }
    if (a.n >= 10) return res.status(429).json({ error: "Bahut zyada galat try. 15 minute baad try karo." });
    if (!passwordMatches(req.body && req.body.password, adminPassword)) {
      a.n++; attempts.set(ip, a);
      return res.status(401).json({ error: "Password galat hai" });
    }
    attempts.delete(ip);
    res.set("Set-Cookie", cookie(req, makeSession(key), SESSION_SECONDS));
    res.json({ ok: true });
  });

  router.post("/api/admin/logout", (req, res) => {
    res.set("Set-Cookie", cookie(req, "", 0));
    res.json({ ok: true });
  });

  router.use("/api/admin", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!enabled) return res.status(503).json({ error: "ADMIN_PASSWORD set nahi hai" });
    if (!isAuthed(req)) return res.status(401).json({ error: "Login karo" });
    ready().then(() => next(), () => res.status(503).json({ error: "Database abhi connect nahi hua, thodi der me try karo" }));
  });

  router.get("/api/admin/me", (req, res) => res.json({ ok: true }));

  // ---------- rules ----------
  // Publish = live (draft false, enabled true). Draft = save but band.
  const prepare = (body, base) => {
    const rule = cleanRule(body, base);
    rule.draft = Boolean(body.draft);
    rule.enabled = !rule.draft;
    if (!rule.name && rule.draft) rule.name = "Untitled draft";
    return { rule, errors: validateRule(rule, { strict: !rule.draft }) };
  };

  const acctId = () => account().id;
  // sirf isi account ki automation; dusre account ki = "nahi mili"
  const ownRule = async (id) => {
    const r = await store.getRule(id);
    return r && r.ig_account_id === acctId() ? r : null;
  };

  router.get("/api/admin/rules", h(async (req, res) => res.json({ rules: await store.listRules({ accountId: acctId() }) })));

  router.get("/api/admin/rules/:id", h(async (req, res) => {
    const rule = await ownRule(req.params.id);
    if (!rule) return res.status(404).json({ error: "Automation nahi mili" });
    res.json({ rule });
  }));

  router.post("/api/admin/rules", h(async (req, res) => {
    const { rule, errors } = prepare(req.body || {});
    if (errors.length) return res.status(400).json({ error: errors[0], errors });
    res.status(201).json({ rule: await store.createRule(newRuleId(), rule, acctId()) });
  }));

  router.put("/api/admin/rules/:id", h(async (req, res) => {
    const existing = await ownRule(req.params.id);
    if (!existing) return res.status(404).json({ error: "Automation nahi mili" });
    const { rule, errors } = prepare(req.body || {}, existing);
    if (errors.length) return res.status(400).json({ error: errors[0], errors });
    res.json({ rule: await store.updateRule(existing.id, rule) });
  }));

  router.post("/api/admin/rules/:id/toggle", h(async (req, res) => {
    const existing = await ownRule(req.params.id);
    if (!existing) return res.status(404).json({ error: "Automation nahi mili" });
    const turnOn = !(existing.enabled && !existing.draft);
    const rule = { ...existing, enabled: turnOn, draft: false };
    if (turnOn) {
      const errors = validateRule(rule, { strict: true });
      if (errors.length) return res.status(400).json({ error: `On nahi ho sakti: ${errors[0]}`, errors });
    }
    res.json({ rule: await store.updateRule(existing.id, rule) });
  }));

  router.post("/api/admin/rules/:id/duplicate", h(async (req, res) => {
    const existing = await ownRule(req.params.id);
    if (!existing) return res.status(404).json({ error: "Automation nahi mili" });
    // copy hamesha OFF banti hai, taaki ek hi comment pe do automation na chal jayein
    const copy = { ...existing, name: `${existing.name.slice(0, LIMITS.name - 7)} (copy)`, enabled: false };
    res.status(201).json({ rule: await store.createRule(newRuleId(), copy, existing.ig_account_id) });
  }));

  router.delete("/api/admin/rules/:id", h(async (req, res) => {
    const ok = (await ownRule(req.params.id)) && (await store.deleteRule(req.params.id));
    if (!ok) return res.status(404).json({ error: "Automation nahi mili" });
    res.json({ ok: true });
  }));

  // ---------- posts (reel picker): paging (Graph "after" cursor) + reel link resolve ----------
  const mediaPage = async (acct, after, limit = PAGE_SIZE) => {
    const d = await graph("GET", `/${acct.ig_user_id}/media?fields=${MEDIA_FIELDS}&limit=${limit}${after ? "&after=" + encodeURIComponent(after) : ""}`);
    const next = d.paging && d.paging.next && d.paging.cursors ? d.paging.cursors.after : null;
    return { posts: d.data || [], next: next || null };
  };
  let postsCache = { t: 0, data: null, acct: null };
  router.get("/api/admin/posts", h(async (req, res) => {
    const acct = account();
    const after = typeof req.query.after === "string" && req.query.after.length < 500 ? req.query.after : "";
    try {
      if (!after) { // pehla page 60 sec cache
        if (postsCache.data && postsCache.acct === acct.id && Date.now() - postsCache.t < 60 * 1000 && req.query.refresh !== "1")
          return res.json(postsCache.data);
        const page = await mediaPage(acct);
        postsCache = { t: Date.now(), data: page, acct: acct.id };
        return res.json(page);
      }
      res.json(await mediaPage(acct, after));
    } catch (e) {
      res.status(502).json({ error: "Instagram se posts nahi aaye: " + redact(e.message).slice(0, 200) });
    }
  }));

  // reel / post link paste -> apne account ki wo post dhoondo (latest ~500 posts me)
  router.get("/api/admin/posts/resolve", h(async (req, res) => {
    const code = shortcodeOf(req.query.url);
    if (!code) return res.status(400).json({ error: "Ye Instagram reel/post ka link nahi lagta. Jaise: https://www.instagram.com/reel/ABC123/" });
    const acct = account();
    let after = null;
    try {
      for (let i = 0; i < 10; i++) {
        const page = await mediaPage(acct, after, 50);
        const hit = page.posts.find((p) => shortcodeOf(p.permalink) === code);
        if (hit) return res.json({ post: hit });
        if (!page.next) break;
        after = page.next;
      }
    } catch (e) {
      return res.status(502).json({ error: "Instagram se posts nahi aaye: " + redact(e.message).slice(0, 200) });
    }
    res.status(404).json({ error: "Ye reel aapke connected account ki latest 500 posts me nahi mili." });
  }));

  // ---------- logs / stats / status ----------
  router.get("/api/admin/logs", h(async (req, res) =>
    res.json({ events: await store.listEvents({
      type: req.query.type || undefined, ruleId: req.query.rule || undefined, limit: req.query.limit || 100, accountId: acctId(),
    }) })));

  // ---------- analytics (sirf asli logged data) ----------
  router.get("/api/admin/analytics", h(async (req, res) => {
    const range = A.parseRange(req.query.range);
    const ruleId = typeof req.query.rule === "string" && req.query.rule ? req.query.rule : null;
    if (ruleId && !(await ownRule(ruleId))) return res.status(404).json({ error: "Automation nahi mili" });
    const days = A.rangeDays(range);
    const accountId = acctId();
    const [rows, contacts, snapshots, rules, recent] = await Promise.all([
      store.dailyStats({ accountId, fromDay: days[0], ruleId }),
      store.contactStats({ accountId, from: A.dayStart(days[0]), ruleId }),
      ruleId ? [] : store.listSnapshots(accountId, days[0]),
      store.listRules({ accountId }),
      store.listEvents({ accountId, ruleId, limit: 10, includeSystem: !ruleId }),
    ]);
    const out = A.buildAnalytics({ days, rows, contacts, snapshots, rules });
    res.json({ range, rule_id: ruleId, ...out, recent });
  }));

  // ---------- contacts ----------
  const contactQuery = (req) => ({
    accountId: acctId(),
    q: typeof req.query.q === "string" ? req.query.q.slice(0, 60) : "",
    gate: req.query.gate === "1",
    delivered: req.query.delivered === "1",
    ruleId: typeof req.query.rule === "string" ? req.query.rule : "",
  });
  router.get("/api/admin/contacts", h(async (req, res) =>
    res.json(await store.listContacts({ ...contactQuery(req), limit: req.query.limit || 50, offset: req.query.offset || 0 }))));

  router.get("/api/admin/contacts.csv", h(async (req, res) => {
    const { contacts } = await store.listContacts({ ...contactQuery(req), limit: 10000 });
    const names = Object.fromEntries((await store.listRules({ accountId: acctId() })).map((r) => [r.id, r.name]));
    const csv = A.toCsv(
      ["username", "igsid", "first_seen", "last_seen", "comments", "delivered", "link_clicks", "followed_via_gate", "first_automation"],
      contacts.map((c) => [c.username, c.igsid, c.first_seen, c.last_seen, c.comments, c.delivered, c.clicks,
        c.followed_via_gate ? "yes" : "no", names[c.first_rule_id] || ""])
    );
    res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="click-bro-contacts-${A.dayKey()}.csv"` });
    res.send("﻿" + csv); // BOM: Excel me Hindi/emoji sahi dikhe
  }));

  router.get("/api/admin/stats", h(async (req, res) =>
    res.json({ stats: await store.stats({ accountId: acctId() }), recent: await store.listEvents({ limit: 8, accountId: acctId() }) })));

  // connected IG accounts (token / token_enc kabhi nahi)
  router.get("/api/admin/accounts", h(async (req, res) => res.json({ accounts: await listAccounts() })));

  router.get("/api/admin/status", h(async (req, res) => res.json(await getStatus(req))));

  return router;
}

module.exports = { createAdmin, COOKIE };
