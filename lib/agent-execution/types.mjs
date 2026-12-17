// P2 Durable Agent Adapter：类型与策略契约（JSDoc 约定，逻辑边界见评审 v1.1 第 02 条）。

/**
 * Agent 执行策略（评审 v1.1 §02：每个 Agent 独立执行策略）。
 * @typedef {Object} AgentExecutionPolicy
 * @property {string} workspaceId   工作区标识（WORKSPACE_ROOT）
 * @property {string} runId         Workflow 运行实例
 * @property {string} stepId        步骤标识
 * @property {string} agentId       子 Agent 标识（隔离产物目录的最后一段）
 * @property {string[]} readablePaths   相对 WORKSPACE_ROOT 的可读前缀
 * @property {string[]} writablePaths   相对 WORKSPACE_ROOT 的可写前缀（默认仅本任务产物目录）
 * @property {string[]} allowedTools    允许的工具名（子 Agent 工具面）
 * @property {string[]} allowedScripts  允许执行的脚本前缀（白名单；与脚本写权限互斥）
 * @property {boolean} networkEnabled  是否允许网络（false：脚本工具拒绝执行声明了网络访问的脚本）
 * @property {number} timeoutMs       子 Agent 执行超时
 */

/**
 * 统一派发请求。
 * @typedef {Object} AgentDispatchRequest
 * @property {string} dispatchKey  幂等键：workflowRunId:stepId:partitionId:attempt
 * @property {string} message      子 Agent 任务说明
 * @property {AgentExecutionPolicy} policy  执行策略
 */

/**
 * 统一任务句柄。
 * @typedef {Object} TaskHandle
 * @property {string} taskId          pi-durable 任务 ID
 * @property {string} conversationId  子 Agent 会话 ID
 * @property {boolean} duplicate      是否命中已有派发记录
 */

/**
 * 三层成功语义（评审 v1.1 §04）：
 * 1. Agent 执行成功：子 Agent 返回报告（waitForReport 完成）
 * 2. Skill 执行成功：预期产物存在且通过校验（validateArtifacts 通过）
 * 3. Workflow 节点成功：产物与节点最终状态已持久化提交（由 WorkflowPersistence.transitionRun 保证）
 */

export const EXECUTION_CONSTANTS = {
	/** 产物目录根（相对 WORKSPACE_ROOT） */
	RUNS_ROOT: "xtemp/runs",
	/** 子 Agent 报告轮询间隔 */
	POLL_INTERVAL_MS: 250,
	/** 报告轮询默认上限（超时由 policy.timeoutMs 控制） */
	POLL_MAX_ROUNDS: 1200,
};
