// Mock Graph API + signed webhook events -> poora flow verify karta hai
const http = require("http");
const crypto = require("crypto");
const { spawn } = require("child_process");
const assert = require("assert");

const SECRET = "testsecret", ME = "1111", USER = "9999";
const SECOND = "secondsecret";
const calls = []; let following = false;

const mock = http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    const body = b ? JSON.parse(b) : null;
    calls.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && req.url.includes(`/${USER}?fields=is_user_follow_business`))
      return res.end(JSON.stringify({ is_user_follow_business: following }));
    if (req.url.includes("/refresh_access_token")) return res.end(JSON.stringify({ access_token: "NEWTOKEN", expires_in: 5184000 }));
    if (req.method === "GET" && req.url.includes("/me?")) return res.end(JSON.stringify({ username: "ram_ram_1819" }));
    res.end(JSON.stringify({ ok: true }));
  });
}).listen(4010);

const post = (payload) => {
  const raw = JSON.stringify(payload);
  const sig = "sha256=" + crypto.createHmac("sha256", SECRET).update(raw).digest("hex");
  return fetch("http://localhost:4011/webhook", { method: "POST", headers: { "Content-Type": "application/json", "x-hub-signature-256": sig }, body: raw });
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sent = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/messages")).map((c) => c.body);

const srv = spawn("node", ["server.js"], { env: { ...process.env, APP_SECRET: `${SECRET},${SECOND}`, VERIFY_TOKEN: "v", IG_ACCESS_TOKEN: "t", IG_USER_ID: ME, GRAPH_BASE: "http://localhost:4010", PORT: 4011, TOKEN_REFRESH_DELAY_MS: "200" }, stdio: "inherit" });

(async () => {
  await sleep(800);
  // bad signature rejected
  const bad = await fetch("http://localhost:4011/webhook", { method: "POST", headers: { "Content-Type": "application/json", "x-hub-signature-256": "sha256=bad" }, body: "{}" });
  assert.strictEqual(bad.status, 401);

  // multi-secret: second secret se bhi match ho
  const raw2 = JSON.stringify({ object: "instagram" });
  const sig2 = "sha256=" + crypto.createHmac("sha256", SECOND).update(raw2).digest("hex");
  const ok2 = await fetch("http://localhost:4011/webhook", { method: "POST", headers: { "Content-Type": "application/json", "x-hub-signature-256": sig2 }, body: raw2 });
  assert.strictEqual(ok2.status, 200, "second secret should also pass");
  console.log("✔ multi-secret: second secret passes");

  // 1) comment
  await post({ object: "instagram", entry: [{ changes: [{ field: "comments", value: { id: "c1", text: "Prompt 🔥", from: { id: USER, username: "tarik_aliiii" }, media: { id: "m1" } } }] }] });
  await sleep(500);
  let m = sent();
  assert.strictEqual(m.length, 1);
  assert.deepStrictEqual(m[0].recipient, { comment_id: "c1" });
  assert.strictEqual(m[0].message.attachment.payload.buttons[0].payload, "OPEN:ai-prompt");
  const reply = calls.find((c) => c.url.endsWith("/c1/replies"));
  assert.ok(reply && reply.body.message.startsWith("@tarik_aliiii"), "public reply with @mention");
  console.log("✔ comment -> DM button + public @reply (parallel)");

  // duplicate delivery ignored
  await post({ object: "instagram", entry: [{ changes: [{ field: "comments", value: { id: "c1", text: "Prompt", from: { id: USER, username: "tarik_aliiii" } } }] }] });
  await sleep(300); assert.strictEqual(sent().length, 1); console.log("✔ duplicate ignored");

  // non-matching comment ignored
  await post({ object: "instagram", entry: [{ changes: [{ field: "comments", value: { id: "c2", text: "nice video", from: { id: USER, username: "x" } } }] }] });
  await sleep(300); assert.strictEqual(sent().length, 1); console.log("✔ non-keyword ignored");

  // 2) OPEN postback, not following -> follow gate
  await post({ object: "instagram", entry: [{ messaging: [{ sender: { id: USER }, postback: { mid: "p1", payload: "OPEN:ai-prompt" } }] }] });
  await sleep(500); m = sent();
  let last = m[m.length - 1];
  assert.deepStrictEqual(last.recipient, { id: USER });
  const btns = last.message.attachment.payload.buttons;
  assert.strictEqual(btns[0].type, "web_url"); assert.ok(btns[0].url.includes("ram_ram_1819") || btns[0].url.includes("businessbites.agra"));
  assert.strictEqual(btns[1].payload, "CHECK:ai-prompt");
  console.log("✔ Yes,send it -> follow gate (View profile + I've followed)");

  // 3) CHECK, still not following -> retry message
  await post({ object: "instagram", entry: [{ messaging: [{ sender: { id: USER }, postback: { mid: "p2", payload: "CHECK:ai-prompt" } }] }] });
  await sleep(500); m = sent(); last = m[m.length - 1];
  assert.ok(last.message.attachment.payload.text.includes("abhi follow nahi"));
  console.log("✔ not following -> retry prompt");

  // 4) CHECK, following -> deliver
  following = true; const before = sent().length;
  await post({ object: "instagram", entry: [{ messaging: [{ sender: { id: USER }, postback: { mid: "p3", payload: "CHECK:ai-prompt" } }] }] });
  await sleep(2800); m = sent().slice(before);
  assert.strictEqual(m.length, 3);
  assert.ok(m[0].message.text.includes("Higgsfield"));
  assert.strictEqual(m[2].message.attachment.type, "image");
  console.log("✔ following -> text + link button + image delivered");
  // 5) token auto-refresh: refresh call hua aur uske baad ke calls naya token use karte hain
  assert.ok(calls.some((c) => c.url.includes("/refresh_access_token")), "refresh called");
  const lastMsg = calls.filter((c) => c.method === "POST").pop();
  assert.strictEqual(lastMsg.auth, "Bearer NEWTOKEN");
  const h = await fetch("http://localhost:4011/health").then((r) => r.json());
  assert.strictEqual(h.ok, true);
  console.log("✔ token auto-refresh + /health");
  console.log("\nALL TESTS PASSED");
})().catch((e) => { console.error("FAIL:", e.message); process.exitCode = 1; }).finally(() => { srv.kill(); mock.close(); require("fs").rmSync(require("path").join(__dirname, "..", "data"), { recursive: true, force: true }); });
