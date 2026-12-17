# P0.0 跨项目能力复用审计：pi-agentic-workflow

> 对应 v1.1 评审意见第 03 条与「建议修订后的实施流程」中的 P0.0 任务。评审时远程读取 packages/durable-bridge 返回 404；本审计以本地工程 E:\WorkProjects\pi-agentic-workflow 的实际代码为准（用户提供路径并确认 packages 内含 core 等包）。
> 审计结论：**P3 不再自研 Workflow Core，改为复用 @pi-agentic-workflow/core；本工程只实现 Durable 侧适配器（P2 的 Durable Agent Adapter 即适配器本体）。**

## 一、工程概况（实测）

| 项 | 事实 |
| --- | --- |
| 工程 | E:\WorkProjects\pi-agentic-workflow，npm workspaces（packages/*） |
| 定位 | 「Dynamic agentic workflow CLI runtime for the Pi coding agent: orchestrate isolated subagent sessions from a JS workflow script」 |
| Node 要求 | >=22 |
| 相关包 | packages/core（@pi-agentic-workflow/core，Workflow 执行内核）、packages/pi-adapter（Pi 对接适配器）、另有 channel、pm-service、storage-jsonl、web-server 等业务与设施包 |

## 二、core 包能力盘点（对 P3 的覆盖度）

core 自述：「Workflow execution kernel: DSL primitives, scheduler, injection seams (AgentSessionRunner / CommandExecutor / WorkflowPersistence), checkpoint, events. **Host-agnostic — no Pi SDK, no command-execution default, no persistence implementation.**」

### 2.1 已实现能力 vs P3 原计划

| P3 原计划模块 | core 对应物 | 覆盖情况 |
| --- | --- | --- |
| graph.mjs（Workflow 定义） | DSL primitives + runtime/vm.ts（脚本解析）+ node-contract.ts（节点契约） | 已覆盖，DSL 脚本形态 |
| engine.mjs（WorkflowTask 状态机） | engine.ts WorkflowEngine：启停 run、事件订阅（AsyncIterable，可映射 SSE）、审批 checkpoint（respondToCheckpoint）、历史查询 | 已覆盖且更完整 |
| skill-runner.mjs | agent/session-runner.ts：`AgentSessionRunner.run(prompt, options) → AgentExecutionResult` | 缝合点已定义，**宿主注入实现**（正是 P2 要写的适配器） |
| parallel.mjs（并行与 Join） | runtime/semaphore.ts（并发信号量）、workflow-runtime.ts | 已覆盖 |
| artifacts.mjs（产物校验） | runtime/validation/ 目录 | 已覆盖（校验语义需对照产物路径约定适配） |
| Run Manifest 与版本冻结（评审 05） | persistence/run-store.ts：hashContent、hashArgs、RunManifestOnDisk | **已有雏形**（hash 与 manifest 落盘），需补 Skill 级 fingerprint 与 blocked 状态语义 |
| 审批事件持久化与重复提交防护（评审 P3 条目） | persistence-contract.ts：saveDecision、appendJournal（带 key 的幂等日志）、transitionRun（CAS 状态迁移）、claimRun（Worker 租约认领） | **已有机制**：journal key 幂等 + CAS 即评审所需 |
| 事件系统 | events/ + engine 事件缓冲上限 500 + 持久层游标续读（lastEventSequence） | 已覆盖 |

### 2.2 三个注入缝合点（本工程需要实现的全部对接面）

| 缝合点 | 接口形状 | 本工程实现方案 |
| --- | --- | --- |
| AgentSessionRunner | `run(prompt: string, options?: AgentRunOptions): Promise<AgentExecutionResult>` | 由 P2 Durable Agent Adapter 实现：内部走 dispatchKey 幂等派发 → spawnPrivate/子会话 → waitForReport → 三层成功语义判定（Agent 成功 ≠ Skill 成功）后返回 |
| CommandExecutor | 命令执行（校验脚本等） | 由本工程 run_project_script 封装实现（沿用现有白名单与超时边界） |
| WorkflowPersistence | createRun/transitionRun(CAS)/claimRun(租约)/appendJournal(幂等)/appendEvents/saveDecision/saveResult 等 | 由 pi-durable Document（defineDoc）+ SQLite 实现；事务边界由实现保证（评审 9.2 条款） |

### 2.3 依赖与兼容性

| 项 | core | pi-adapter（不直接复用，作参考） |
| --- | --- | --- |
| pi-durable | **无依赖** | 无 |
| pi-coding-agent | **无依赖**（Host-agnostic） | ^1.2.0 |
| pi-ai | **无依赖** | ^1.4.0 |
| Node | >=22 | >=22 |
| 结论 | **可被本工程直接引入**（workspace 或本地包），无需升级 pi-durable 也能先用 core（core 不碰 pi-durable） | 仅作适配器结构参考；本工程适配器基于 pi-durable 子会话而非 pi-coding-agent |

注意：core 引入本身不解决子 Agent 执行——子 Agent 执行仍按评审选型走 ghita Runtime（需 P0 升级）或过渡期 BackgroundTask。core 只负责编排与持久化语义。

## 三、对 P3 的修订决定

1. **删除 P3 原计划的 lib/workflow/ 五模块自研**，改为：
   - 引入 @pi-agentic-workflow/core（本地 workspace 引用或路径依赖，避免过早发 npm）
   - 实现 `DurableWorkflowPersistence`（WorkflowPersistence 接口 → pi-durable Document/SQLite，含 CAS 与租约语义映射）
   - 实现 `DurableAgentSessionRunner`（AgentSessionRunner 接口 → P2 adapter，含三层成功语义判定）
   - 实现 `DurableCommandExecutor`（→ run_project_script 白名单封装）
2. Workflow 定义采用 core 的 DSL 脚本形态；Skill 节点在脚本中引用 workspace 技能路径
3. 节点状态机按评审 04 条对齐 core 的 node-contract 与 transitionRun CAS；三种成功语义在 DurableAgentSessionRunner 内判定
4. Run Manifest 在 core 的 RunManifestOnDisk 基础上扩展 Skill 级 fingerprint 与 blocked 恢复语义
5. 差异结构化（1-diff 至 5-diff）作为 P4 迁移的第一个 Workflow 脚本

## 四、遗留核实项

1. packages/durable-bridge：远程 404；本地 pi-agentic-workflow 的 packages/ 下**未发现** durable-bridge 目录（本次 ls 实测：core、pi-adapter、channel、pm-service、storage-jsonl、web-server、file-watch、obsidian-extension、gzh-preview、videodigest、wx-article、content-intelligence）。评审提到的 Durable Bridge 实现应判定为「尚未落地」，其职责并入本工程 P2 适配器。
2. core 的 DSL primitives 具体语法、node-contract 的槽位定义、AgentRunOptions 字段——进入 P3 前逐个精读（本次审计覆盖结构面，未逐行核对实现）。
3. core 与 pi-durable 的持久化语义差异：core 的 journal/CAS 语义映射到 pi-durable Document 时的事务边界，需在 P2 实现时验证（评审 9.2 条款：saveDecision 与 run 状态更新同一事务边界由实现保证）。

## 引用说明

1. 本地工程：E:\WorkProjects\pi-agentic-workflow（package.json、packages/core/package.json 及 src 结构、packages/pi-adapter/package.json）
2. 关键源文件：packages/core/src/engine.ts（WorkflowEngine 公共 API）、src/agent/session-runner.ts:44（AgentSessionRunner）、src/runtime/persistence-contract.ts:72（WorkflowPersistence 全接口）、src/persistence/run-store.ts（hashContent/hashArgs/RunManifestOnDisk）、src/runtime/semaphore.ts
3. 评审依据：docs/统一执行底座实施方案评审意见-v1.1修订依据.md（第 03 条 P0.0 任务、第 05 条 Run Manifest）
