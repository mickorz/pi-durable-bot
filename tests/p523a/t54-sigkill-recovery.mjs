// P5.5-M3 强杀恢复 最终验收（真实 SIGKILL 版）：
// ①start 子进程启动真实 Workflow → 轮询到研究节点完成 + 撰写节点运行中
// ②taskkill /T /F 外部强杀（必须确认进程实际终止，否则测试失败）
// ③resume 子进程重启 openAgent（原 SQLite/工作区）→ 自动恢复 → article.md 交付
// 硬断言：run completed、article.md 有实质内容、原始 taskId 不变（不新建 WorkTask）、
//          研究节点 generation 条目集合不变（journal 重放不重跑）、撰写节点恢复后继续执行。
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, execSync } from "node:child_process";

const log = (...a) => console.log("[T54]", ...a);
const dir = await mkdtemp(path.join(tmpdir(), "t54-"));
const dbFile = path.join(dir, "data", "agent.sqlite").split("/").join("\\");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function queryDb(sql) {
	const db = new DatabaseSync(dbFile, { readOnly: true });
	try { return db.prepare(sql).all(); } finally { db.close(); }
}

// ---- 阶段① start：启动 Workflow ----
const startP = spawn(process.execPath, ["tests/p523a/t54-worker.mjs", "start", dir], { stdio: ["ignore", "pipe", "pipe"] });
startP.stderr.on("data", () => { });
const runId = await new Promise((resolve) => {
	const handler = (d) => {
		const m = d.toString().match(/T54RUNID:(run-[a-z0-9-]+)/);
		if (m) { startP.stdout.removeListener("data", handler); resolve(m[1]); }
	};
	startP.stdout.on("data", handler);
	setTimeout(() => resolve(null), 30000);
});
assert.ok(runId, "start 阶段应输出 runId");
log("runId =", runId);

// 等待研究节点完成（step#1 terminal）+ 撰写节点运行中（step#2 存在且非 terminal），并记录强杀前快照
const killDeadline = Date.now() + 120000;
let snapSteps = null;
let snapGens = null;
let researchCid = null;
while (Date.now() < killDeadline) {
	try {
		const steps = queryDb("SELECT id, conversation_id, status, record FROM tasks WHERE kind = 'app.workflow.step' ORDER BY id");
		if (steps.length >= 2 && steps[0].status === "terminal" && steps[1].status !== "terminal") {
			snapSteps = steps.map((r) => ({ id: r.id, cid: r.conversation_id }));
			snapGens = queryDb("SELECT id, conversation_id FROM tasks WHERE kind = 'pi.generation' ORDER BY id")
				.map((r) => ({ id: r.id, cid: r.conversation_id }));
			// 研究节点会话 = 最早 generation 条目所属会话（研究先派发，其模型调用最早）
			researchCid = snapGens[0]?.cid ?? null;
			break;
		}
	} catch { /* 恢复阶段 WAL 锁重试 */ }
	await sleep(300);
}
assert.ok(snapSteps, "强杀前应观察到研究节点完成 + 撰写节点运行中");
log("强杀前快照: steps =", JSON.stringify(snapSteps), "gens =", snapGens.length, "研究会话 cid =", researchCid);

// ---- 阶段② 强杀：必须确认进程实际终止，否则测试失败 ----
try {
	execSync(`taskkill /pid ${startP.pid} /T /F`, { stdio: "pipe" });
} catch (e) {
	assert.fail(`强杀失败，旧进程未确认终止: ${String(e).slice(0, 200)}`);
}
log("SIGKILL 强杀完成（研究节点已持久化 completed、撰写节点中断）");

// ---- 阶段③ resume：重启 openAgent（原 SQLite/工作区）→ 自动恢复 ----
const resumeP = spawn(process.execPath, ["tests/p523a/t54-worker.mjs", "resume", dir, runId], { stdio: ["ignore", "pipe", "pipe"] });
let resumeOut = "";
resumeP.stdout.on("data", (d) => { resumeOut += d; });
resumeP.stderr.on("data", (d) => { resumeOut += d; });
const resumeResult = await new Promise((resolve) => {
	resumeP.on("close", (code) => resolve({ code, out: resumeOut }));
});

const resultLine = resumeResult.out.split("\n").find((l) => l.startsWith("T54RESULT:"));
if (!resultLine) {
	log("resume 未输出结果。stdout=", resumeResult.out.slice(0, 400));
	process.exit(1);
}
const result = JSON.parse(resultLine.slice("T54RESULT:".length));

// ---- 硬断言 ----
// ①run 终态与产物
assert.equal(result.status, "completed", `恢复后 run 应 completed，实际:${result.status}`);
assert.ok(result.articleContent.length > 30, "文章应有实质内容");

// ②WorkTask 数量与原始 taskId：恢复复用原任务，不新建
assert.equal(result.workTaskOutcomes.length, 2, `应恰好 2 个 WorkTask，实际:${result.workTaskOutcomes.length}`);
assert.ok(result.workTaskOutcomes.every((s) => s === "completed"), "所有 WorkTask 应 completed");
const idsBefore = snapSteps.map((s) => s.id).sort().join(",");
const idsAfter = result.stepsAfter.map((s) => s.id).sort().join(",");
assert.equal(idsAfter, idsBefore, `原始 taskId 应不变（不新建任务），强杀前:${idsBefore} 恢复后:${idsAfter}`);

// ③研究节点不重跑：其会话的 generation 条目集合在恢复后不变（journal 重放，不新增模型调用），
//    且恢复后所有新增 generation 均不属于研究节点会话
const snapGenIds = new Set(snapGens.map((g) => g.id));
const gensAfterResearch = result.gensAfter.filter((g) => g.cid === researchCid);
const gensBeforeResearch = snapGens.filter((g) => g.cid === researchCid);
assert.equal(
	gensAfterResearch.length, gensBeforeResearch.length,
	`研究节点 generation 条目数应不变（不重跑），强杀前:${gensBeforeResearch.length} 恢复后:${gensAfterResearch.length}`,
);
const newGens = result.gensAfter.filter((g) => !snapGenIds.has(g.id));
assert.ok(
	newGens.every((g) => g.cid !== researchCid),
	`恢复后新增的模型调用不应属于研究节点（不重跑），新增:${JSON.stringify(newGens)}`,
);

// ④撰写节点恢复后继续执行：存在恢复后新增的模型调用（恢复 ≠ 空转）
assert.ok(newGens.length >= 1, `撰写节点恢复后应有新增模型调用，快照:${snapGens.length} 恢复后:${result.gensAfter.length}`);

log("T54 通过：SIGKILL 强杀 → 确认终止 → 重启自动恢复 → 原始 taskId 不变 → 研究节点不重跑 → article.md 交付");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
