# 子 Agent 并行接入方案评审意见：统一 Durable 执行底座（方案三）

> 本文是对 docs/子agent并行接入方案对比.md 的评审结论与选型修正。评审基于当前工程 lib/v3.mjs、lib/agent.mjs 及两个上游项目 Runtime 源码的核对。
> 最终选型：**方案三——统一 Harness + 自有适配层 + ghita Runtime + 自研 Workflow Core**，分 P0 至 P4 五阶段推进。

## 一、我的选型结论

从长期架构演进来看，我更推荐方式一：ghita 独立 Runtime 包接入。

但我不建议直接照搬文档中的方式一，而是采用一个改进方案：
升级 Pi Durable + 独立 Subagent Runtime + 自有适配层 + 持久化 Workflow 编排层。

我不太赞同原文档中「先方式二，后评估方式一」的路线。如果当前项目尚未形成大规模生产依赖，应该尽早完成底层架构升级，而不是先移植一套代码，未来再替换一次。

尤其是结合你之前的几个目标：
- 支持十几个 Skill 串联执行，持续运行数小时甚至跨天。
- 支持子 Agent 并行、命名复用和追加任务。
- 服务器重启后自动恢复。
- Workflow 脱离 Session 独立运行。
- 将底层能力封装成 Package，供其他项目复用。
- 最终形成自己的 AI 工作台。

你的目标实际上已经不只是实现子 Agent，而是构建一个可持久化的 Agent 执行平台。选型标准应该以这个目标为准。

## 二、两种方案的长期价值对比

我除了阅读子 Agent 并行接入方案对比文档，还检查了当前工程的 lib/v3.mjs、lib/agent.mjs，以及两个上游项目的 Runtime 源码。

以下评分是针对你的长期目标做出的架构判断，并非实测性能评分。

| 方案 | 评分 | 定位 |
| --- | --- | --- |
| 方式一：ghita Runtime（独立运行时，以依赖包方式接入） | 88/100 | 长期推荐 |
| 方式二：anasalqoyyum 核心移植（将核心代码移植到自己项目） | 72/100 | 过渡备选 |

评估维度与权重：

| 评估维度 | 权重 | 方式一 | 方式二 |
| --- | --- | --- | --- |
| 架构解耦 | 20% | 9.5 | 6.5 |
| 长期维护成本 | 15% | 9 | 5 |
| 跨项目复用 | 15% | 9.5 | 6.5 |
| 持久化与恢复设计 | 15% | 8 | 8 |
| Workflow 集成潜力 | 15% | 9 | 7.5 |
| 自定义与控制能力 | 10% | 8 | 9.5 |
| 当前接入成本 | 5% | 6 | 8.5 |
| 安全与隔离扩展 | 5% | 8 | 8.5 |

方式二的核心优势是当前改造成本低、代码控制权强，而方式一的核心优势是长期架构更合理、重复建设更少。

对于一个只服务当前业务的项目，我可能选择方式二。但对于你要建设的 AI 工作台基础设施，我会选择方式一。

## 三、为什么方式一更有发展潜力

### 1. 它已经具备独立 Agent Runtime 的架构形态

ghita 的实现已经将 Pi CLI 扩展与执行 Runtime 拆分开来。Runtime 不依赖具体的前端或业务宿主，可以被不同项目复用。这非常符合你一直希望实现的 Package 化能力。

未来以下几个项目都可以使用同一个子 Agent 执行层：

| 项目 | 使用场景 |
| --- | --- |
| pi-durable-bot | 后台任务、多 Agent 协作 |
| pi-agentic-workflow | 多 Skill 持久化编排 |
| MahjongRuleKB | 按功能模块并行生成规则卡 |
| 游戏生产工作流 | 策划、美术、程序、测试并行执行 |
| AIGameHot | 多游戏并行研究与分析 |

而方式二需要你自己承担 Runtime 的开发维护工作，实际上等于长期维护一个新的分支实现。

### 2. ghita 已经区分了两种非常重要的 Agent 类型

这一点是原文档没有充分展开的，但是我认为非常关键。

我在 ghita 的 service.ts 源码中确认了以下接口：

| 类型 | 特征 | 接口 | 适用场景 |
| --- | --- | --- | --- |
| Managed Agent | 命名型、可持续交互的 Agent | spawn、send、status、stop，保留上下文、追加新任务 | 长期研究助手、代码审查助手、项目协作 Agent |
| Private Agent | 一次性、请求独享的 Agent | spawnPrivate、waitForReport、cancelPrivate，独立会话、结果不回投普通聊天 | Skill 节点执行、并行子任务、批量生产工作流 |

对于你的 Skill 工作流，spawnPrivate() 甚至比命名子 Agent 更重要。

例如一个麻将规则差异分析工作流：

```text
差异结构化 Workflow
├── 读取基座和变体需求
├── 胡牌规则      ── Private Agent 独立 Skill 执行 ─┐
├── 吃碰杠规则    ── Private Agent 独立 Skill 执行 ─┼── 等待所有子任务完成
├── 结算规则      ── Private Agent 独立 Skill 执行 ─┘   （Join · 产物校验 · 失败处理）
└── 进入下一个 Skill
```

子 Agent 的报告直接返回给 Workflow，而不需要先发送给主会话，再让主 Agent 判断下一步做什么。

这正好满足你之前提出的 Workflow 脱离 Session 的要求。

## 四、原文档中我认为需要纠正的几个判断

### 1. 方式二并不一定更容易与现有 BackgroundTask 融合

原文认为：方式二与现有 BackgroundTask 同源同机制，融合自然。

这个判断有些过于乐观。

我检查了 anasalqoyyum 的 runtime.ts，它实际上也拥有自己的一套：
- Harness 初始化
- SQLite 数据库
- Agent Fleet 状态
- Anchor 任务
- Runner 任务
- Report Outbox
- 进程独占锁
- 请求去重机制
- 异常恢复机制

它和你现有的 BackgroundTask 都建立在 Pi Durable 上，但并不是同一个任务管理实现。

如果选择移植，你仍然需要解决两套 Agent 生命周期如何融合的问题，并非简单复制四个文件就结束。

### 2. 方式一不一定需要两套 Harness 并存

这是我在源码检查中发现的一个重要点。

ghita 的 index.ts 除了导出 openManagedAgentRuntime()，还导出了：

```javascript
export { ManagedAgentService }
export { SubagentTasksExtension }
export { AgentAnchor }
export { AgentReporter }
export { ManagedAgentsDoc }
```

同时，ManagedAgentService 可以接收宿主已有的 Harness 和 Root。

因此存在进一步优化的可能性：

```javascript
const registry = createRegistry();

// 现有业务扩展
registry.install(Assistant);
registry.install(ProjectSkills);
registry.install(Personal);

// 子 Agent 扩展
registry.install(SubagentTasksExtension);

// 统一 Harness
const harness = await Harness.open(
    storage,
    { models, registry },
    context
);

// 接入子 Agent Service
const subagents = new ManagedAgentService({
    harness,
    root,
    models
});
```

这是架构示意，并非已经验证可直接运行的代码。

我更倾向于先验证这种接入方式，而不是直接再创建一个 agents.sqlite 和一套 Harness。

如果能够实现，则可以让现有 Agent、BackgroundTask、WorkflowTask、SubagentTask 共享一套持久化任务基础设施。

### 3. ghita 并没有天然解决所有 Workflow 恢复问题

这是方式一目前一个值得重点关注的缺陷。

我检查了 spawnPrivate()、spawn() 和 send() 的实现，发现它们在服务内部生成随机 ID。

对于普通聊天来说没什么问题，但对于持久化工作流来说，存在以下风险：

1. Workflow 调用 spawnPrivate()。
2. 子 Agent 已成功创建并开始执行。
3. Workflow 还没有保存返回的任务 ID。
4. 服务器突然崩溃。
5. Workflow 恢复后再次调用 spawnPrivate()。
6. 创建了第二个执行相同工作的子 Agent。

崩溃恢复中的重复派发问题。

在这一点上，方式二的实现反而有值得借鉴的地方，它允许宿主传入 requestId，并保存请求和任务的对应关系来避免重复派发。

因此，方式一不是完全照搬，而是需要补齐工作流级别的幂等派发机制。

建议使用稳定的派发键：

```text
dispatchKey = workflowRunId : stepId : partitionId : attempt
```

同时确保派发记录和子任务创建具有原子语义，不能仅仅在 spawn() 外面加一个普通的缓存判断。

### 4. 不建议把 1.1.0 长期保留作为技术前提

当前 package.json 锁定了以下依赖：

```json
{
  "@earendil-works/chord": "1.1.0",
  "@earendil-works/pi-ai": "1.1.0",
  "@earendil-works/pi-durable": "1.1.0"
}
```

ghita Runtime 要求这三个依赖都升级到兼容的 1.5.2 以上版本。

因此不是单独升级一个 pi-durable 包，而是一次运行时依赖组升级。

另外，当前 ghita 的 Runtime 源码明确拒绝旧版 managed-agent v1 状态文档，并且没有提供相应的数据迁移机制。这说明即使选择上游实现，也不能假设未来升级都天然向后兼容。

需要在你自己的执行层中保留版本适配及迁移测试。

## 五、我建议的第三种方案：统一 Durable 执行底座

我认为最适合你的是在方式一的基础上进一步改进，形成方案三：统一 Harness + ManagedAgentService + 自研 Workflow Core。

```text
┌─────────────────────────────────────┐
│ 自有编排（Workflow Core）             │
├─────────────────────────────────────┤
│ 自有适配（Execution Adapter）         │
├─────────────────────────────────────┤
│ Agent 运行时（ghita Runtime）         │
├─────────────────────────────────────┤
│ 持久化底座（Pi Durable Harness）      │
└─────────────────────────────────────┘
```

这个架构最重要的是明确每一层的所有权。

| 层级 | 负责内容 | 实现方式 |
| --- | --- | --- |
| Workflow Core | Skill 顺序、并行、分支、循环、条件、Join | 自己维护 |
| Execution Adapter | 统一执行接口、任务去重、权限、产物、预算 | 自己维护 |
| Agent Runtime | 创建 Agent、发送消息、等待结果、管理上下文 | 优先复用 ghita |
| Durable Harness | 检查点、持久化任务、底层调度、断点恢复 | 复用 Pi Durable |
| Workspace | 文件产物、中间状态、项目隔离 | 自己维护 |

这个设计还有一个好处：未来你即使不使用 ghita，甚至不再使用 Pi Durable，也可以通过适配层逐步替换，而不需要重写所有业务 Workflow。

## 六、建议封装的 Package

结合你之前在 pi-agentic-workflow 中的 Package 化思路，我建议最终采用类似的目录结构：

```text
packages/
├── agent-execution-core/
│   ├── types.ts
│   ├── runtime.ts
│   ├── task.ts
│   └── policy.ts
│
├── durable-agent-adapter/
│   ├── runtime.ts
│   ├── subagents.ts
│   ├── dispatch.ts
│   ├── recovery.ts
│   └── reports.ts
│
├── workflow-core/
│   ├── graph.ts
│   ├── engine.ts
│   ├── skill-runner.ts
│   └── parallel.ts
│
└── workspace-core/
    ├── isolation.ts
    ├── artifacts.ts
    └── permissions.ts
```

第一版先把逻辑边界建立起来即可，不一定马上拆成四个独立 npm 包。

统一的 Agent 执行接口可以设计成：

```typescript
interface AgentRuntime {
    spawn(
        request: AgentRequest
    ): Promise<AgentHandle>;

    send(
        agentId: string,
        request: AgentRequest
    ): Promise<TaskHandle>;

    wait(
        taskId: string
    ): Promise<AgentResult>;

    cancel(taskId: string): Promise<void>;

    getStatus(
        taskId: string
    ): Promise<TaskStatus>;
}
```

以后 Workflow Core 只调用这个接口，而不直接依赖 ghita 的具体 API。

## 七、推荐落地路线

我建议不要先移植方式二，再升级方式一。而是分下面五个阶段推进。

| 阶段 | 内容 |
| --- | --- |
| P0：Pi Durable 升级兼容性验证（前置闸门） | 在独立分支、使用数据库副本执行：升级 Durable、Pi AI、Chord 依赖组；核对 Tool、Task、Harness API；验证历史会话与未完成任务恢复；建立数据库备份及回滚机制 |
| P1：统一 Harness 接入 POC | 验证 ManagedAgentService 直接接入；验证命名 Agent 和 Private Agent；接入 ProjectSkills 受限工具集；确保不会意外启用默认 CodingTools |
| P2：完善 Durable Agent Adapter | 原子化派发与幂等恢复；报告去重和结果标准化；取消传播、任务超时、并发限制；Worker 与 Workspace 权限绑定 |
| P3：Workflow Core 集成 | Skill 串行；多 Agent 并行；Fan-out 与 Fan-in；失败重试与产物校验；持久化人工确认节点 |
| P4：现有业务迁移与收敛 | 接入差异结构化工作流；将 delegate_background 改为兼容入口；旧任务执行完成后退出旧机制；Web 任务中心统一展示 |

必须通过的核心验收（持久化验收清单）：

1. 三个子 Agent 可以真实并行执行
2. 创建子 Agent 后立即崩溃，恢复时不重复创建
3. 子 Agent 完成后、父任务 Join 前崩溃，可以恢复
4. 三个子任务中一个失败，其余两个不受影响
5. 命名 Agent 可以追加任务并保留上下文
6. Private Agent 的结果不会污染主聊天会话
7. 取消父 Workflow 时正确停止所属子任务
8. 并行输出文件不会覆盖或污染其他任务
9. Agent 无法越权使用未授权工具
10. 连续执行十几个 Skill，跨进程重启后继续运行

## 八、最终决策

| 方案 | 建议 |
| --- | --- |
| 方式一：直接使用 ghita Runtime | 推荐 |
| 方式二：核心代码移植 | 仅作为过渡备选 |
| 方式三：统一 Harness + 自有适配层 + ghita | 最推荐 |

我会把 Pi Durable 作为自己的持久化执行底座，ghita 作为子 Agent 管理组件，Workflow Core 作为自己的核心架构资产。

子 Agent 如何创建、如何保存会话、如何等待报告，并不是你最需要重复研发的部分。

你真正值得投入时间的部分是：
- Skill 如何标准化。
- Skill 如何组合成 Workflow。
- Workflow 如何持久化运行。
- 多 Agent 如何协作生产。
- 产物如何管理和验证。
- 整套能力如何跨业务复用。

这些才是未来你的 AI 工作台与普通 Agent 助手之间的核心差异。

## 引用说明

1. 本工程源码：lib/v3.mjs（BackgroundTask 机制）、lib/agent.mjs（openAgent 装配）、package.json（1.1.0 依赖组锁定）
2. 上游源码核对：thirdparties/durable-subagents-pi-extension（ghita，service.ts 的 Managed 与 Private Agent 接口、index.ts 的导出清单、Runtime 对 v1 状态文档的拒绝）、thirdparties/pi-durable-subagents（anasalqoyyum，runtime.ts 的 Fleet 与 Outbox 机制、requestId 幂等派发）
3. 前置文档：docs/子agent并行接入方案对比.md（本文评审的对象）、docs/长任务多技能编排可行性分析.md、docs/持久任务检查点机制详解.md
4. 验证边界声明：本次评审核对了当前工程及两个上游项目的相关源码，但没有实际运行 1.5.2 升级测试或统一 Harness 的 POC，因此方案三的接入兼容性仍需验证。如果 P1 验证失败，可以退回方式一的独立 Runtime 接入模式，不必立即走核心代码移植路线。
