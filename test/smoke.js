// Mock Graph API + signed webhook events -> poora flow verify karta hai
// Do modes chalata hai: IGAA (Instagram login) aur EAA (Unified login / graph.facebook.com)
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const assert = require("assert");

const SECRET = "testsecret", OTHER_SECRET = "second", ME = "1111", USER = "9999";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// deliver ki expected values rules.json se, taaki content badalne par test na toote
const RULE = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "rules.json"), "utf8")).rules.find((r) => r.id === "ai-prompt");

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
      if (req.method === "GET" && req.url.includes(`/${ME}?fields=username`)) return res.end(JSON.stringify({ username: "ram_ram_1819" }));
      res.end(JSON.stringify({ ok: true }));
    });
  }).listen(4010);

  // APP_SECRET me 2 secrets (comma-separated): dono me se koi bhi chalna chahiye
  const post = (payload, secret = SECRET) => {
    const raw = JSON.stringify(payload);
    const sig = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
    return fetch("http://localhost:4011/webhook", { method: "POST", headers: { "Content-Type": "application/json", "x-hub-signature-256": sig }, body: raw });
  };
  const sent = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/messages")).map((c) => c.body);

  // GRAPH_BASE env hata do taaki auto-select (EAA -> facebook) test ho; mock ko redirect karne ke liye proxy-style override
  const env = { ...process.env, APP_SECRET: `${SECRET},${OTHER_SECRET}`, VERIFY_TOKEN: "v", IG_ACCESS_TOKEN: TOKEN, IG_USER_ID: ME, IG_USERNAME: "ram_ram_1819",
    GRAPH_BASE: "http://localhost:4010", PORT: 4011, TOKEN_REFRESH_DELAY_MS: "200" };
  const srv = spawn("node", ["server.js"], { env, stdio: "inherit", cwd: path.join(__dirname, "..") });

  try {
    console.log(`\n=== mode: ${FB ? "EAA (Unified, graph.facebook.com)" : "IGAA (Instagram login)"} ===`);
    // server fully start hone tak health par poll (Windows timing fix)
    for (let i = 0; i < 50; i++) {
      try {
        const hr = await fetch("http://localhost:4011/health");
        if (hr.status === 200) break;
      } catch (_) {}
      await sleep(200);
    }
    await sleep(1200);
    const bad = await fetch("http://localhost:4011/webhook", { method: "POST", headers: { "Content-Type": "application/json", "x-hub-signature-256": "sha256=bad" }, body: "{}" });
    assert.strictEqual(bad.status, 401);

    // startup account check
    assert.ok(calls.some((c) => c.method === "GET" && c.url.includes(`/${ME}?fields=username`)), "startup account check");
    console.log("✔ startup token/ID check + bad signature rejected");

    // 1) comment (pehle secret se) + second secret se bhi chale
    await post({ object: "instagram", entry: [{ changes: [{ field: "comments", value: { id: "c1", text: "Prompt 🔥", from: { id: USER, username: "tarik_aliiii" }, media: { id: "m1" } } }] }] });
    await sleep(500);
    let m = sent();
    assert.strictEqual(m.length, 1);
    assert.deepStrictEqual(m[0].recipient, { comment_id: "c1" });
    assert.strictEqual(m[0].message.attachment.payload.buttons[0].payload, "OPEN:ai-prompt");
    const reply = calls.find((c) => c.url.endsWith("/c1/replies"));
    assert.ok(reply && reply.body.message.startsWith("@tarik_aliiii"), "public reply with @mention");
    console.log("✔ comment -> DM button + public @reply (parallel)");

    const r2 = await post({ object: "instagram", entry: [{ changes: [{ field: "comments", value: { id: "c9", text: "link", from: { id: USER, username: "x" } } }] }] }, OTHER_SECRET);
    assert.strictEqual(r2.status, 200);
    await sleep(300); assert.strictEqual(sent().length, 2);
    console.log("✔ multiple APP_SECRET supported");

    await post({ object: "instagram", entry: [{ changes: [{ field: "comments", value: { id: "c1", text: "Prompt", from: { id: USER, username: "tarik_aliiii" } } }] }] });
    await sleep(300); assert.strictEqual(sent().length, 2); console.log("✔ duplicate ignored");

    await post({ object: "instagram", entry: [{ changes: [{ field: "comments", value: { id: "c2", text: "nice video", from: { id: USER, username: "x" } } }] }] });
    await sleep(300); assert.strictEqual(sent().length, 2); console.log("✔ non-keyword ignored");

    // 2) OPEN postback, not following -> follow gate
    await post({ object: "instagram", entry: [{ messaging: [{ sender: { id: USER }, postback: { mid: "p1", payload: "OPEN:ai-prompt" } }] }] });
    await sleep(500); m = sent();
    let last = m[m.length - 1];
    assert.deepStrictEqual(last.recipient, { id: USER });
    const btns = last.message.attachment.payload.buttons;
    assert.strictEqual(btns[0].type, "web_url"); assert.ok(btns[0].url.includes("ram_ram_1819"));
    assert.strictEqual(btns[1].payload, "CHECK:ai-prompt");
    console.log("✔ Yes,send it -> follow gate (View profile + I've followed)");

    // 3) CHECK, not following
    await post({ object: "instagram", entry: [{ messaging: [{ sender: { id: USER }, postback: { mid: "p2", payload: "CHECK:ai-prompt" } }] }] });
    await sleep(500); m = sent(); last = m[m.length - 1];
    assert.ok(last.message.attachment.payload.text.includes("abhi follow nahi"));
    console.log("✔ not following -> retry prompt");

    // 4) CHECK, following -> deliver
    following = true; const before = sent().length;
    await post({ object: "instagram", entry: [{ messaging: [{ sender: { id: USER }, postback: { mid: "p3", payload: "CHECK:ai-prompt" } }] }] });
    await sleep(2800); m = sent().slice(before);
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
    const h = await fetch("http://localhost:4011/health").then((r) => r.json());
    assert.strictEqual(h.ok, true);
    console.log("✔ /health");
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
})().catch((e) => { console.error("FAIL:", e.message); process.exitCode = 1; });
