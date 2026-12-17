# 子 Agent 并行接入方案对比：durable-subagents 两种接入方式

> 回答的问题：把 workspace 技能串成长任务工作流时，子 Agent 并行执行怎么解决。已引入两个参考实现到 `thirdparties/`（ghita 版与 anasalqoyyum 版），本文对比两种接入方式的区别、优缺点与选型建议。
>
> 配套阅读：docs/长任务多技能编排可行性分析.md、docs/持久任务检查点机制详解.md。

## 一、背景

差异结构化第 3 步要求「按阶段模块并行写卡」，当前 `delegate_background` 虽可派多个后台子 Agent，但缺少命名复用与追加跟进能力。引入两个开源参考实现：

| 仓库 | 定位 | pi-durable 版本要求 |
| --- | --- | --- |
| ghita/durable-subagents-pi-extension | Pi CLI 扩展 + 独立 runtime 包（`@ghita-m/pi-durable-subagents`） | ^1.5.2 |
| anasalqoyyum/pi-durable-subagents | Pi CLI 扩展（单包） | ^1.0.0（本工程 1.1.0 在兼容范围） |

本工程现状：pi-durable 1.1.0，自建 Web 宿主（openAgent + createRegistry），全部工具按 1.1.0 API 编写（content 字段、text 辅助函数）。

类比理解：两个仓库像两套现成的中央厨房方案。ghita 版是新一代中央厨房，出品标准化，但要求把现有厨房整体翻新（升级 pi-durable）；anasalqoyyum 版与现有厨房同一代设备（pi-durable 1.x），把它的灶台拆过来装进现有厨房即可。

## 二、两种接入方式

### 方式一：ghita 独立 runtime 包接入

升级 pi-durable 至 1.5.2 以上，安装 `@ghita-m/pi-durable-subagents`，宿主只提供四样东西：

```javascript
const runtime = await openManagedAgentRuntime({
	storage: openNodeSqliteStorage("./agents.sqlite"),
	models,                                      // createModels 已有
	env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? process.cwd() }),
	rootAgent: { model: { provider, modelId } },
});
await runtime.service.spawn({ name: "stage-writer", message: "..." });
const reports = await runtime.service.pendingReports(); // 轮询报告并回投
await runtime.service.markReportDelivered(report.id);
```

### 方式二：anasalqoyyum 核心移植

不升级版本，把其核心模块移植到本工程 lib：

- 移植：state.ts（持久状态）、runtime.ts（子会话管理）、reports.ts（报告回投）、tools.ts（子 Agent 工具集，改用本工程受限工具集）
- 替换 5 个 pi-coding-agent 依赖点：ModelRegistry → createModels；getAgentDir 与 parseFrontmatter（presets 机制）→ 砍掉；ui.ts（CLI 交互）→ Web 任务中心已有；withFileMutationQueue → 简单文件互斥；extension.ts 装配 → 本工程 registry.install
- 子 Agent 工具集来自 pi-durable/tools（createReadTool 等，1.1.0 已具备），可整体替换为 ProjectSkills 受限工具集

## 三、逐维度对比

| 维度 | 方式一：runtime 包 | 方式二：核心移植 |
| --- | --- | --- |
| pi-durable 版本 | 升级至 ^1.5.2（跨 4 个 minor） | 保持 1.1.0 不动 |
| 接入成本 | 升级回归（全部工具 API 核对）+ 直接调用 runtime | 移植 4 个模块 + 5 个依赖点替换 + 融入 registry |
| 命名子 Agent | 有（spawn 按名注册） | 有（同样机制） |
| 追加跟进 | 有（send 同名 agent） | 有（steering 与 follow-up） |
| 报告回投 | pendingReports + markReportDelivered | reports.ts 同机制 |
| git worktree 隔离 | 无（取决于宿主 env） | 有（内置，并行互不踩文件） |
| 子 Agent 工具集 | 默认 CodingTools（bash 等），需换受限集 | tools.ts 直接改造为受限集 |
| 与现有 BackgroundTask 融合 | 两套子会话机制并存 | 同源同机制，易融合 |
| 后续维护 | 跟随上游 npm 更新 | 自行维护（fork 式代码） |
| 上游活跃度 | 持续演进（v2 状态、ADR 文档） | 单版本，演进不确定 |

## 四、优缺点总结

### 方式一优点

1. 架构最干净：runtime 与 Pi CLI 彻底解耦，宿主接口面小（四样东西）
2. 功能最全：命名池、follow-up、一次性私有子会话（spawnPrivate）、遥测可选、按 agent 启停扩展
3. 上游持续维护，长期吃生态红利（pi-durable 新能力跟进）

### 方式一缺点

1. 升级门槛：1.1.0 到 1.5.2 跨度大，本工程全部工具、文档、测试都要回归（content 与 output 字段、harness API 面差异明确存在）
2. 升级窗口风险：差异结构化流程正在业务运行中，升级中断成本高
3. runtime 内部较黑盒，出问题依赖上游排查
4. 默认 CodingTools 含 bash，接入时必须改造为受限工具集（有现成参考）

### 方式二优点

1. 不动依赖版本，业务流程零中断，随时可做
2. 核心代码进入本仓库，完全可控可改（Owner 姿态）
3. 与现有 BackgroundTask 同源同机制（BackgroundTask 也是持久任务拥有子会话），融合自然
4. 内置 worktree 隔离，对并行写文件场景天然友好

### 方式二缺点

1. 移植工作量中等：模块适配、5 个依赖点替换、测试补齐
2. 失去上游更新，后续 pi-durable API 演进需自行跟进
3. 作者单版本交付，长期演进不确定
4. worktree 隔离对本工程价值存疑（产物集中在 xtemp 与 knowledge，不依赖工作树隔离）

## 五、选型建议

```mermaid
flowchart TD
    A[子Agent并行需求] --> B{近期是否可以停业务升级}
    B -- 可以 --> C[方式一 runtime包 升级后直接接入]
    B -- 不可以 --> D[方式二 核心移植 保持1.1.0]
    C --> E[长期吃上游红利]
    D --> F[先落地并行能力]
    F --> G[后续评估升级换方式一]
```

**建议：先方式二，后评估方式一。**理由：

1. 升级 1.1.0 到 1.5.2 的回归风险在业务运行期不可控，方式二完全不阻塞当前差异结构化流程
2. 方式二与现有 BackgroundTask 同源，移植后是同一套心智模型
3. 升级 pi-durable 是迟早要还的债（生态在 1.5+ 演进），等业务流程稳定、需要 ghita 特有能力（Code Mode、遥测）时一次升级到位，避免两次大回归

短期落地路径不变：差异结构化第 3 步先用现有 `delegate_background` 按阶段派发并行，验证产物质量后再决定移植节奏。

## 六、引用说明

> 2026-12-17 评审更新：经源码级复核（含 ghita service.ts 与 anasalqoyyum runtime.ts），本文「先方式二后评估方式一」的路线已被修正。最终选型见 docs/子agent并行接入方案评审意见.md：方案三——统一 Harness + 自有适配层 + ghita Runtime + 自研 Workflow Core，分 P0 至 P4 五阶段推进。

1. 本仓库子模块：thirdparties/durable-subagents-pi-extension（ghita，runtime 包文档 packages/pi-durable-subagents/README.md、宿主接口 openManagedAgentRuntime 示例）、thirdparties/pi-durable-subagents（anasalqoyyum，src 结构 state/runtime/reports/tools，pi-coding-agent 耦合 5 处：configuration.ts、extension.ts、models.ts、tools.ts、ui.ts）
2. 版本事实：ghita package.json dependencies `@earendil-works/pi-durable: ^1.5.2`、Requirements 写明 Pi 1.5.2+；anasalqoyyum package.json `@earendil-works/pi-durable: ^1.0.0`、README 写明 Tested with pi 1.0.0 且 1.x 兼容更新可用
3. 本工程现状：package.json 锁定 @earendil-works/pi-durable 1.1.0；lib/agent.mjs 的 text 辅助函数注释（1.1.0 发布版字段为 content）；lib/v3.mjs 的 BackgroundTask（现有后台子 Agent 机制）
4. 本工程文档：docs/长任务多技能编排可行性分析.md、docs/持久任务检查点机制详解.md、docs/技能集成实现-project-skills.md
