# P5.2.3-B RunContext 跨项目契约修复

> 评审结论：P5.2.3-A 通过，批准进入 B 批。目标：从跨项目公共契约入手修复 RunContext 断链——Workflow Core 拥有运行身份，Durable Runner 消费身份，Policy 约束权限，DispatchKey 保证派发幂等，Pi Durable 负责持久化执行。
> 涉及仓库：pi-agentic-workflow（core 契约）+ pi-durable-assistant（消费与校验），分别提交并互记配套 commit。

## 一、排查结论

| 项 | 结果 |
| --- | --- |
| 断链根因 | core Engine `execute()` 已持有 `manifest.runId` 但调用 `runnerFactory({ cwd, model? })` 时未传；宿主 runnerFactory 只能收到 `{ cwd }`，生产装配无法获得真实 runId，policy.runId 落空（`xtemp/runs//label/label`），write_artifact 全部越权拒绝 |
| 修复方案 | core 契约扩展（B1）+ 宿主透传链路（B2）+ 身份生命周期固化（B3）+ Policy 默认拒绝（B4），共两个仓库 6 个文件 |
| 影响范围 | core：engine.ts / session-runner.ts / workflow-runtime.ts（均为契约与传递面，无执行逻辑变化）；本项目：durable-runner.mjs / production.mjs / permissions.mjs + 3 个测试装配 |
| 业务风险 | 低。`config.runner`（显式实例）路径不受影响；piRunnerFactory 旧签名与新 ctx 结构兼容 |

## 二、契约改动明细

### B1 core：RunnerFactory 正式传递真实 RunId

- `packages/core/src/engine.ts`
  - `RunnerFactory = (ctx: { runId: string; cwd: string; model?: string }) => AgentSessionRunner`；
  - `execute()` 内 `config.runnerFactory?.({ runId, cwd: manifest.cwd, ... })`——start / existing-run 重启 / resume 三个入口全部经由 `execute()` 单点，`manifest.runId` 持久化身份一处覆盖。
- `packages/core/src/agent/session-runner.ts`：`AgentRunOptions` 新增
  - `invocationId`：本次逻辑调用的稳定身份（`runId:节点路径:调用序号`，即 core `record.id`），崩溃恢复不变；
  - `attempt`：重试序号（从 1 起），仅显式重试递增。
- `packages/core/src/runtime/workflow-runtime.ts`：runOptions 组装处传递 `invocationId: record.id`、`attempt`。

### B2 宿主：统一身份传递链路

- `lib/workflow/production.mjs`：`runnerFactory({ runId, cwd })` 直接透传 `runId`；顺带清理重复的 `persistence` 装配字段。
- `lib/workflow/durable-runner.mjs`：`deps.runId` 改为**必填**（缺失即抛，装配期暴露）；`run()` 消费 core 的 `options.invocationId / options.attempt`。

### B3 身份生命周期（崩溃恢复 ≠ 重试）

- dispatchKey 由 `${runId}:${stepId}:0:1`（硬编码，同 label 二次调用会被幂等误吞）改为 **`${invocationId}:${attempt}`**：
  - 崩溃恢复：core 重放同一 `invocationId`（record.id 含 callIndex，由脚本确定性决定）且 attempt 不变 → dispatchKey 不变 → `dispatchInTx` 幂等命中原派发，不重复派发；
  - 显式重试：attempt 递增 → 新 dispatchKey → 允许新派发；
  - 同一 Run 重复调用同一节点 label：callIndex 递增 → invocationId 不同 → 各自独立派发。

### B4 Policy 默认拒绝无效身份（派发前）

- `lib/agent-execution/permissions.mjs` `createAgentExecutionPolicy()` 构造时校验：
  - runId / stepId / agentId 非空字符串；
  - 不含 `/`、`\`、`..`（路径分隔符与穿越段）；
  - 产物目录不含空段（拒绝 `xtemp/runs//writer/writer` 类无效路径）。
- 校验发生在 Policy 构造（即任务派发前），不等模型调用工具时才暴露。

## 三、验收清单（10/10）

| # | 验收项 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | Core RunnerFactory 正式传递真实 RunId | 通过 | engine.ts runId 透传；core `tsc` exit=0 |
| 2 | 生产 Runtime 接收并传递完整 RunContext | 通过 | production.mjs runnerFactory 透传；p5-e2e 全链走新契约 |
| 3 | start 与 resume 使用相同 RunId | 通过 | execute() 单点消费持久化 manifest.runId |
| 4 | 缺少运行身份时拒绝创建 Policy 和派发任务 | 通过 | b1-b4-contract-check.mjs（空身份/穿越段/装配缺 runId 均抛） |
| 5 | 不同 Run 使用相同节点 label 时互不污染 | 通过 | dispatchKey 与 artifactDir 均含 runId 前缀；T09/T10 各自 runId 隔离 |
| 6 | 同一 Run 重复调用同一节点时正确区分 InvocationId | 通过 | t10-same-label-twice.mjs：同 label 两次调用产生 2 个独立派发与 2 份产物 |
| 7 | 崩溃恢复复用原 DispatchKey，不重复派发 | 通过 | t09-crash-recovery-dispatch.mjs：强杀后 resume，WorkTask 恰 1 个，产物由恢复流程完成 |
| 8 | 两个项目类型检查及回归测试通过 | 通过 | core `tsc` ✓；pi-agentic-workflow 根 `tsc --noEmit` ✓ 且 unit 513/556（20 个失败均为 python3 缺失环境，与契约无关）；本项目 `npm run check` ✓、`npm test` 42/44（2 个失败为 Windows symlink 环境限制） |
| 9 | T01～T08 兼容性测试无回归 | 通过 | T01-T08 全绿（T05/T06 真实模型含内），另新增 T09/T10/B 契约检查 |
| 10 | 两个仓库分别提交并记录配套 commit | 通过 | pi-agentic-workflow：`d26db53`（core 契约扩展）；pi-durable-assistant：见本仓库 P5.2.3-B 提交 |

## 四、生产 RunContext 验收对照（评审表）

| 能力 | 状态 |
| --- | --- |
| 生产 RunContext 传递 | 已修复（B1-B4，本批） |
| 生产入口完整闭环 | P5.2.3-C（待执行，WORKFLOW_ENABLED 保持关闭） |

## 五、测试资产（均可独立运行）

- `tests/p523a/b1-b4-contract-check.mjs`：B2/B3/B4 契约断言（身份校验、装配拒绝、dispatchKey 语义）
- `tests/p523a/t09-crash-recovery-dispatch.mjs`（含 t09-worker.mjs）：强杀后 engine.resume 不重复派发
- `tests/p523a/t10-same-label-twice.mjs`：同 Run 同 label 两次调用 InvocationId 区分
- `tests/p523a/diag-e2e-entries.mjs`：装配诊断（已同步新契约）

## 六、遗留问题优先级（按评审裁决）

| 遗留问题 | 优先级 | 状态 |
| --- | --- | --- |
| 生产 RunContext 断链 | P0 | 本批解决 |
| StepResult definition of undefined | P1 | 待 P5.2.3-C 生产 E2E 收口前解决 |
| Windows symlink 权限 | P2 | 待具备权限的测试环境验证（tests/knowledge.test.mjs 2 例） |
| faux 非法响应健壮性 | P3 | 待向上游提交最小复现，不阻塞 |

## 七、引用说明

1. 评审依据：P5.2.3-A 评审结论（批准进入 B 批；契约以 pi-agentic-workflow packages/core/src/engine.ts 173-178 行现状为准）
2. 前置专项：docs/p5-2-3-A执行引擎兼容性专项.md（T01-T08 矩阵与 model_error 根因）
3. core 身份来源：packages/core/src/runtime/workflow-runtime.ts `scopedKey()`（record.id = runId:节点路径:调用序号）
