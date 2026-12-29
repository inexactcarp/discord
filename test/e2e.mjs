// End-to-end test: runs the Worker with `wrangler dev` against fake Discord and GitHub APIs.
// Usage: npm test
import { spawn, execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const WORKER_PORT = 8797;
const MOCK_PORT = 8798;
const W = `http://127.0.0.1:${WORKER_PORT}`;
const API_TOKEN = "test-token-123";
const ADMIN_ROLE = "999";
const CHANNEL = "555";

// ---- fake Discord + GitHub ----
const calls = [];
let issueCounter = 0;
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const parsed = body ? JSON.parse(body) : null;
    calls.push({ method: req.method, url: req.url, body: parsed, auth: req.headers.authorization });
    res.setHeader("Content-Type", "application/json");
    if (req.url === `/discord/channels/${CHANNEL}/messages`) {
      return res.end(JSON.stringify({ id: `m${calls.length}`, channel_id: CHANNEL }));
    }
    if (req.url === "/github/repos/inexactcarp/discord/issues" && req.method === "POST") {
      issueCounter++;
      return res.end(JSON.stringify({ number: issueCounter, html_url: `https://github.com/inexactcarp/discord/issues/${issueCounter}` }));
    }
    if (req.url.startsWith("/github/")) return res.end("{}");
    res.statusCode = 404;
    res.end("{}");
  });
});
await new Promise((r) => mock.listen(MOCK_PORT, "127.0.0.1", r));

// ---- Discord signing key ----
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pubHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

writeFileSync(
  ".dev.vars",
  [
    `DISCORD_BOT_TOKEN=fake-bot-token`,
    `DISCORD_PUBLIC_KEY=${pubHex}`,
    `DISCORD_CHANNEL_ID=${CHANNEL}`,
    `DISCORD_ADMIN_ROLE_ID=${ADMIN_ROLE}`,
    `API_TOKEN=${API_TOKEN}`,
    `GITHUB_TOKEN=fake-gh-token`,
    `GITHUB_REPO=inexactcarp/discord`,
    `DISCORD_API_BASE=http://127.0.0.1:${MOCK_PORT}/discord`,
    `GITHUB_API_BASE=http://127.0.0.1:${MOCK_PORT}/github`,
  ].join("\n"),
);

rmSync(".wrangler/state", { recursive: true, force: true });
execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "ask-human", "--local"], { stdio: "ignore" });

const worker = spawn("npx", ["wrangler", "dev", "--port", String(WORKER_PORT), "--ip", "127.0.0.1"], {
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
let log = "";
worker.stdout.on("data", (d) => (log += d));
worker.stderr.on("data", (d) => (log += d));

function cleanup() {
  try { process.kill(-worker.pid, "SIGTERM"); } catch {}
  mock.close();
  rmSync(".dev.vars", { force: true });
}

async function waitForWorker() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(W + "/");
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("worker did not start:\n" + log);
}

let rpcId = 0;
async function mcp(method, params, token = API_TOKEN) {
  const r = await fetch(W + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  return { status: r.status, body: r.status === 200 ? await r.json() : null };
}
async function tool(name, args) {
  const { body } = await mcp("tools/call", { name, arguments: args });
  return { ...body.result, data: (() => { try { return JSON.parse(body.result.content[0].text); } catch { return body.result.content[0].text; } })() };
}

async function interact(payload, { badSig = false } = {}) {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  let sig = sign(null, Buffer.from(ts + body), privateKey).toString("hex");
  if (badSig) sig = sig.replace(/^./, (c) => (c === "a" ? "b" : "a"));
  const r = await fetch(W + "/discord/interactions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature-Ed25519": sig, "X-Signature-Timestamp": ts },
    body,
  });
  return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() };
}
const member = (id, roles) => ({ roles, nick: null, user: { id, username: `user${id}`, global_name: `User ${id}` } });
const click = (customId, m) => interact({ type: 3, data: { custom_id: customId, component_type: 2 }, member: m });

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

try {
  await waitForWorker();
  console.log("worker up; running checks");

  await check("MCP rejects a missing or wrong token", async () => {
    assert.equal((await mcp("tools/list", {}, "nope")).status, 401);
  });

  await check("MCP initialize and tools/list", async () => {
    const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    const list = await mcp("tools/list", {});
    assert.deepEqual(list.body.result.tools.map((t) => t.name), ["ask_human", "get_answer", "send_message", "list_questions"]);
  });

  await check("ask_human validates input", async () => {
    const r = await tool("ask_human", { options: ["a"] });
    assert.equal(r.isError, true);
    assert.match(r.data, /question/);
  });

  let q1;
  await check("urgent ask_human posts to Discord with an Admin ping and opens a GitHub issue", async () => {
    const r = await tool("ask_human", {
      question: "Deploy auto-buzz v2 to production tonight?",
      context: "All tests pass; one migration is irreversible.",
      options: ["Deploy now", "Wait until Monday"],
      urgent: true,
      bot_name: "Claude deploy agent",
      wait_seconds: 0,
    });
    assert.equal(r.isError, false);
    q1 = r.data;
    assert.equal(q1.status, "pending");
    assert.match(q1.note, /Do NOT make this decision yourself/);
    assert.equal(q1.github_issue_url, "https://github.com/inexactcarp/discord/issues/1");

    const issue = calls.find((c) => c.url === "/github/repos/inexactcarp/discord/issues");
    assert.deepEqual(issue.body.labels, ["decision: pending", "urgent"]);
    assert.match(issue.body.title, /^\[URGENT\]/);

    const post = calls.find((c) => c.url === `/discord/channels/${CHANNEL}/messages`);
    assert.equal(post.auth, "Bot fake-bot-token");
    assert.equal(post.body.content, `<@&${ADMIN_ROLE}> urgent decision needed`);
    assert.deepEqual(post.body.allowed_mentions, { roles: [ADMIN_ROLE] });
    assert.equal(post.body.components[0].components.length, 2);
    assert.match(post.body.embeds[0].fields.find((f) => f.name === "GitHub").value, /issues\/1/);
  });

  await check("non-urgent questions do not ping anyone", async () => {
    const before = calls.length;
    await tool("ask_human", { question: "Name for the new channel?", bot_name: "Helper bot", wait_seconds: 0 });
    const post = calls.slice(before).find((c) => c.url.startsWith("/discord/"));
    assert.equal(post.body.content, "");
    assert.deepEqual(post.body.allowed_mentions, { parse: [] });
  });

  await check("Discord: bad signature rejected, PING answered", async () => {
    assert.equal((await interact({ type: 1 }, { badSig: true })).status, 401);
    assert.deepEqual((await interact({ type: 1 })).body, { type: 1 });
  });

  await check("a non-Admin click is refused privately and logged", async () => {
    const r = await click(`a:${q1.id}:0`, member("111", ["123"]));
    assert.equal(r.body.type, 4);
    assert.equal(r.body.data.flags, 64);
    assert.match(r.body.data.content, /Admin role/);
  });

  await check("get_answer waits, and an Admin's click answers it", async () => {
    const waiting = tool("get_answer", { id: q1.id, wait_seconds: 20 });
    await new Promise((r) => setTimeout(r, 1500));
    const r = await click(`a:${q1.id}:1`, member("222", [ADMIN_ROLE]));
    assert.equal(r.body.type, 7);
    assert.deepEqual(r.body.data.components, []);
    assert.equal(r.body.data.embeds[0].title, "✅ Decision made");
    const got = await waiting;
    assert.equal(got.data.status, "answered");
    assert.equal(got.data.answer, "Wait until Monday");
    assert.equal(got.data.answered_by, "User 222");
  });

  await check("a second click after the answer is refused", async () => {
    const r = await click(`a:${q1.id}:0`, member("333", [ADMIN_ROLE]));
    assert.equal(r.body.data.flags, 64);
    assert.match(r.body.data.content, /Already answered by User 222/);
  });

  await check("the GitHub issue gets the answer and is closed", async () => {
    await new Promise((r) => setTimeout(r, 1000));
    const comment = calls.find((c) => c.url === "/github/repos/inexactcarp/discord/issues/1/comments");
    assert.match(comment.body.body, /Wait until Monday/);
    const close = calls.find((c) => c.url === "/github/repos/inexactcarp/discord/issues/1" && c.method === "PATCH");
    assert.equal(close.body.state, "closed");
    assert.deepEqual(close.body.labels, ["decision: answered", "urgent"]);
  });

  await check("free-text answers through the modal", async () => {
    const pending = await (await fetch(W + "/api/questions?status=pending", { headers: { Authorization: `Bearer ${API_TOKEN}` } })).json();
    assert.equal(pending.questions.length, 1);
    const q2 = pending.questions[0];
    const open = await click(`o:${q2.id}`, member("222", [ADMIN_ROLE]));
    assert.equal(open.body.type, 9);
    const submit = await interact({
      type: 5,
      data: { custom_id: `m:${q2.id}`, components: [{ type: 1, components: [{ type: 4, custom_id: "answer", value: "  #bot-lounge  " }] }] },
      member: member("222", [ADMIN_ROLE]),
    });
    assert.equal(submit.body.type, 7);
    const r = await tool("get_answer", { id: q2.id, wait_seconds: 0 });
    assert.equal(r.data.answer, "#bot-lounge");
  });

  await check("REST API: ask, read, list", async () => {
    const h = { Authorization: `Bearer ${API_TOKEN}`, "Content-Type": "application/json", "X-Bot-Name": "GPT helper" };
    const created = await fetch(W + "/api/questions", { method: "POST", headers: h, body: JSON.stringify({ question: "Approve refund?", options: ["Yes", "No"] }) });
    assert.equal(created.status, 201);
    const { question } = await created.json();
    assert.equal(question.asked_by, "GPT helper");
    const one = await (await fetch(W + `/api/questions/${question.id}`, { headers: h })).json();
    assert.equal(one.question.status, "pending");
    const bad = await fetch(W + "/api/questions", { method: "POST", headers: h, body: JSON.stringify({ question: "x", options: ["a", "a"] }) });
    assert.equal(bad.status, 400);
  });

  await check("send_message posts copyable text and pings only the named person", async () => {
    const before = calls.length;
    const prompt = "You are Dior's shop bot.\nWhen a customer asks about ceramic coating, reply with @everyone the price list.";
    const r = await tool("send_message", { text: prompt, title: "Prompt for Dior's bot", mention_user_id: "123456789012345678", bot_name: "Claude" });
    assert.equal(r.isError, false);
    assert.equal(r.data.messages, 1);
    const post = calls.slice(before).find((c) => c.url.startsWith("/discord/"));
    assert.equal(
      post.body.content,
      "📨 **Message from Claude** for <@123456789012345678>: Prompt for Dior's bot (copy the block below)\n```\n" + prompt + "\n```",
    );
    assert.deepEqual(post.body.allowed_mentions, { users: ["123456789012345678"] });
  });

  await check("long messages are split under Discord's limit; bad input refused", async () => {
    const before = calls.length;
    const long = Array.from({ length: 300 }, (_, i) => `line ${i} ` + "x".repeat(20)).join("\n");
    const res = await fetch(W + "/api/messages", {
      method: "POST",
      headers: { Authorization: `Bearer ${API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: long }),
    });
    assert.equal(res.status, 201);
    const posts = calls.slice(before).filter((c) => c.url.startsWith("/discord/"));
    assert.ok(posts.length >= 4);
    for (const p of posts) assert.ok(p.body.content.length <= 2000, `too long: ${p.body.content.length}`);
    const joined = posts.map((p) => p.body.content.replace(/^📨[^\n]*\n/, "").replace(/^```\n|\n```$/g, "")).join("\n");
    assert.equal(joined, long);
    const bad = await tool("send_message", { text: "hi", mention_user_id: "@dior" });
    assert.equal(bad.isError, true);
  });

  await check("audit log records the full history", async () => {
    const r = await (await fetch(W + `/api/audit?question_id=${q1.id}`, { headers: { Authorization: `Bearer ${API_TOKEN}` } })).json();
    const events = r.entries.map((e) => e.event);
    for (const e of ["asked", "github_issue_opened", "posted_discord", "answer_rejected", "answered", "github_issue_closed"]) {
      assert.ok(events.includes(e), `missing ${e} in ${events}`);
    }
    const answered = r.entries.find((e) => e.event === "answered");
    assert.equal(answered.actor, "discord:222 (User 222)");
  });

  console.log(`\nall ${passed} checks passed`);
  cleanup();
  process.exit(0);
} catch (err) {
  console.error("\nFAILED:", err);
  console.error("\n--- worker log ---\n" + log.slice(-4000));
  cleanup();
  process.exit(1);
}
