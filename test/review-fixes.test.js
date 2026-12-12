// Tests for four fixes from a code review. They run offline: the Claude
// client is replaced by a small fake, so no API key is needed and nothing
// is billed. Run with: npm test
const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

// --- fake Claude: records every call, routes by simple keywords ----------
const calls = [];
const clientPath = require.resolve("../server/llm/claude-client");
require.cache[clientPath] = {
  id: clientPath,
  filename: clientPath,
  loaded: true,
  exports: {
    MODEL: "fake",
    async callClaude({ messages, tools }) {
      calls.push({ messages, tools });
      const names = (tools || []).map(t => t.name);
      const last = messages[messages.length - 1];
      const text = typeof last.content === "string" ? last.content : "";
      const usage = { input_tokens: 10, output_tokens: 10 };
      if (names.includes("service_agent")) {
        const agent = /limit/i.test(text) ? "service_agent" : "transaction_agent";
        return { content: [{ type: "tool_use", id: "t1", name: agent, input: { request: text } }], usage };
      }
      if (names.includes("increase_credit_limit") && text) {
        const n = Number((text.match(/\d+/g) || []).pop());
        return { content: [{ type: "tool_use", id: "t2", name: "increase_credit_limit", input: { new_limit: n } }], usage };
      }
      return { content: [{ type: "text", text: "ok" }], usage };
    }
  }
};

process.env.CHAT_RATE_LIMIT_PER_MINUTE = "1000";
const { detectAndRedact } = require("../server/security/pii-redaction");
const coordinator = require("../server/agents/coordinator-agent");
const approvalQueue = require("../server/approvals/approval-queue");
const { startTrace } = require("../server/observability/tracer");
const { CostTracker } = require("../server/cost/cost-tracker");
const { app } = require("../server/index");

function turn(userText, userId, conversationHistory = []) {
  const tracer = startTrace(`test-${Math.random()}`, { userId });
  return coordinator.handleTurn({
    userText, userId, stepUpVerified: false, costTracker: new CostTracker(1000, 10),
    sessionId: `s-${Math.random()}`, tracer, callBudget: { count: 0 }, conversationHistory
  });
}

// --- fix 1: amounts are not PII -------------------------------------------
test("amounts like 500000 and 150000 are not flagged as PII", () => {
  for (const t of ["Can you increase my credit limit to 500000?", "increase it to 150000"]) {
    assert.equal(detectAndRedact(t).piiFound.length, 0, t);
  }
  assert.ok(detectAndRedact("my card number is 1111 2222 3333 44444").piiFound.length > 0);
  assert.ok(detectAndRedact("the OTP is 232144").piiFound.length > 0);
});

test("John asking for 500000 reaches the OTP step-up instead of the local stub", async () => {
  const result = await turn("Can you increase my credit limit to 500000?", "u1");
  assert.ok(result.pendingAuth, "expected the turn to pause for an OTP");
  assert.equal(result.pendingAuth.toolName, "increase_credit_limit");
});

// --- fix 2: PII never reaches the third-party LLM -------------------------
test("a card number in the message is never sent to Claude, not even for routing", async () => {
  calls.length = 0;
  const result = await turn("Increase my limit to 500000, my card number is 1111 2222 3333 44444", "u1");
  assert.equal(calls.length, 0, "Claude was called on a turn that carried PII");
  assert.match(result.reply, /card/i);
});

// --- fix 3: session history is passed to the model -----------------------
test("earlier turns are sent with the new message, with PII redacted", async () => {
  calls.length = 0;
  const history = [
    { role: "user", content: "Show my last 5 transactions, card 1111 2222 3333 44444" },
    { role: "assistant", content: "Here they are: Amazon -1200 ..." }
  ];
  await turn("Was that the one I flagged as suspicious last week?", "u1", history);
  const sent = calls[0].messages;
  assert.equal(sent.length, 3);
  assert.match(sent[0].content, /last 5 transactions/);
  assert.doesNotMatch(sent[0].content, /1111 2222/);
  assert.equal(sent[2].content, "Was that the one I flagged as suspicious last week?");
});

// --- fix 4: approvals and traces are scoped -------------------------------
let server, base;
before(async () => {
  server = app.listen(0);
  await new Promise(r => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function call(method, p, body, token) {
  const res = await fetch(base + p, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, body: await res.json() };
}
const login = async u => (await call("POST", "/api/auth/login", { username: u })).body.token;

test("only staff can decide an approval, and it runs through the MCP server that queued it", async () => {
  const job = approvalQueue.enqueue({ userId: "u1", toolName: "increase_credit_limit", input: { new_limit: 500000 }, agentName: "service_agent", mcpServerName: "service" });
  const john = await login("john");
  const sanjay = await login("sanjay");
  const meera = await login("meera");

  assert.ok((await call("GET", "/api/approvals", null, john)).body.pending.some(j => j.approvalId === job.approvalId));
  assert.ok(!(await call("GET", "/api/approvals", null, sanjay)).body.pending.some(j => j.approvalId === job.approvalId));
  assert.equal((await call("POST", `/api/approvals/${job.approvalId}/decision`, { approve: true }, john)).status, 403);
  assert.equal((await call("POST", `/api/approvals/${job.approvalId}/decision`, { approve: true }, sanjay)).status, 403);

  const ok = await call("POST", `/api/approvals/${job.approvalId}/decision`, { approve: true }, meera);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.job.status, "approved");
  assert.equal(ok.body.job.decidedBy, "s1");
  assert.match(ok.body.job.result, /500000/);
});

test("a customer sees only their own traces; staff see all", async () => {
  const id = `trace-${Date.now()}`;
  startTrace(id, { userId: "u1" }).finish({ outcome: "test" });
  assert.equal((await call("GET", `/api/trace/${id}`, null, await login("john"))).status, 200);
  assert.equal((await call("GET", `/api/trace/${id}`, null, await login("sanjay"))).status, 404);
  assert.equal((await call("GET", `/api/trace/${id}`, null, await login("meera"))).status, 200);
  const list = (await call("GET", "/api/traces", null, await login("sanjay"))).body.traces;
  assert.ok(list.every(t => t.meta.userId === "u2"));
});
