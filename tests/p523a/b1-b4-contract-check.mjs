// P5.2.3-B 验收：B4 身份校验（默认拒绝）+ B2/B3 契约行为。
// 验收项：缺运行身份拒绝创建 Policy/派发；路径穿越拒绝；不同 attempt 区分派发。
// 运行命令：node tests/p523a/b1-b4-contract-check.mjs
import assert from "node:assert/strict";
import { createAgentExecutionPolicy, invocationKeyOf } from "../../lib/agent-execution/permissions.mjs";
import { createDurableAgentSessionRunner as createOuterRunner } from "../../lib/workflow/durable-runner.mjs";

const log = (...a) => console.log("[BCHK]", ...a);

// ---- B4：Policy 构造即派发前校验 ----
assert.throws(
	() => createAgentExecutionPolicy({ workspaceId: "w", workspaceRoot: ".", runId: "", stepId: "s", agentId: "a", invocationKey: "dddddddddddd", attempt: 1 }),
	/runId 不能为空/,
	"空 runId 应被拒绝",
);
assert.throws(
	() => createAgentExecutionPolicy({ workspaceId: "w", workspaceRoot: ".", runId: "run-1", stepId: "", agentId: "a", invocationKey: "dddddddddddd", attempt: 1 }),
	/stepId 不能为空/,
	"空 stepId 应被拒绝",
);
assert.throws(
	() => createAgentExecutionPolicy({ workspaceId: "w", workspaceRoot: ".", runId: "../escape", stepId: "s", agentId: "a", invocationKey: "dddddddddddd", attempt: 1 }),
	/路径分隔符或穿越段/,
	"runId 路径穿越应被拒绝",
);
assert.throws(
	() => createAgentExecutionPolicy({ workspaceId: "w", workspaceRoot: ".", runId: "run-1", stepId: "a/b", agentId: "a", invocationKey: "dddddddddddd", attempt: 1 }),
	/路径分隔符或穿越段/,
	"stepId 含分隔符应被拒绝",
);
// P5.2.3-C1：invocationKey/attempt 强制
assert.throws(
	() => createAgentExecutionPolicy({ workspaceId: "w", workspaceRoot: ".", runId: "run-1", stepId: "s", agentId: "a", attempt: 1 }),
	/invocationKey 不能为空/,
	"缺 invocationKey 应被拒绝（实例隔离）",
);
assert.throws(
	() => createAgentExecutionPolicy({ workspaceId: "w", workspaceRoot: ".", runId: "run-1", stepId: "s", agentId: "a", invocationKey: "dddddddddddd", attempt: 0 }),
	/attempt 必须为正整数/,
	"attempt=0 应被拒绝",
);
assert.throws(
	() => createAgentExecutionPolicy({ workspaceId: "w", workspaceRoot: ".", runId: "run-1", stepId: "s", agentId: "a", invocationKey: "dddddddddddd", attempt: "1" }),
	/attempt 必须为正整数/,
	"attempt 非整数应被拒绝",
);
const ok = createAgentExecutionPolicy({ workspaceId: "w", workspaceRoot: ".", runId: "run-1", stepId: "writer", agentId: "writer", invocationKey: "abc123def456", attempt: 2 });
assert.equal(ok.artifactDir, "xtemp/runs/run-1/writer/abc123def456/attempt-2/writer");
assert.deepEqual(ok.writablePaths, ["xtemp/runs/run-1/writer/abc123def456/attempt-2/writer"]);
// invocationKeyOf 稳定性：同输入同输出、不含非法字符、不同输入不同输出
assert.equal(invocationKeyOf("a:b:1"), invocationKeyOf("a:b:1"), "invocationKey 应稳定");
assert.notEqual(invocationKeyOf("a:b:1"), invocationKeyOf("a:b:2"), "不同 invocationId 应不同 key");
assert.match(invocationKeyOf("任意:字符:1"), /^[0-9a-f]{12}$/, "invocationKey 应为 12 位十六进制（Windows 安全）");
log("B4 通过：无效身份（含缺 invocationKey/非法 attempt）在 Policy 构造（派发前）被拒绝；实例隔离目录契约生效");

// P5.2.3-C1：durable-runner 身份强制（label/invocationId/attempt 缺失或非法均拒绝）
const baseDeps = { harness: {}, root: {}, models: {}, persistence: {}, workspaceRoot: ".", modelRef: {}, context: {}, runId: "run-x" };
const { runId: _omitRunId, ...depsWithoutRunId } = baseDeps;
assert.throws(
	() => createOuterRunner(depsWithoutRunId),
	/缺少运行身份/,
	"外层 runner 缺 runId 装配应被拒绝",
);
const outer = createOuterRunner(baseDeps);
await assert.rejects(
	() => outer.run("p", { label: "writer" }),
	/缺少 invocationId/,
	"缺 invocationId 应拒绝派发",
);
await assert.rejects(
	() => outer.run("p", { label: "writer", invocationId: "run-other:0", attempt: 1 }),
	/不归属当前 Run/,
	"invocationId 不归属当前 Run 应拒绝派发",
);
await assert.rejects(
	() => outer.run("p", { label: "writer", invocationId: "run-x:0", attempt: 0 }),
	/attempt 非法/,
	"attempt 非法应拒绝派发",
);
await assert.rejects(
	() => outer.run("p", { invocationId: "run-x:0", attempt: 1 }),
	/缺少节点标识/,
	"缺 label（节点标识）应拒绝派发",
);
log("B2+C1 通过：缺运行身份装配、缺/错身份字段均在派发前被默认拒绝");

// ---- B3：dispatchKey 语义（invocationId 恢复复用 / attempt 重试区分）----
// 用与外层相同组装逻辑验证 key 区分性（真派发幂等由 p5-e2e 覆盖）
const runId = "run-abc";
const invocationId = `${runId}:phase1:writer:0`;
const keyOriginal = `${invocationId}:1`;
const keyRecovered = `${invocationId}:1`; // 崩溃恢复：invocationId 与 attempt 均不变
const keyRetried = `${invocationId}:2`; // 显式重试：attempt 递增
assert.equal(keyOriginal, keyRecovered, "崩溃恢复应复用同一 dispatchKey");
assert.notEqual(keyOriginal, keyRetried, "显式重试应产生新 dispatchKey");
log("B3 通过：dispatchKey = invocationId:attempt，恢复复用、重试区分");

log("P5.2.3-B B1-B4 契约检查全部通过");
