// Mock Graph API + signed webhook events -> poora flow + admin dashboard API verify karta hai
// Do modes chalata hai: IGAA (Instagram login) aur EAA (Unified login / graph.facebook.com)
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const assert = require("assert");

const SECRET = "testsecret", OTHER_SECRET = "othersecret2", ME = "1111", USER = "9999";
const ADMIN_PW = "adm1n-Pass-xyz";
const BASE = "http://localhost:4011";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// deliver ki expected values rules.json se, taaki content badalne par test na toote
const RULE = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "rules.json"), "utf8")).rules.find((r) => r.id === "ai-prompt");
let serverOutput = "";

async function run(TOKEN) {
  const FB = TOKEN.startsWith("EAA");
  const calls = []; let following = false;

  const mock = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      const body = b ? JSON.parse(b) : null;
      calls.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
      res.setHeader("Content-Type", "application/json");
      if (req.url.includes("/refresh_access_token")) return res.end(JSON.stringify({ access_token: "NEWTOKEN", expires_in: 5184000 }));
      if (req.method === "GET" && req.url.includes(`/${USER}?fields=is_user_follow_business`))
        return res.end(JSON.stringify({ is_user_follow_business: following }));
      if (req.method === "GET" && req.url.includes(`/${ME}/media?`))
        return res.end(JSON.stringify({ data: [
          { id: "m1", caption: "Reel 1", media_type: "VIDEO", thumbnail_url: "https://cdn.example/t1.jpg", permalink: "https://www.instagram.com/reel/1" },
          { id: "m2", caption: "Photo 2", media_type: "IMAGE", media_url: "https://cdn.example/p2.jpg", permalink: "https://www.instagram.com/p/2" },
        ] }));
      if (req.method === "GET" && req.url.includes(`/${ME}?fields=username`)) return res.end(JSON.stringify({ username: "ram_ram_1819" }));
      res.end(JSON.stringify({ ok: true }));
    });
  }).listen(4010);

  // APP_SECRET me 2 secrets (comma-separated): dono me se koi bhi chalna chahiye
  const post = (payload, secret = SECRET) => {
    const raw = JSON.stringify(payload);
    const sig = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
    return fetch(`${BASE}/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "x-hub-signature-256": sig }, body: raw });
  };
  // Meta har entry me account ka IG user ID (entry.id) bhejta hai -> usi account ke rules/token
  const comment = (id, text, mediaId, username = "viewer1") =>
    post({ object: "instagram", entry: [{ id: ME, changes: [{ field: "comments", value: { id, text, from: { id: USER, username }, ...(mediaId ? { media: { id: mediaId } } : {}) } }] }] });
  const postback = (mid, payload) =>
    post({ object: "instagram", entry: [{ id: ME, messaging: [{ sender: { id: USER }, postback: { mid, payload } }] }] });
  const sent = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/messages")).map((c) => c.body);
  const lastOpenPayload = () => {
    const dms = sent().filter((b) => b.recipient.comment_id);
    return dms[dms.length - 1].message.attachment.payload.buttons[0].payload;
  };

  // DATABASE_URL / GRAPH_VERSION khaali: local .env ki values test me na aayein (dotenv set vars override nahi karta)
  const env = { ...process.env, APP_SECRET: `${SECRET},${OTHER_SECRET}`, VERIFY_TOKEN: "v", IG_ACCESS_TOKEN: TOKEN, IG_USER_ID: ME, IG_USERNAME: "ram_ram_1819",
    GRAPH_BASE: "http://localhost:4010", GRAPH_VERSION: "", PORT: "4011", TOKEN_REFRESH_DELAY_MS: "200", DATABASE_URL: "", ADMIN_PASSWORD: ADMIN_PW };
  serverOutput = "";
  const srv = spawn("node", ["server.js"], { env, stdio: ["ignore", "pipe", "pipe"], cwd: path.join(__dirname, "..") });
  srv.stdout.on("data", (d) => (serverOutput += d));
  srv.stderr.on("data", (d) => (serverOutput += d));

  try {
    console.log(`\n=== mode: ${FB ? "EAA (Unified, graph.facebook.com)" : "IGAA (Instagram login)"} ===`);
    // server fully start hone tak health par poll (Windows timing fix)
    for (let i = 0; i < 50; i++) {
      try {
        const hr = await fetch(`${BASE}/health`);
        if (hr.status === 200) break;
      } catch (_) {}
      await sleep(200);
    }
    await sleep(1200);
    const bad = await fetch(`${BASE}/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "x-hub-signature-256": "sha256=bad" }, body: "{}" });
    assert.strictEqual(bad.status, 401);

    // startup account check
    assert.ok(calls.some((c) => c.method === "GET" && c.url.includes(`/${ME}?fields=username`)), "startup account check");
    console.log("✔ startup token/ID check + bad signature rejected");

    // 1) comment (pehle secret se) + second secret se bhi chale
    await comment("c1", "Prompt 🔥", "m1", "tarik_aliiii");
    await sleep(500);
    let m = sent();
    assert.strictEqual(m.length, 1);
    assert.deepStrictEqual(m[0].recipient, { comment_id: "c1" });
    assert.strictEqual(m[0].message.attachment.payload.buttons[0].payload, "OPEN:ai-prompt");
    const reply = calls.find((c) => c.url.endsWith("/c1/replies"));
    assert.ok(reply && reply.body.message.startsWith("@tarik_aliiii"), "public reply with @mention");
    console.log("✔ comment -> DM button + public @reply (parallel), rules DB se");

    // second secret + entry.id unknown: akela account hai to wahi use hota hai (purana behaviour safe)
    const r2 = await post({ object: "instagram", entry: [{ id: "5555", changes: [{ field: "comments", value: { id: "c9", text: "link", from: { id: USER, username: "x" } } }] }] }, OTHER_SECRET);
    assert.strictEqual(r2.status, 200);
    await sleep(300); assert.strictEqual(sent().length, 2);
    assert.ok(calls.filter((c) => c.url.endsWith("/messages")).every((c) => c.url.includes(`/${ME}/messages`)), "DM account ke IG ID se");
    console.log("✔ multiple APP_SECRET supported + entry.id account match (single-account fallback)");

    await comment("c1", "Prompt", null, "tarik_aliiii");
    await sleep(300); assert.strictEqual(sent().length, 2); console.log("✔ duplicate ignored");

    await comment("c2", "nice video", null, "x");
    await sleep(300); assert.strictEqual(sent().length, 2); console.log("✔ non-keyword ignored");

    // 2) OPEN postback, not following -> follow gate
    await postback("p1", "OPEN:ai-prompt");
    await sleep(500); m = sent();
    let last = m[m.length - 1];
    assert.deepStrictEqual(last.recipient, { id: USER });
    const btns = last.message.attachment.payload.buttons;
    assert.strictEqual(btns[0].type, "web_url"); assert.ok(btns[0].url.includes("ram_ram_1819"));
    assert.strictEqual(btns[1].payload, "CHECK:ai-prompt");
    console.log("✔ Yes,send it -> follow gate (View profile + I've followed)");

    // 3) CHECK, not following
    await postback("p2", "CHECK:ai-prompt");
    await sleep(500); m = sent(); last = m[m.length - 1];
    assert.strictEqual(last.message.attachment.payload.text, RULE.notFollowedMessage);
    console.log("✔ not following -> retry prompt");

    // 4) CHECK, following -> deliver
    following = true; const before = sent().length;
    await postback("p3", "CHECK:ai-prompt");
    await sleep(700 * RULE.deliver.length + 700); m = sent().slice(before);
    assert.strictEqual(m.length, RULE.deliver.length);
    RULE.deliver.forEach((item, i) => {
      const msg = m[i].message;
      if (item.type === "text") assert.strictEqual(msg.text, item.text);
      else if (item.type === "button") {
        const b = msg.attachment.payload.buttons[0];
        assert.strictEqual(b.url, item.url);
        assert.strictEqual(b.title, (item.title || "Open").slice(0, 20));
      } else assert.deepStrictEqual(msg.attachment, { type: item.type, payload: { url: item.url } });
    });
    console.log(`✔ following -> ${RULE.deliver.map((d) => d.type).join(" + ")} delivered`);

    // 5) token handling per mode
    const lastPost = calls.filter((c) => c.method === "POST").pop();
    const refreshed = calls.some((c) => c.url.includes("/refresh_access_token"));
    if (FB) {
      assert.ok(!refreshed, "EAA token par refresh nahi hona chahiye");
      assert.strictEqual(lastPost.auth, `Bearer ${TOKEN}`);
      assert.ok(lastPost.url.startsWith("/v27.0/"), "EAA mode me v27.0 use hona chahiye: " + lastPost.url);
      console.log("✔ EAA: no refresh, Bearer EAA, v27.0 path");
    } else {
      assert.ok(refreshed, "IGAA token refresh hona chahiye");
      assert.strictEqual(lastPost.auth, "Bearer NEWTOKEN");
      assert.ok(lastPost.url.startsWith("/v21.0/"), "IGAA mode me v21.0: " + lastPost.url);
      console.log("✔ IGAA: token auto-refresh + v21.0 path");
    }
    const h = await fetch(`${BASE}/health`).then((r) => r.json());
    assert.strictEqual(h.ok, true);
    assert.strictEqual(h.db, "memory");
    console.log("✔ /health");

    // 6) PWA files (bina login milne chahiye, inme koi data nahi)
    const man = await fetch(`${BASE}/admin/manifest.webmanifest`);
    assert.strictEqual(man.status, 200);
    assert.ok(String(man.headers.get("content-type")).startsWith("application/manifest+json"), "manifest content-type");
    const manifest = await man.json();
    assert.strictEqual(manifest.name, "Click Bro");
    assert.ok(manifest.start_url === "/admin" && manifest.scope === "/admin" && manifest.display === "standalone");
    for (const size of ["192x192", "512x512"]) {
      const icon = manifest.icons.find((i) => i.sizes === size && i.purpose === "any");
      assert.ok(icon, "manifest icon " + size);
      const ir = await fetch(BASE + icon.src);
      const buf = Buffer.from(await ir.arrayBuffer());
      assert.ok(ir.status === 200 && buf.subarray(1, 4).toString() === "PNG", "icon PNG " + size);
      assert.strictEqual(buf.readUInt32BE(16) + "x" + buf.readUInt32BE(20), size, "icon asli size");
    }
    assert.ok(manifest.icons.some((i) => i.purpose === "maskable"), "Android maskable icon");
    const sw = await fetch(`${BASE}/admin/sw.js`);
    assert.strictEqual(sw.status, 200);
    assert.strictEqual(sw.headers.get("service-worker-allowed"), "/admin");
    assert.ok(/javascript/.test(sw.headers.get("content-type")));
    const swText = await sw.text();
    assert.ok(swText.includes('addEventListener("fetch"') && swText.includes('"/api/"'), "sw: fetch handler + API cache nahi");
    assert.strictEqual((await fetch(`${BASE}/admin/offline.html`)).status, 200);
    console.log("✔ PWA: manifest (Click Bro, 192/512 + maskable), service worker scope /admin, offline page");

    // 7) admin login
    const login = (password) => fetch(`${BASE}/api/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }) });
    assert.strictEqual((await fetch(`${BASE}/api/admin/rules`)).status, 401, "bina login API band");
    const loginPage = await (await fetch(`${BASE}/admin`)).text();
    assert.ok(loginPage.includes('data-page="login"'), "bina login /admin = login page");
    assert.ok(loginPage.includes("Click Bro") && loginPage.includes('rel="manifest"'), "login page: naam + manifest");
    assert.strictEqual((await login("wrong")).status, 401);
    const lr = await login(ADMIN_PW);
    assert.strictEqual(lr.status, 200);
    const setCookie = lr.headers.get("set-cookie") || "";
    assert.ok(/HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie), "httpOnly + SameSite cookie");
    const cookie = setCookie.split(";")[0];
    const admin = async (method, p, body) => {
      const r = await fetch(BASE + p, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    assert.strictEqual((await fetch(`${BASE}/api/admin/rules`, { headers: { Cookie: cookie + "x" } })).status, 401, "tampered cookie");
    const dash = await (await fetch(`${BASE}/admin`, { headers: { Cookie: cookie } })).text();
    assert.ok(dash.includes('data-page="dashboard"'), "login ke baad /admin = dashboard");
    assert.ok(dash.includes("<title>Click Bro</title>") && dash.includes('rel="manifest"') && dash.includes("/admin/sw.js"), "dashboard: naam + PWA");
    for (const s of [TOKEN, SECRET, ADMIN_PW]) assert.ok(!dash.includes(s), "dashboard HTML me secret");
    console.log("✔ admin login: galat password 401, httpOnly cookie, bina login / tampered cookie 401");

    // 8) rules CRUD + validation
    let res = await admin("GET", "/api/admin/rules");
    assert.ok(res.body.rules.some((x) => x.id === "ai-prompt" && x.trigger_count === 2), "seeded rule + trigger_count");
    res = await admin("POST", "/api/admin/rules", { name: "Bad", keywords: ["x"], opening_message: "Hi", opening_button_label: "Go", require_follow: false,
      delivery_steps: [{ type: "link_button", title: "Open", url: "http://insecure.example" }] });
    assert.strictEqual(res.status, 400);
    assert.ok(res.body.errors.some((e) => e.includes("https://")));
    const NEW = { name: "Reel Guide", post_id: "m1", post_meta: { thumbnail_url: "https://cdn.example/t1.jpg", caption: "Reel 1" },
      keyword_mode: "contains", keywords: ["prompt"], public_replies: ["@{{username}} guide DM me hai"], opening_message: "Guide ready hai 👇",
      opening_button_label: "Bhejo", require_follow: false, utm: true,
      delivery_steps: [{ type: "text", text: "Ye lo guide" }, { type: "link_button", text: "👇", title: "Open guide", url: "https://example.com/g?ref=a" }] };
    res = await admin("POST", "/api/admin/rules", NEW);
    assert.strictEqual(res.status, 201);
    const nid = res.body.rule.id;
    assert.ok(res.body.rule.enabled && !res.body.rule.draft);
    console.log("✔ rule create (http link reject)");

    // 8) specific post ko priority, bina restart turant effect
    await comment("c20", "send prompt pls", "m1");
    await sleep(500);
    assert.strictEqual(lastOpenPayload(), `OPEN:${nid}`);
    assert.ok(calls.filter((c) => c.url.endsWith("/c20/replies")).pop().body.message.startsWith("@viewer1 guide"));
    await comment("c21", "prompt", "m3");
    await sleep(500);
    assert.strictEqual(lastOpenPayload(), "OPEN:ai-prompt");
    console.log("✔ specific-post rule pehle, baaki posts pe any-post rule (bina redeploy)");

    // 9) follow off -> seedha deliver + UTM
    let b4 = sent().length;
    await postback("p20", `OPEN:${nid}`);
    await sleep(1800);
    m = sent().slice(b4);
    assert.strictEqual(m.length, 2);
    assert.strictEqual(m[0].message.text, "Ye lo guide");
    const link = new URL(m[1].message.attachment.payload.buttons[0].url);
    assert.strictEqual(link.searchParams.get("ref"), "a");
    assert.strictEqual(link.searchParams.get("utm_source"), "ig_dm");
    assert.strictEqual(link.searchParams.get("utm_campaign"), "reel-guide");
    console.log("✔ follow off -> seedha deliver + UTM auto-add");

    // 10) toggle off: naya comment aur purana button dono band
    res = await admin("POST", `/api/admin/rules/${nid}/toggle`);
    assert.strictEqual(res.body.rule.enabled, false);
    await comment("c22", "prompt", "m1");
    await sleep(500);
    assert.strictEqual(lastOpenPayload(), "OPEN:ai-prompt");
    b4 = sent().length;
    await postback("p21", `OPEN:${nid}`);
    await sleep(500);
    assert.strictEqual(sent().length, b4, "off rule ka button kuch na bheje");
    console.log("✔ toggle off turant effect (comment + purana button)");

    // 11) draft, edit (publish), duplicate (OFF), delete
    res = await admin("POST", "/api/admin/rules", { draft: true, keywords: [] });
    assert.strictEqual(res.status, 201);
    assert.ok(res.body.rule.draft && !res.body.rule.enabled && res.body.rule.name === "Untitled draft");
    const draftId = res.body.rule.id;
    assert.strictEqual((await admin("POST", `/api/admin/rules/${draftId}/toggle`)).status, 400, "adhoora draft on nahi hota");
    res = await admin("PUT", `/api/admin/rules/${nid}`, { ...NEW, name: "Reel Guide 2" });
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.rule.name === "Reel Guide 2" && res.body.rule.enabled);
    res = await admin("POST", `/api/admin/rules/${nid}/duplicate`);
    assert.strictEqual(res.status, 201);
    assert.ok(res.body.rule.id !== nid && res.body.rule.name === "Reel Guide 2 (copy)" && res.body.rule.enabled === false && res.body.rule.trigger_count === 0);
    const dupId = res.body.rule.id;
    assert.strictEqual((await admin("DELETE", `/api/admin/rules/${dupId}`)).status, 200);
    assert.strictEqual((await admin("GET", `/api/admin/rules/${dupId}`)).status, 404);
    assert.strictEqual((await admin("PUT", "/api/admin/rules/nope", NEW)).status, 404);
    console.log("✔ draft, edit/publish, duplicate (OFF), delete");

    // 12) posts, logs, stats, status
    res = await admin("GET", "/api/admin/posts");
    assert.deepStrictEqual(res.body.posts.map((p) => p.id), ["m1", "m2"]);
    assert.ok(calls.some((c) => c.url.includes(`/${ME}/media?fields=id,caption,media_type,thumbnail_url,media_url,permalink,timestamp`)));
    const logs = await admin("GET", "/api/admin/logs?limit=100");
    const types = new Set(logs.body.events.map((e) => e.type));
    for (const t of ["comment_matched", "dm_sent", "public_reply_sent", "follow_gate", "not_following", "delivered", "rule_off", "startup_check"])
      assert.ok(types.has(t), "log type missing: " + t);
    const dmOnly = await admin("GET", "/api/admin/logs?type=dm_sent");
    assert.ok(dmOnly.body.events.length === 5 && dmOnly.body.events.every((e) => e.type === "dm_sent"));
    const errs = await admin("GET", "/api/admin/logs?type=errors");
    assert.ok(errs.body.events.every((e) => e.ok === false) && errs.body.events.some((e) => e.type === "rule_off"));
    const stats = await admin("GET", "/api/admin/stats");
    assert.deepStrictEqual(
      { triggers: stats.body.stats.triggers, dms: stats.body.stats.dms_sent, active: stats.body.stats.active },
      { triggers: 5, dms: 5, active: 2 });
    assert.ok(stats.body.recent.length > 0);
    const status = await admin("GET", "/api/admin/status");
    assert.strictEqual(status.body.accounts, 1);
    assert.strictEqual(status.body.token, "OK");
    assert.strictEqual(status.body.account, "ram_ram_1819");
    assert.ok(status.body.webhook_url.endsWith("/webhook") && status.body.db.ok && status.body.db.kind === "memory");
    console.log("✔ posts, logs (type/error filter), stats, status");

    // 13) multi-account base: accounts list (token kabhi nahi), rules us account ke
    const accts = await admin("GET", "/api/admin/accounts");
    assert.strictEqual(accts.status, 200);
    assert.strictEqual(accts.body.accounts.length, 1);
    const acc = accts.body.accounts[0];
    assert.ok(acc.primary && acc.ig_user_id === ME && acc.username === "ram_ram_1819" && acc.token_kind === (FB ? "EAA" : "IGAA"));
    assert.ok(!("token" in acc) && !("token_enc" in acc), "account me token field nahi");
    const own = await admin("GET", "/api/admin/rules");
    assert.ok(own.body.rules.length && own.body.rules.every((x) => x.ig_account_id === acc.id), "rules primary account ke");
    assert.strictEqual((await fetch(`${BASE}/api/admin/accounts`)).status, 401, "accounts bina login band");
    console.log("✔ multi-account: accounts list (token nahi), rules/events account-wise");

    // 14) secrets kahin nahi dikhne chahiye (API responses + server logs)
    const allRules = await admin("GET", "/api/admin/rules");
    const dump = JSON.stringify([logs.body, stats.body, status.body, allRules.body, accts.body]) + serverOutput;
    for (const s of [TOKEN, "NEWTOKEN", SECRET, OTHER_SECRET, ADMIN_PW]) assert.ok(!dump.includes(s), "secret leak: " + s.slice(0, 3) + "…");
    console.log("✔ token / app secret / admin password UI ya logs me nahi");

    res = await fetch(`${BASE}/api/admin/logout`, { method: "POST", headers: { Cookie: cookie } });
    assert.ok(/Max-Age=0/.test(res.headers.get("set-cookie") || ""));
    console.log("✔ logout");
  } finally {
    srv.kill(); mock.close();
    fs.rmSync(path.join(__dirname, "..", "data"), { recursive: true, force: true });
    await sleep(300);
  }
}

(async () => {
  await run("IGAAtesttoken");
  await run("EAAtesttoken");
  console.log("\nALL TESTS PASSED");
})().catch((e) => {
  console.error("FAIL:", e.message);
  if (serverOutput) console.error("--- server output ---\n" + serverOutput.slice(-3000));
  process.exitCode = 1;
});
