// P5.2.3-C 专项聚合 runner：把 tests/p523a/ 下各专项脚本纳入 npm test 自动化。
// 每个脚本以独立子进程运行（各自装配临时环境），退出码 0 视为通过；
// 脚本自身在依赖缺失（如 DASHSCOPE_API_KEY）时以退出码 0 输出跳过说明，此处识别为 ENV-SKIP。
// 运行命令：node --test tests/p523a/suite.test.mjs（或 npm test 全量）
import { test } from "node:test";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// [脚本, 标签, 超时ms]；顺序即依赖由轻到重
const SUITE = [
	["t01-t02-pi-ai.mjs", "T01+T02 pi-ai 层 faux 基线", 60000],
	["t03-t04-direct.mjs", "T03+T04 根/子会话 faux ToolCall（直连对照）", 120000],
	["b1-b4-contract-check.mjs", "B/C 契约检查（身份强制+实例隔离+dispatchKey 语义）", 60000],
	["t07-two-tool-rounds.mjs", "T07 子会话两轮连续 ToolCall", 120000],
	["t08-kill-resume.mjs", "T08 ToolCall 执行后强杀重启恢复", 180000],
	["t10-same-label-twice.mjs", "T10 同 Run 同 label 同文件名实例隔离", 180000],
	["t11-isolation-matrix.mjs", "T11 双 Run/跨实例/attempt 隔离矩阵", 180000],
	["t12-permission-close.mjs", "T12 权限闭环（授权/互斥/重启后真实工具调用）", 120000],
	["t16-permission-boundary.mjs", "T16 权限边界矩阵（跨Agent/跨Attempt/根替换/Windows标识）", 120000],
	["t09-crash-recovery-dispatch.mjs", "T09 派发后强杀恢复不重复派发", 180000],
	["t14-retry-crash-recovery.mjs", "T14 重试期间强杀恢复", 240000],
	["t15-finality-audit.mjs", "T15 已完成节点不重派 + 指纹变化停止恢复", 240000],
	["t05-t06-real-llm.mjs", "T05+T06 真实 LLM 根/子会话（无 KEY 自动跳过）", 300000],
	["t13-production-entry.mjs", "T13 生产入口 E2E（无 KEY 自动跳过）", 420000],
	["t17-deterministic-model-entry.mjs", "T17 run_workflow 模型入口确定性测试", 180000],
	["t18-t20-cancel-core.mjs", "T18-T20 统一取消传播（实际停止/无孤儿/不再派发）", 240000],
	["t21-script-tree.mjs", "T21 脚本超时进程树实际终止", 120000],
	["t22-t24-cancel-finality.mjs", "T22/T24 终态保护与重复取消幂等", 120000],
	["t23-cancel-kill-resume.mjs", "T23 取消中强杀重启不复活", 240000],
	["t25-attempt-isolation.mjs", "T25 重试新旧 Attempt 隔离", 240000],
	["t26-permission-no-retry.mjs", "T26 权限错误不触发重试", 180000],
	["t27-attempt-timeout-handoff.mjs", "T27 真实执行超时 Attempt 隔离", 240000],
	["t29-t31-cancel-invariants.mjs", "T29/T31 取消不变量（派发禁止+resume拒绝）", 180000],
	["t28-retry-budget.mjs", "T28 跨重启重试预算不重置", 240000],
	["t32-t36-manifest-cas.mjs", "T32-T36 Manifest CAS 与终态裁决", 240000],
	["t37-t43-ownership.mjs", "T37-T43 Owner 身份/接管/fencing", 240000],
];

for (const [script, label, timeout] of SUITE) {
	test(`P5.2.3 专项: ${label} (${script})`, { timeout }, async (t) => {
		const p = spawn(process.execPath, [join(here, script)], {
			stdio: ["ignore", "pipe", "pipe"],
			cwd: join(here, "..", ".."),
		});
		let out = "", err = "";
		p.stdout.on("data", (d) => { out += d; });
		p.stderr.on("data", (d) => { err += d; });
		const code = await new Promise((resolve) => p.on("close", resolve));
		const output = out + err;
		if (code === 0) {
			if (/未设置.*跳过|跳过 C3|跳过 T05/.test(output)) {
				t.skip(`环境依赖缺失，脚本自跳过（ENV-SKIP）`);
			}
			return; // 通过
		}
		throw new Error(`专项脚本退出码 ${code}\n[stdout 尾部]\n${output.slice(-800)}`);
	});
}
