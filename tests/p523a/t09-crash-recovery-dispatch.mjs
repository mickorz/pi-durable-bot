// P5.2.3-B 验收 T09：崩溃恢复复用原 DispatchKey，不重复派发（父进程编排）。
// 流程：start 子进程（WorkTask 派发落库后强杀）-> resume 子进程（engine.resume 同一 runId）。
// 硬断言：run completed、WorkTask 恰 1 个（不重复派发）、产物真实写入、faux 工具调用被恢复流程正确续跑。
// 运行命令：node tests/p523a/t09-crash-recovery-dispatch.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const log = (...a) => console.log("[T09]", ...a);
const dir = await mkdtemp(join(tmpdir(), "t09-"));

function runWorker(phase, extraArgs = []) {
	return new Promise((resolve) => {
		const p = spawn(process.execPath, ["tests/p523a/t09-worker.mjs", phase, dir, ...extraArgs], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		p.stdout.on("data", (d) => { out += d; });
		p.stderr.on("data", (d) => { out += d; });
		p.on("close", (code) => resolve({ code, out }));
	});
}

const r1 = await runWorker("start");
const runId = (r1.out.match(/runId = (run-[a-z0-9]+)/) || [])[1];
assert.equal(r1.code, 1, "start 阶段应强杀退出（exit 1），stdout=" + r1.out.slice(0, 300));
assert.ok(runId, "应拿到 runId");
log("start 阶段强杀完成，runId =", runId);

const r2 = await runWorker("resume", [runId]);
const resultLine = r2.out.split("\n").find((l) => l.startsWith("T09RESULT:"));
assert.ok(resultLine, "resume 阶段应输出结果 JSON，stdout=" + r2.out.slice(0, 400));
const result = JSON.parse(resultLine.slice("T09RESULT:".length));
log("resume 结果:", JSON.stringify(result));

// 硬断言
assert.equal(result.status, "completed", "崩溃恢复后 run 应 completed");
assert.equal(result.workTasks, 1, "WorkTask 应恰 1 个（恢复不重复派发）");
assert.equal(result.probe, "durable-ok", "产物应由恢复流程真实写入");
log("T09 通过：崩溃恢复复用原 DispatchKey，不重复派发，产物由恢复流程完成");

await rm(dir, { recursive: true, force: true }).catch(() => { });
