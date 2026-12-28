import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { SubagentAgentTools, setPolicyRootId, PolicyDoc } from "../lib/workflow/subagent-tools.mjs";
import { createAgentExecutionPolicy } from "../lib/agent-execution/permissions.mjs";

test("tasks 子目录权限：任务间隔离 + 全局 skills 可读（taskId 模式）", { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-tasks-perm-"));
  const workspaceRoot = join(dir, "workspace");
  await mkdir(join(workspaceRoot, "tasks", "t1"), { recursive: true });
  await mkdir(join(workspaceRoot, "tasks", "t2"), { recursive: true });
  await mkdir(join(workspaceRoot, ".opencode", "skills", "demo"), { recursive: true });
  await writeFile(join(workspaceRoot, "tasks", "t1", "own.md"), "from-t1", "utf8");
  await writeFile(join(workspaceRoot, "tasks", "t2", "secret.md"), "from-t2", "utf8");
  await writeFile(join(workspaceRoot, ".opencode", "skills", "demo", "SKILL.md"), "skill-body", "utf8");

  const models = createModels();
  const registry = createRegistry();
  registry.install(SubagentAgentTools);
  const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
  const harness = await Harness.open(storage, { models, registry }, ctx);
  harness.resume();
  const root = await harness.root(ctx);
  setPolicyRootId(root.id);

  const makePolicy = (taskId, conversationId) => {
    const policy = createAgentExecutionPolicy({ workspaceId: "w", workspaceRoot, agentId: "worker", taskId });
    assert.equal(policy.artifactDir, `tasks/${taskId}`, "taskId 模式产物目录应为 tasks/<taskId>");
    assert.ok(policy.readablePaths.includes("tasks/" + taskId), "可读前缀应包含本任务目录");
    assert.ok(policy.readablePaths.includes(".opencode/skills"), "可读前缀应包含全局 skills");
    return { ...policy, conversationId };
  };
  const api1 = { conversationId: "conv-t1", commit: (fn) => root.commit(fn, ctx) };
  const api2 = { conversationId: "conv-t2", commit: (fn) => root.commit(fn, ctx) };
  await root.commit(async (tx) => {
    const doc = await tx.doc(PolicyDoc, root.id);
    doc.policies["conv-t1"] = JSON.parse(JSON.stringify(makePolicy("t1", "conv-t1")));
    doc.policies["conv-t2"] = JSON.parse(JSON.stringify(makePolicy("t2", "conv-t2")));
  }, ctx);

  const tool = (name) => SubagentAgentTools.tools.find((t) => t.name === name);
  const writeTool = tool("write_artifact");
  const readTool = tool("read_workspace_file");

  // t1 写自己的任务目录通过
  await writeTool.execute({ path: "out.md", content: "t1-output" }, api1, ctx);
  assert.equal(await readFile(join(workspaceRoot, "tasks", "t1", "out.md"), "utf8"), "t1-output");

  // t1 读自己的文件 + 全局 skills 通过
  const own = await readTool.execute({ path: "tasks/t1/own.md" }, api1, ctx);
  assert.match(own.output[0].text, /from-t1/);
  const skill = await readTool.execute({ path: ".opencode/skills/demo/SKILL.md" }, api1, ctx);
  assert.match(skill.output[0].text, /skill-body/);

  // t1 越界：读 t2 文件、经 .. 写 t2 均拒绝
  await assert.rejects(() => readTool.execute({ path: "tasks/t2/secret.md" }, api1, ctx), /越权|授权范围/);
  await assert.rejects(() => writeTool.execute({ path: "../t2/hijack.md", content: "x" }, api1, ctx), /越出|穿越|拒绝/);
  assert.equal(await readFile(join(workspaceRoot, "tasks", "t2", "secret.md"), "utf8"), "from-t2");

  // t2 同理：可读自己、不可读 t1、不可写 t1
  const own2 = await readTool.execute({ path: "tasks/t2/secret.md" }, api2, ctx);
  assert.match(own2.output[0].text, /from-t2/);
  await assert.rejects(() => readTool.execute({ path: "tasks/t1/own.md" }, api2, ctx), /越权|授权范围/);
  await assert.rejects(() => writeTool.execute({ path: "../t1/hijack.md", content: "x" }, api2, ctx), /越出|穿越|拒绝/);
  assert.equal(await readFile(join(workspaceRoot, "tasks", "t1", "own.md"), "utf8"), "from-t1");

  await harness.close(ctx);
  await rm(dir, { recursive: true, force: true });
});
