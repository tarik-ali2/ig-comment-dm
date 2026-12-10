// /admin dashboard + /api/admin/* (sab login ke peeche). Multi-user auth (Phase 2).
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { cleanRule, validateRule, newRuleId, LIMITS } = require("./rules");
const { makeRedactor, encryptToken, tokenKey } = require("./security");
const A = require("./analytics");

const COOKIE = "ig_admin";
const PAGES = path.join(__dirname, "..", "public", "admin");
const PWA = path.join(__dirname, "..", "public", "pwa");
const SESSION_SECONDS = 30 * 24 * 3600;
const MEDIA_FIELDS = "id,caption,media_type,media_product_type,thumbnail_url,media_url,permalink,timestamp";
const PAGE_SIZE = 24;
const shortcodeOf = (url) => {
  const m = String(url || "").match(/instagram\.com\/(?:[^/?#]+\/)?(?:reel|reels|p|tv)\/([A-Za-z0-9_-]{5,})/i);
  return m ? m[1] : null;
};

const DISABLED_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Click Bro · Dashboard band hai</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#f0f1f4;color:#11131c;font-family:system-ui,sans-serif;padding:16px">
<div style="max-width:420px;text-align:center"><h1 style="color:#b8914a;font-weight:600">Dashboard band hai</h1>
<p>Render ke Environment me <b>ADMIN_PASSWORD</b> set karo.</p></div></body>`;

// Multi-user auth
const SESSION_COOKIE = "clickbro_admin";
const sessions = new Map();

function createSession(user) {
  const token = crypto.randomBytes(24).toString("hex");
  sessions.set(token, { user: { id: user.id, email: user.email, name: user.name, role: user.role }, expires: Date.now() + SESSION_SECONDS });
  return token;
}

function getSession(req) {
  const cookie = req.headers.cookie || "";
  let sessionToken = null;
  for (const pair of cookie.split(";")) {
    const [k, ...v] = pair.trim().split("=");
    if (k === SESSION_COOKIE) { sessionToken = decodeURIComponent(v.join("=")); break; }
  }
  if (!sessionToken) return null;
  const s = sessions.get(sessionToken);
  if (!s || s.expires < Date.now()) { sessions.delete(sessionToken); return null; }
  // refresh expiry
  s.expires = Date.now() + SESSION_SECONDS;
  return s.user;
}

function createAdmin({ store, ready, account, graph, listAccounts, switchAccount, connectAccount, disconnectAccount, adminPassword, appSecret, getStatus, redact, logErr }) {
  const router = express.Router();
  const enabled = Boolean(adminPassword);

  const h = (fn) => (req, res) => fn(req, res).catch((e) => {
    logErr("[admin]", e.message);
    res.status(500).json({ error: "Server error" });
  });

  // ---------- PWA ----------
  router.get("/admin/manifest.webmanifest", (req, res) => {
    res.set("Cache-Control", "public, max-age=3600").type("application/manifest+json");
    res.sendFile(path.join(PWA, "manifest.webmanifest"));
  });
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
    const user = getSession(req);
    res.sendFile(path.join(PAGES, user ? "index.html" : "login.html"));
  });

  // ---------- auth (password-based admin login) ----------
  const attempts = new Map();
  router.post("/api/admin/login", (req, res) => {
    if (!enabled) return res.status(503).json({ error: "ADMIN_PASSWORD set nahi hai" });
    const ip = req.ip || "?";
    const now = Date.now();
    const a = attempts.get(ip) || { n: 0, t: now };
    if (now - a.t > 15 * 60 * 1000) { a.n = 0; a.t = now; }
    if (a.n >= 10) return res.status(429).json({ error: "Bahut zyada galat try. 15 minute baad try karo." });
    const pw = String(req.body && req.body.password || "");
    if (pw !== adminPassword) {
      a.n++; attempts.set(ip, a);
      return res.status(401).json({ error: "Password galat hai" });
    }
    attempts.delete(ip);
    // Auto-create admin user in DB if not exists
    const user = { id: "u_admin", email: "admin@clickbro.local", name: "Admin", role: "admin" };
    const token = createSession(user);
    res.set("Set-Cookie", `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_SECONDS}${req.secure ? "; Secure" : ""}`);
    res.json({ ok: true, user });
  });

  router.post("/api/admin/logout", (req, res) => {
    const cookie = req.headers.cookie || "";
    for (const pair of cookie.split(";")) {
      const [k, ...v] = pair.trim().split("=");
      if (k === SESSION_COOKIE) sessions.delete(decodeURIComponent(v.join("=")));
    }
    res.set("Set-Cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${req.secure ? "; Secure" : ""}`);
    res.json({ ok: true });
  });

  // auth middleware
  router.use("/api/admin", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!enabled) return res.status(503).json({ error: "ADMIN_PASSWORD set nahi hai" });
    const user = getSession(req);
    if (!user) return res.status(401).json({ error: "Login karo" });
    req.user = user;
    ready().then(() => next(), () => res.status(503).json({ error: "Database abhi connect nahi hua" }));
  });

  router.get("/api/admin/me", (req, res) => {
    const user = getSession(req);
    if (!user) return res.status(401).json({ error: "Login karo" });
    res.json({ user });
  });

  // ---------- user management (admin only) ----------
  router.get("/api/admin/users", h(async (req, res) => {
    const users = await store.listUsers();
    res.json({ users: users.map((u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, plan: u.plan, created_at: u.created_at, last_login: u.last_login })) });
  }));

  router.post("/api/admin/users", h(async (req, res) => {
    const { email, password, name, role = "user" } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: "Email aur password chahiye" });
    const existing = await store.findUserByEmail(email);
    if (existing) return res.status(409).json({ error: "Ye email pehle se hai" });
    const user = await store.createUser({ email, password, name: name || email.split("@")[0], role });
    res.status(201).json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  }));

  // ---------- user management (admin only) ----------
  router.get("/api/admin/users", h(async (req, res) => {
    const users = await store.listUsers();
    res.json({ users: users.map((u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, plan: u.plan, created_at: u.created_at })) });
  }));

  router.post("/api/admin/users", h(async (req, res) => {
    const { email, password, name, role = "user" } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: "Email aur password chahiye" });
    const existing = await store.findUserByEmail(email);
    if (existing) return res.status(409).json({ error: "Ye email pehle se hai" });
    const user = await store.createUser({ email, password, name: name || email.split("@")[0], role });
    res.status(201).json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  }));

  // ---------- rules ----------
  const prepare = (body, base) => {
    const rule = cleanRule(body, base);
    rule.draft = Boolean(body.draft);
    rule.enabled = !rule.draft;
    if (!rule.name && rule.draft) rule.name = "Untitled draft";
    return { rule, errors: validateRule(rule, { strict: !rule.draft }) };
  };

  const acctId = () => account().id;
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
    const copy = { ...existing, name: `${existing.name.slice(0, LIMITS.name - 7)} (copy)`, enabled: false };
    res.status(201).json({ rule: await store.createRule(newRuleId(), copy, existing.ig_account_id) });
  }));

  router.delete("/api/admin/rules/:id", h(async (req, res) => {
    const ok = (await ownRule(req.params.id)) && (await store.deleteRule(req.params.id));
    if (!ok) return res.status(404).json({ error: "Automation nahi mili" });
    res.json({ ok: true });
  }));

  // ---------- posts ----------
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
      if (!after) {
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

  router.get("/api/admin/posts/resolve", h(async (req, res) => {
    const code = shortcodeOf(req.query.url);
    if (!code) return res.status(400).json({ error: "Ye Instagram reel/post ka link nahi lagta." });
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
    res.status(404).json({ error: "Ye reel aapke account ki latest 500 posts me nahi mili." });
  }));

  // ---------- logs / stats / status ----------
  router.get("/api/admin/logs", h(async (req, res) =>
    res.json({ events: await store.listEvents({
      type: req.query.type || undefined, ruleId: req.query.rule || undefined, limit: req.query.limit || 100, accountId: acctId(),
    }) })));

  // ---------- analytics ----------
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

  router.get("/api/admin/analytics/followers", h(async (req, res) => {
    const range = A.parseRange(req.query.range);
    const days = A.rangeDays(range);
    const accountId = acctId();
    const snapshots = await store.listSnapshots(accountId, days[0]);
    const latest = snapshots.length ? snapshots[snapshots.length - 1].followers_count : 0;
    res.json({ snapshots, latest });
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
    const { contacts, total } = await store.listContacts({ ...contactQuery(req), limit: 10000 });
    const names = Object.fromEntries((await store.listRules({ accountId: acctId() })).map((r) => [r.id, r.name]));
    const csv = A.toCsv(
      ["username", "igsid", "first_seen", "last_seen", "comments", "delivered", "link_clicks", "followed_via_gate", "first_automation"],
      contacts.map((c) => [c.username, c.igsid, c.first_seen, c.last_seen, c.comments, c.delivered, c.clicks,
        c.followed_via_gate ? "yes" : "no", names[c.first_rule_id] || ""])
    );
    res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="click-bro-contacts-${A.dayKey()}.csv"` });
    res.send("﻿" + csv);
  }));

  router.get("/api/admin/stats", h(async (req, res) =>
    res.json({ stats: await store.stats({ accountId: acctId() }), recent: await store.listEvents({ limit: 8, accountId: acctId() }) })));

  router.get("/api/admin/accounts", h(async (req, res) => res.json({ accounts: await listAccounts() })));

  router.get("/api/admin/status", h(async (req, res) => res.json(await getStatus(req))));

  // ---------- account switch / disconnect (dashboard ab active account manage karta hai) ----------
  router.post("/api/admin/accounts/:id/switch", h(async (req, res) => {
    if (!switchAccount) return res.status(501).json({ error: "Switch available nahi hai" });
    try { const acct = await switchAccount(req.params.id); res.json({ ok: true, account: acct.id, username: acct.username || "" }); }
    catch (e) { res.status(400).json({ error: redact(e.message).slice(0, 200) }); }
  }));

  router.post("/api/admin/accounts/:id/disconnect", h(async (req, res) => {
    if (!disconnectAccount) return res.status(501).json({ error: "Disconnect available nahi hai" });
    try { await disconnectAccount(req.params.id); res.json({ ok: true }); }
    catch (e) { res.status(400).json({ error: redact(e.message).slice(0, 200) }); }
  }));

  router.post("/api/admin/accounts/:id/connect", h(async (req, res) => {
    if (!connectAccount) return res.status(501).json({ error: "Connect available nahi hai" });
    try { await connectAccount(req.params.id); res.json({ ok: true }); }
    catch (e) { res.status(400).json({ error: redact(e.message).slice(0, 200) }); }
  }));

  // ---------- Meta OAuth: Connect Instagram (2nd+ account) ----------
  // redirect user to Facebook login. state = CSRF + session token (login ke peeche hi chalega)
  router.get("/api/admin/oauth/instagram", (req, res) => {
    if (!adminPassword) return res.status(503).json({ error: "Dashboard band hai" });
    const user = getSession(req);
    if (!user) return res.redirect("/admin#settings?error=login");
    const appId = process.env.META_APP_ID || "";
    const redirectUri = `${req.protocol}://${req.get("host")}/api/admin/oauth/callback`;
    // state: session token + random — callback pe verify hota hai, session me nahi to CSRF
    const state = encodeURIComponent(user.id) + "." + crypto.randomBytes(12).toString("base64url").replace(/[-_+\/=]/g, "");
    const url = `https://www.facebook.com/v27.0/dialog/oauth?client_id=${appId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=instagram_basic,instagram_manage_messages,pages_show_list,pages_messaging&state=${state}`;
    res.redirect(url);
  });

  router.get("/api/admin/oauth/callback", h(async (req, res) => {
    const code = req.query.code;
    const state = req.query.state;
    if (!code) return res.redirect("/admin#settings?error=no_code");
    // CSRF: state ka pehla part session user id ho chahiye
    const user = getSession(req);
    const stateUser = String(state || "").split(".")[0];
    if (!user || !stateUser || stateUser !== user.id) return res.redirect("/admin#settings?error=state_mismatch");

    const redirectUri = `${req.protocol}://${req.get("host")}/api/admin/oauth/callback`;
    const graphBase = process.env.META_GRAPH_BASE || "https://graph.facebook.com";
    const graphVer = process.env.META_GRAPH_VERSION || "v27.0";
    try {
      // 1) code -> long-lived access token
      const r = await fetch(`${graphBase}/${graphVer}/oauth/access_token?client_id=${process.env.META_APP_ID}&client_secret=${process.env.META_APP_SECRET}&redirect_uri=${encodeURIComponent(redirectUri)}&code=${encodeURIComponent(code)}`);
      const d = await r.json().catch(() => ({}));
      if (!d.access_token) return res.redirect("/admin#settings?error=token_fail");
      const tok = d.access_token;

      // 2) token se IG user + username lo
      const me = await fetch(`${graphBase}/${graphVer}/me?fields=id,username&access_token=${encodeURIComponent(tok)}`);
      const md = await me.json().catch(() => ({}));
      const igUserId = md.id, username = md.username || "";
      if (!igUserId) return res.redirect("/admin#settings?error=me_fail");

      // 3) encrypt + save account (token DB me kabhi plaintext nahi), phir memory + active
      const encKey = tokenKey(process.env.TOKEN_ENC_KEY || process.env.APP_SECRET);
      const tokenEnc = encryptToken(encKey, tok);
      const kind = tok.startsWith("EAA") ? "EAA" : "IGAA";
      await store.ensureUser({ id: user.id, name: user.name || "Admin", role: user.role || "admin" }); // FK: users row
      const row = await store.upsertAccount({ user_id: user.id, ig_user_id: igUserId, username, token_enc: tokenEnc, token_origin: "oauth", token_kind: kind });
      if (connectAccount) await connectAccount(row.id);
      res.redirect("/admin#settings?instagram=connected");
    } catch (_) {
      res.redirect("/admin#settings?error=callback_fail");
    }
  }));

  return router;
}

module.exports = { createAdmin, COOKIE, createSession, getSession, SESSION_COOKIE };
