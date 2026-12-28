import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { SubagentAgentTools, setPolicyRootId, PolicyDoc } from "../lib/workflow/subagent-tools.mjs";
import {
  createAgentExecutionPolicy,
  resolveExecTimeoutMs,
  EXEC_TIMEOUT_DEFAULT_MS,
  EXEC_TIMEOUT_MAX_MS,
} from "../lib/agent-execution/permissions.mjs";

test("EXEC_TIMEOUT_MS 解析：默认 600s、上限 30 分钟、非法值报错", () => {
  assert.equal(EXEC_TIMEOUT_DEFAULT_MS, 600000);
  assert.equal(EXEC_TIMEOUT_MAX_MS, 1800000);
  assert.equal(resolveExecTimeoutMs(undefined), 600000);
  assert.equal(resolveExecTimeoutMs(""), 600000);
  assert.equal(resolveExecTimeoutMs("1200000"), 1200000);
  assert.equal(resolveExecTimeoutMs("99999999"), 1800000);
  assert.throws(() => resolveExecTimeoutMs("abc"), /EXEC_TIMEOUT_MS/);
  assert.throws(() => resolveExecTimeoutMs("0"), /EXEC_TIMEOUT_MS/);
  assert.throws(() => resolveExecTimeoutMs("-5"), /EXEC_TIMEOUT_MS/);
});

test("policy 默认超时读 EXEC_TIMEOUT_MS；长任务在配置超时内正常完成、超时则中止", { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-exec-timeout-"));
  const workspaceRoot = join(dir, "workspace");
  await mkdir(join(workspaceRoot, "scripts"), { recursive: true });
  await writeFile(
    join(workspaceRoot, "scripts", "wait.mjs"),
    "console.log('start'); await new Promise((r) => setTimeout(r, 3000)); console.log('done');\n",
    "utf8",
  );

  const models = createModels();
  const registry = createRegistry();
  registry.install(SubagentAgentTools);
  const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
  const harness = await Harness.open(storage, { models, registry }, ctx);
  harness.resume();
  const root = await harness.root(ctx);
  setPolicyRootId(root.id);

  const previous = process.env.EXEC_TIMEOUT_MS;
  try {
    // 配置的超时内（10 秒）脚本正常跑完（脚本睡 3 秒）
    process.env.EXEC_TIMEOUT_MS = "10000";
    const okPolicy = createAgentExecutionPolicy({
      workspaceId: "w", workspaceRoot, runId: "r1", stepId: "s1", agentId: "a1",
      invocationKey: "aaaaaaaaaaaa", attempt: 1, allowedScripts: ["scripts/"], networkEnabled: true,
    });
    assert.equal(okPolicy.timeoutMs, 10000, "policy 默认超时应来自 EXEC_TIMEOUT_MS");
    const apiOk = { conversationId: "conv-ok", commit: (fn) => root.commit(fn, ctx) };
    await root.commit(async (tx) => {
      const doc = await tx.doc(PolicyDoc, root.id);
      doc.policies["conv-ok"] = JSON.parse(JSON.stringify({ ...okPolicy, conversationId: "conv-ok" }));
    }, ctx);
    const runScript = SubagentAgentTools.tools.find((t) => t.name === "run_allowed_script");
    const okResult = await runScript.execute({ path: "scripts/wait.mjs" }, apiOk, ctx);
    assert.match(okResult.output[0].text, /退出码 0/);
    assert.match(okResult.output[0].text, /done/);

    // 配置成 800 毫秒：长任务超时中止，不误报成功
    process.env.EXEC_TIMEOUT_MS = "800";
    const shortPolicy = createAgentExecutionPolicy({
      workspaceId: "w", workspaceRoot, runId: "r2", stepId: "s2", agentId: "a2",
      invocationKey: "bbbbbbbbbbbb", attempt: 1, allowedScripts: ["scripts/"], networkEnabled: true,
    });
    assert.equal(shortPolicy.timeoutMs, 800);
    const apiShort = { conversationId: "conv-short", commit: (fn) => root.commit(fn, ctx) };
    await root.commit(async (tx) => {
      const doc = await tx.doc(PolicyDoc, root.id);
      doc.policies["conv-short"] = JSON.parse(JSON.stringify({ ...shortPolicy, conversationId: "conv-short" }));
    }, ctx);
    await assert.rejects(() => runScript.execute({ path: "scripts/wait.mjs" }, apiShort, ctx), /超时终止/);
  } finally {
    if (previous === undefined) delete process.env.EXEC_TIMEOUT_MS;
    else process.env.EXEC_TIMEOUT_MS = previous;
    await harness.close(ctx);
    await rm(dir, { recursive: true, force: true });
  }
});
