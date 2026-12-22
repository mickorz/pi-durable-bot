// @pi-durable-bot/durable-workflow 公共入口：宿主装配与深度接入消费者所需的稳定面。
// I0 审计结论：agent-execution 与 workflow 双向耦合（6 条 import 边），拆两包需反转已验收
// 逻辑，故单包承载执行层 + 工作流层；未来出现"只要执行不要工作流"的真实消费者再拆
// （ponytail: 单包为最小边界，拆分留待真实需求驱动）。
export * from "./workflow/production.mjs";
export * from "./workflow/durable-persistence.mjs";
export * from "./workflow/subagent-tools.mjs";
export * from "./agent-execution/work-task.mjs";
export * from "./agent-execution/permissions.mjs";
export * from "./agent-execution/policy.mjs";
export * from "./agent-execution/dispatch.mjs";
export * from "./agent-execution/runner.mjs";
export * from "./project-skills.mjs";
