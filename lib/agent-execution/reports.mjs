// P2 报告语义：等待子 Agent 报告（超时控制）、三层成功语义判定、报告去重消费。
// 评审 v1.1 §04：ghita Reporter 的 completed 不等于 Skill 成功；Adapter 必须校验产物。
import { EXECUTION_CONSTANTS } from "./types.mjs";

/**
 * 等待 Private 子 Agent 报告，带超时与轮询。
 * @param {import("@ghita-m/pi-durable-subagents").ManagedAgentService} service
 * @param {import("@ghita-m/pi-durable-subagents").PrivateAgentRequest} privateRequest
 * @param {number} timeoutMs
 * @returns {Promise<{ ok: boolean, report?: object, timedOut?: boolean }>} ok=false 表示超时或无报告
 */
export async function waitForReportWithTimeout(service, privateRequest, timeoutMs) {
	let timedOut = false;
	const timeout = new Promise((done) => setTimeout(() => { timedOut = true; done(); }, timeoutMs));
	const wait = service.waitForReport(privateRequest).then((report) => ({ report }));
	const settled = await Promise.race([wait, timeout.then(() => ({ report: undefined }))]);
	return { ok: !timedOut && settled.report !== undefined, report: settled.report, timedOut };
}

/**
 * 三层成功语义的第 2 层判定：Agent 报告成功后，校验预期产物是否存在且非空。
 * （第 3 层「节点成功」由 WorkflowPersistence.transitionRun 提交保证，不在本模块。）
 * @param {{ artifactDir: string }} policy
 * @param {string[]} expectedArtifacts  预期产物相对路径（相对策略产物目录）
 * @param {(relPath: string) => Promise<string | null>} readArtifact  读取产物的函数（不存在返回 null）
 * @returns {Promise<{ ok: boolean, missing: string[], empty: string[] }>}
 */
export async function validateArtifacts(policy, expectedArtifacts, readArtifact) {
	const missing = [];
	const empty = [];
	for (const rel of expectedArtifacts) {
		const full = `${policy.artifactDir}/${rel}`;
		const text = await readArtifact(full);
		if (text === null) missing.push(full);
		else if (String(text).trim() === "") empty.push(full);
	}
	return { ok: missing.length === 0 && empty.length === 0, missing, empty };
}

/**
 * 轮询命名 Agent 的 pendingReports（命名型无 waitForReport，用轮询）。
 * @returns {Promise<object[]>} 新收到的报告
 */
export async function pollPendingReports(service, maxRounds = EXECUTION_CONSTANTS.POLL_MAX_ROUNDS) {
	const collected = [];
	for (let round = 0; round < maxRounds; round += 1) {
		const pending = await service.pendingReports();
		for (const report of pending) {
			collected.push(report);
			await service.markReportDelivered(report.id);
		}
		if (collected.length > 0) return collected;
		await new Promise((done) => setTimeout(done, EXECUTION_CONSTANTS.POLL_INTERVAL_MS));
	}
	return collected;
}
