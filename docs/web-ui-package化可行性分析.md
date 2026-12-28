# Web UI Package 化可行性分析

日期：2026-12-23　基线：v0.3.0　性质：方案分析（未实施）

## 一、Web UI 现状（源码实测）

| 文件 | 行数 / 体积 | 内容 |
| --- | --- | --- |
| public/app.js | 2233 行 / 90KB | 主聊天界面：会话管理、消息流、SSE、附件、任务中心、fork |
| public/style.css | 2142 行 / 51KB | 全站样式 |
| public/index.html | 247 行 | 页面骨架 |
| public/v3.js | 256 行 | 任务中心扩展 |
| public/failures.js | 93 行 | 工具失败记录页 |

关键事实：

1. **原生 JavaScript，无构建、无模块边界**：app.js 是单文件命令式 DOM 操作，由 server.mjs 的 `staticAssets` 表（5 条路径直映射）直接下发。
2. **API 耦合面绑死宿主**：`/api/conversations/*`（消息/SSE/abort/fork，10 处 EventSource）、`/api/personal`（记忆/技能审批）、`/api/info`、`/api/tool-failures`、`/api/knowledge/*`——这些接口只存在于 pi-durable-assistant 宿主。
3. **UI 与 Workflow 完全无关**：`public/` 全部文件中 "workflow" 出现次数 = **0**。聊天 UI 与 I4 的 Workflow REST API 是两个互不相通的世界（Workflow 目前只有聊天工具入口与外部 SDK 入口）。

## 二、可行性结论（先给答案）

| 问题 | 结论 |
| --- | --- |
| 整个 Web UI 能否封装成 package | **技术上可行，但无价值——不建议** |
| 单包还是多包拆分 | **都不采用。唯一值得封装的是"Workflow 任务面板"，且单包即可，不按模块拆分** |

## 三、三方案对比

### 方案 A：整体封装 `@pi-durable-bot/web-ui`（单包）

- 可行性：把 public/ 搬进 package、exports 指向静态文件——**能跑**。
- 致命问题：**没有第二个消费者**。聊天 UI 绑定宿主私有 API（会话/SSE/记忆审批/微信），GameStudio、MahjongRuleKB 要的不是聊天界面，而是"任务发起/进度/产物"面板。封装后唯一使用者仍是宿主自己——等于把文件换了目录，零复用收益。
- 类比：把家里电视机挂上通用货架标签，但全世界只有你家有配套的闭路信号——搬上货架也不会有第二个买家。

### 方案 B：按模块拆多包（chat / task-panel / knowledge / failures...）

- 可行性：**低**。app.js 2233 行无模块边界，拆分 = 大规模重构（约等于重写前端），违反 v0.3.0 冻结纪律"无实际业务需求不重构"。
- 需求侧：没有真实需求信号（没有任何项目提出要聊天组件）。
- 类比：为"以后可能搬新家"把承重墙全拆了重砌——房子还没住热。

### 方案 C（推荐）：只抽 `@pi-durable-bot/workflow-panel`（单包，增量）

- **有真实消费者**：四条业务线（GameStudio/MahjongRuleKB/AIGameHot/公众号）接入后都需要任务面板；GameStudio 已在 `server.mjs` 手写了 200 行内嵌页（PAGE 常量）——这就是需求的实证，也是面板的第一版代码源。
- **增量路径**：把 GameStudio 的 PAGE 抽成 `workflow-panel.js`（原生 ESM、custom element、无构建）→ 接入方一行 `<workflow-panel run-id="...">` 嵌入，经自己的后端代理调 SDK（Basic 认证不进浏览器的红线保持不变）。
- **单包不拆多**：面板只有一个职责（一个 Run 的发起/状态/事件/产物/取消视图）。拆成 panel-core/panel-events/panel-artifacts 属于为未来不存在的灵活性付今天的复杂度。

### 架构对比图

```mermaid
flowchart TD
    subgraph 方案A [方案A 整体单包 不可行]
        A1[聊天UI单包] --> A2[绑定宿主私有API]
        A2 --> A3[无第二消费者]
    end
    subgraph 方案B [方案B 多包拆分 不建议]
        B1[app拆多包] --> B2[需大重构]
        B2 --> B3[违反冻结纪律]
    end
    subgraph 方案C [方案C 面板单包 推荐]
        C1[workflow面板单包] --> C2[四业务线真实需求]
        C2 --> C3[GameStudio内嵌页抽出反哺]
        C3 --> C4[接入方后端代理模式]
    end
```

## 四、方案 C 落地形态（若实施）

| 项 | 设计 |
| --- | --- |
| 包名 | `@pi-durable-bot/workflow-panel` |
| 技术形态 | 原生 ESM `.js` + custom element（Shadow DOM 隔离样式），无构建，与仓库纪律一致 |
| 分发 | 与 workflow-client 同一 Release 附 tarball（可选：dist 也可直接以单文件 js 分发） |
| 数据通道 | 不内置 SDK、不带认证：面板 fetch 接入方自己的后端代理（GameStudio 现行模式）；只读 GET 无认证场景可直连 REST |
| 接口约定 | 接入方后端提供 `/api/design/runs/:id` 风格代理（面板只认这份契约） |
| 版本 | 与底座 Release 同步，接入方按固定版本升级 |

### 面板能力范围（对应 SDK 十方法）

- 发起表单（业务字段由接入方定义，面板提供插槽）
- 状态 + 事件流（watchEvents 增量游标）
- 产物列表与文本预览（512KB 内）
- 取消按钮（终态禁用）
- 刷新恢复（runId 持久化在接入方 localStorage）

## 五、风险与边界

| 风险 | 缓解 |
| --- | --- |
| 面板样式与接入方页面冲突 | Shadow DOM 封装 + 少量 CSS 变量暴露主题位 |
| 接入方代理契约漂移 | 面板契约写死为 GameStudio 现有 6 个 API 形状，变更走小版本 |
| 聊天 UI 后续演进 | 不受影响：public/ 原样留在宿主，面板独立演进 |
| 认证红线 | 面板不含任何口令逻辑，浏览器端零凭证 |

## 六、最终建议

1. **现在不动**：v0.3.0 刚冻结，GameStudio 内嵌页已够用；等第二个项目（MahjongRuleKB 或 AIGameHot）开始接入、出现第二次手写面板时，立即启动方案 C（此时有第二份真实需求与对照代码，抽取质量更高）。
2. **触发条件明确化**：第二个接入项目出现 = 启动信号；在那之前封装属于提前建设。
3. **聊天 UI 永不封装**：它是宿主的脸面，不是公共资产；真到多宿主 UI 需求出现，届时再评估。

## 引用说明

- 本文全部数据来自仓库源码实测：`public/` 文件统计、`server.mjs` staticAssets 表、app.js/v3.js API 引用面 grep（2026-12-23，main `bedbee0`）。
- 架构背景参照：`docs/项目接入指南.md`（v0.3.0）、GameStudio `packages/game-design-workflow/server.mjs`（面板第一版代码源）、GitHub Release v0.3.0。
- 冻结纪律依据：v0.3.0 发布裁决（无实际业务需求不重构、不提前建设）。
