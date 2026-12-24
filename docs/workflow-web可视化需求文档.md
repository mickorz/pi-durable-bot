# Workflow Web 可视化需求文档

> 状态：需求整理阶段（未排期）
> 参考对象：`thirdparties/opencode-dynamic-workflows`（OpenCode TUI 工作流可视化插件）
> 目标宿主：本项目 Web UI（`public/`，原生 JS 无构建步骤）
> 前置：`WORKFLOW_ENABLED=1` 开启的统一执行底座（见 `docs/项目接入指南.md`）

---

## 1 背景与目标

当前 Web UI 只有会话与审批页面，Workflow 的 7 个 REST 接口（`/api/workflows*`）没有对应界面，启动、观察、取消一个 Run 只能靠 curl 或外部 SDK 调用。

参考对象 opencode-dynamic-workflows 在 TUI 里实现了完整的"实时进度树 + 节点详情"体验，其数据通道设计与展示规则对本项目 Web 端可视化有直接参考价值。本文先分析它的显示逻辑，再整理为本项目 Web UI 的需求。

一句话目标：**在浏览器里能看到一个 Workflow Run 的实时进度树，点开任意节点能看到它做了什么、结果是什么，并能启动和取消 Run。**

类比理解：把一个 Workflow Run 想成一棵菜园。运行列表页是"哪几块地种了什么"；进度树是"每棵菜长到哪一步了"（发芽/成熟/枯萎）；节点详情是"拔起来看根须"——单个任务的输入、输出、耗时、token 账单。TUI 版已经把这棵树种在终端里，我们要把它搬到浏览器里。

---

## 2 参考对象显示逻辑分析

### 2.1 总体架构：三通道数据面

TUI 渲染端（`src/tui/`）与执行端（server）跨进程隔离，靠三条只读数据通道联通，渲染端禁止 import server 模块，只按结构宽松校验（坏形状一律丢弃不崩）：

| 通道 | 载体 | 用途 | 生命周期 |
|------|------|------|----------|
| A 快照通道（主） | `<项目目录>/.opencode-workflows/runs/<runId>.json` | 实时进度树 | 运行中每 3 秒心跳重写；终态快照有清理周期 |
| B metadata 通道（兜底） | workflow tool 的 `ToolPart.state.metadata` | 快照缺失时兜底（旧会话重开等） | 跟随消息持久存在，仅最新一次 tool 调用的终态 |
| C journal 通道（详情） | `.opencode-workflows/journal/<runId>.json` | 节点详情的完整结果 | 永不清理，历史 Run 仍可查 |

关键契约（`src/tools/run-snapshot.ts`）：

1. **原子写**：tmp + rename，Windows 覆盖失败删后重试，读端永不看到半截 JSON。
2. **版本号**：`RUN_SNAPSHOT_VERSION = 2`，形状变更必须 bump，旧读者静默丢弃不崩。
3. **新鲜度**：running 态超过 8 秒（`RUN_SNAPSHOT_STALE_MS`）无心跳视为失联，渲染端过滤不显示；终态快照永不失联。
4. **心跳**：3 秒更新快照 `time` 字段，是运行期"耗时递增"的重渲染触发源。

### 2.2 快照数据形状（WorkflowProgress）

```text
runId            运行唯一标识（run-<base36时间戳>[-序号]，可反解创建时间）
name             工作流名称
status           running | completed | aborted | failed
parentSessionId  触发会话（嵌套 run 归属判定的依据）
rootSessionId    祖先主会话（嵌套 run 透传，主会话视图据此命中）
time             快照写入时刻（心跳刷新）
nodes[]          节点数组（按执行顺序）
composites[]     组合节点记录（sequence/fallback/race，可选）
running/completed/failed/total   四个计数（渲染端从 nodes 现算，不信任写入方）
```

单个节点（WorkflowNode）字段按重要性分层：

```text
基础：id / label / status(running|ok|failed|aborted) / phase / startedAt / durationMs / error
归属：workflowPath（展示身份 label 链）/ workflowScopePath（稳定身份 key 链）/ compositePath（组合链）
关联：sessionId（子会话，嵌套树挂载点 + Open Session 入口）/ model / replayed（缓存回放）
计量：tokens / cost / inputTokens / outputTokens
重试：attempt / maxAttempts / executionId / timeoutMs / attemptStartedAt
预览：outputType(text|structured) / outputPreview（2KB 截断已脱敏）
特殊：kind=checkpoint（人工确认点，区分「等待人工」与执行中）
```

### 2.3 视图体系（四个展示位）

1. **侧边栏实时树**（`sidebar_content` 插槽）：会话内所有 Run 逐树渲染，可折叠。
2. **输入框右侧状态条**（`session_prompt_right` 插槽）：每个运行中的 workflow 占一行摘要，如 `◐ workflow 名 3/7 · 2 running`。
3. **全屏列表路由 `/workflow`**：多树同显 + 键盘导航（j/k 回绕选择、Enter 进详情、Esc 返回、滚动跟随）。
4. **节点详情视图（Node Inspector）**：单节点的执行元数据 + result 正文。

### 2.4 树组装规则（buildSidebarRows）

按执行顺序遍历 nodes，产出四类行：workflow 分组行、composite 组合行、phase 标题行、节点行。

```text
分组键选择：workflowScopePath（稳定身份，兄弟 scope 不碰撞）优先，
           回退 workflowPath（旧快照兼容），root 节点无链则平铺不分组
子流程行：  显示 workflowPath 全链（如「分析 / 汇总」），粗体
组合行：    进入 sequence/fallback/race 时按 compositePath 逐段缩进发
           「[组合名]」行；并行交错切回已见过的组时不重复发（按组保存恢复状态）
phase 行：  phase 变化时发标题行，附带组耗时（现算：running 组 now-最早startedAt 递增，
           完成组 max(startedAt+durationMs)-最早startedAt 定格，并行重叠不重复计费）
嵌套树：    node.sessionId === 某子run.parentSessionId 时，该子 run 整棵插在此节点下，
           缩进一级，递归（孤儿 run 提升为顶层，不隐藏数据）
排序：      多树按 runId 反解的创建时间降序（不用快照 time——心跳交错会导致两棵树位置互换）
```

### 2.5 节点行格式化规则

```text
状态图标：● ok(绿)  ◐ running(黄)  ■ failed(红)  ○ aborted/其它(灰)   —— 几何符号非 emoji
耗时：    running 显示实时整数秒（如 12s，重试后从 attemptStartedAt 重算）
          + 超时上限后缀（如 10s/1m，60s 以上取整分）；完成态一位小数（0.8s）或 1m15s
token：   999 原样 / 9.9K / 1.2m（大写缩写）
重试：    running 且第 2 次起显示 (2/3) 前缀
缓存：    replayed 显示 ·缓存 后缀
错误行：   node.error 存在时在节点行下方缩进显示 ↳ 错误摘要
checkpoint：状态词前缀替代耗时——[等待人工确认] [已批准] [被拒绝] [已中止]，
           等待时不显示耗时避免误读为卡死
标题行：   名称 (完成数/总数 | N running) | token合计 | runId
```

### 2.6 刷新与性能纪律

```text
轮询：    全局单一定时器（1 秒）驱动全部会话缓存，无会话自动停表；
         绝不每会话挂独立 interval（曾因此内存线性泄漏，已修复）
事件：    4 个宿主事件（part 更新/移除、消息更新/移除）做 30ms 去抖合并重算
差分：    viewKey = runId|status|total|completed|running|failed|time 拼接，
         未变化不写 signal 不重渲；快照 time 心跳保证运行期数字会跳
内存：    进度缓存随会话消失自清；折叠状态按「会话|run」键缓存，组件销毁清理
详情读取： journal 按需读 + 原文 diff 守卫（未变不重解析）+ 组件卸载停轮询
```

### 2.7 交互规则

```text
点击节点 → 进节点详情路由（携带 runId nodeId returnRoute）
详情视图：header（label + 状态 + 第N次执行 + 缓存标记）
         元数据行（agent类型 · 模型 · 耗时 · token in/out）
         标识行（session · run · exec id）
         prompt 预览（512 字节截断）
         result 正文区 + 底部键位提示
result 三态判定：error（节点失败显示错误）/ pending（还没结果）/ empty（空结果）/ 正文
正文渲染：text 原样；structured JSON 美化；序列化失败退化 String()
         超过 20KB 截断并提示原大小；渲染前脱敏（api_key/secret/token/password 等
         敏感键值替换为 [REDACTED]，深度 4 层数组 50 上限）
历史兜底：快照被清理后，由 journal entry 元数据合成节点视图（状态视为 ok），历史结果仍可看
Open Session：详情内一键跳进该节点的子会话回看执行过程
```

### 2.8 数据流图

```mermaid
flowchart TD
    A[workflow脚本在沙箱执行] --> B[运行时维护节点记录]
    B --> C[快照文件每3秒心跳原子写]
    B --> D[tool返回值携带终态元数据]
    B --> E[journal文件逐节点追加永不清理]
    C --> F[渲染端每1秒轮询读取]
    D --> F
    F --> G[宽松校验与差分对比]
    G --> H[组装进度树渲染]
    E --> I[点开节点详情时按需读取]
    I --> J[展示结果正文与执行元数据]
```

---

## 3 本项目现有能力盘点

### 3.1 数据面（已具备，且优于参考对象的跨进程文件方案）

Web UI 与服务器同进程同源，不需要文件快照协议，直接走 REST：

| 接口 | 作用 | 对应参考对象通道 |
|------|------|------------------|
| `GET /api/workflows` | 已注册工作流列表 | 无（TUI 不负责启动） |
| `POST /api/workflows/runs` | 启动（幂等 requestId、单活动门禁） | 无 |
| `GET /api/workflows/runs` | 运行历史（projectId 过滤、limit 截断） | 多树列表的数据源 |
| `GET /api/workflows/runs/:id` | 运行详情（状态、result、error、journal/events 计数） | 快照通道 |
| `GET /api/workflows/runs/:id/events?after=N` | 事件增量流 | 快照心跳的替代（见 3.2） |
| `GET /api/workflows/runs/:id/artifacts` | 产物列表与单文件读取（512KB 限制） | journal 通道的产物部分 |
| `POST /api/workflows/runs/:id/cancel` | 取消 | 无 |

鉴权已由外层 Basic 口令 + 同源检查完成；`WORKFLOW_ENABLED!=1` 时全部返回 503，UI 需处理该状态。

### 3.2 事件类型（workflow-core 已定义，V2 Web SSE 同源数据面）

```text
run.started / run.completed / run.failed / run.cancelled
phase.started
node.started / node.completed / node.failed / node.replayed
agent.session.created
checkpoint.requested / checkpoint.resolved
log.appended
```

事件带 `sequence`（per-run 严格递增，支持 `?after` 增量拉取）、`nodeId`（scope 稳定身份）、`attempt`、`timestamp`、`payload`（已脱敏限量）。**客户端把事件流折叠到节点上即可重建进度树**——这是与参考对象最大的差异：参考对象靠"每 3 秒全量快照"，本项目可走"事件增量 + 全量兜底"。

### 3.3 持久化形状

`runs/{runId}` 单文档聚合：manifest + journal（key 即 nodeId，含 result/usage）+ events + decisions + result。journal 永不清理（与参考对象 journal 通道同语义），历史 Run 详情始终可查。

### 3.4 Web UI 现状约束

`public/` 为原生 JS（app.js / v3.js），无框架无构建步骤，面板样式走 `style.css` 与 v3.js 注入的 sheet。新页面应延续该形态：纯 DOM 操作 + fetch 轮询，不引入前端框架与打包器。

---

## 4 差异映射与取舍

| 关注点 | 参考对象（TUI 跨进程） | 本项目 Web 同进程 | 结论 |
|--------|------------------------|-------------------|------|
| 实时进度 | 文件快照 + 3 秒心跳 | events 增量轮询 + run 详情全量兜底 | 直接用 events，无需快照协议 |
| 失联判定 | 8 秒无心跳过滤 | 轮询失败计数（连续 3 次失败显示失联） | 简化为前端本地判定 |
| 嵌套 run 树 | parentSessionId 挂载 | 本底座当前单活动 Run、无嵌套 run 触发面 | 本期不做嵌套树，预留 nodeId 层级即可 |
| 组合链展示 | compositePath 层级行 | 事件 payload 是否携带组合链待核实 | 若无则按 phase 平铺，不阻塞 |
| 节点详情 | journal 文件按需读 | run 详情接口 + journal（`GET /runs/:id` 已含 result/error） | 复用现有接口 |
| 产物 | journal 内嵌 | artifacts 接口 | 直接接 |
| 人工确认点 | checkpoint 状态词 | checkpoint.requested/resolved 事件 + decisions | 事件驱动状态词即可 |
| token/耗时 | 节点级 tokens/durationMs | journal 条目 usage、事件无耗时则用时间戳差值 | 待核实 journal 条目字段后定 |
| 历史回看 | 快照清理后 journal 合成 | persistence 单文档聚合永不清理 | 天然满足，无需合成逻辑 |

> 上表「待核实」两项（事件 payload 是否含组合链与耗时、journal 条目的 usage 字段形状）在集成设计阶段核对 `@mickorz/workflow-core` 引擎实际 emit 的 payload 后回填，不阻塞需求评审。

---

## 5 功能需求（FR）

优先级：P0 = 首期必须，P1 = 首期尽量，P2 = 后续。

### FR-1 Workflow 入口与总览页（P0）

- Web UI 新增「Workflow」面板（与现有 v3 面板同形态：右侧抽屉或独立标签页，实现期定）。
- 未启用（503）时展示明确的开启引导文案（`WORKFLOW_ENABLED=1`），不报错白屏。
- 总览页内容：已注册工作流列表（`GET /api/workflows`，含大小与更新时间）+ 运行历史列表（`GET /api/workflows/runs`，默认 50 条，按创建时间降序）。
- 每个 Run 行显示：状态徽标（running/completed/failed/cancelled/interrupted 四色）、workflowId、runId、创建/更新时间、projectId。
- 点击 Run 行进入该 Run 的详情视图（FR-2）。

### FR-2 运行详情进度树（P0）

- 详情视图以进度树呈现单个 Run：run 标题行（名称 + 状态 + 进度计数）→ phase 分组行 → 节点行。
- 节点行样式对齐参考对象 2.5 节规则：状态图标（几何符号 ●◐■○，禁止 emoji）、label、耗时、token、重试 (2/3)、缓存标记、错误摘要行、checkpoint 状态词。
- 树的节点列表从两处合成：`GET /runs/:id` 全量兜底 + `GET /runs/:id/events` 增量折叠（node.started 置 running、node.completed 置 ok、node.failed 置 failed、node.replayed 置缓存标记）。
- phase 分组行附带组耗时（墙钟口径：running 递增、完成定格，与参考对象 phaseElapsedMs 同语义）。
- 节点按 nodeId 分组排序；同一 phase 内按事件 sequence 排序，保证执行顺序稳定。

### FR-3 实时刷新（P0）

- running 态 Run 以固定间隔轮询（建议 2 秒）：先 `events?after=<本地最大sequence>` 增量，事件驱动重渲；每 5 个周期做一次 run 详情全量对账，防止增量漏单。
- 终态（completed/failed/cancelled/interrupted）自动停止轮询。
- 轮询连续失败 3 次显示「连接失联，重试中」，恢复后自动清除。
- 渲染差分：以「runId|status|节点状态摘要」为 key，内容未变不重排 DOM（参考对象 viewKey 纪律）。

### FR-4 节点详情（P0）

- 点击任意节点行展开/进入详情，内容：状态、尝试次数、错误信息、result 正文。
- result 正文渲染规则对齐参考对象 2.7 节：text 原样、JSON 美化、20KB 截断提示原大小、敏感键脱敏（渲染副本脱敏，不改原始数据）。
- result 数据源：`GET /runs/:id` 的 `result` 与 journal 条目；数据缺失时显示三态（等待结果 / 无返回 / 错误）。
- 产物：节点关联产物（或 Run 级产物）通过 artifacts 接口列出，文本文件可在线查看（512KB 限制内），超限提示下载途径。

### FR-5 启动与取消（P0）

- 总览页可从已注册工作流发起启动：填 `args`（JSON 对象，可选）、可选 projectId；前端生成 requestId 并本地留存，重试复用同一 requestId 获得幂等重放。
- 启动被 409 拒绝（单活动门禁 / 停止未确认）时展示现有 Run 的链接与原因，不静默。
- 详情页对 running 态 Run 提供「取消」按钮，二次确认后 POST cancel，展示返回的 phase 与 cancelledTasks 计数；409（已终态）提示无需取消。

### FR-6 键盘与可用性（P1）

- 详情树支持上下键选择节点、回车进详情、Esc 返回列表；选中行高亮，越屏自动滚动跟随。
- 折叠/展开按「runId」记忆，刷新页面不丢。

### FR-7 运行日志（P2）

- 展示 `log.appended` 事件的追加日志流（按 sequence 排序，自动滚动到底部可暂停）。

---

## 6 非功能需求（NFR）

1. **零构建**：延续 `public/` 原生 JS 形态，不引入框架、打包器与 npm 前端依赖；新文件建议 `public/workflow.js`（面板逻辑）+ `index.html` 挂载点 + `style.css` 追加样式。
2. **轮询纪律**：全局单一轮询器驱动当前视图，不随节点数线性增长定时器（参考对象内存泄漏教训）；页面不可见（`document.hidden`）时暂停轮询。
3. **健壮性**：所有接口响应按形状宽松校验，坏数据跳过不崩（参考对象「读端永不 import 写端、宽松解析防崩」原则）；接口 5xx/503 均有用户可读文案。
4. **安全**：结果渲染前脱敏；产物查看依赖服务端路径限定，前端不做额外路径处理；不展示 args 中的敏感输入原文（截断预览即可）。
5. **文案语言**：界面文案与日志中文；图标用几何符号，禁止 emoji。
6. **编码**：新文件 UTF-8。

---

## 7 范围外（本期不做）

- 嵌套 workflow 层级树（底座当前无嵌套触发面）。
- DAG 图形化渲染（拖拽画布、GraphView 类）——进度树已满足观察需求，图形化待底座暴露结构化 DAG 后再议。
- SSE / WebSocket 推送——现有轮询够用，接口层加 SSE 属于服务端变更，另行立项。
- 断点续跑（resume）操作界面。
- 移动端适配。

---

## 8 里程碑建议（供后续排期参考）

```mermaid
flowchart LR
    M1[阶段一 总览页与运行列表] --> M2[阶段二 运行详情进度树与实时刷新]
    M2 --> M3[阶段三 节点详情与产物查看]
    M3 --> M4[阶段四 启动取消操作与键盘可用性]
    M4 --> M5[阶段五 日志流与体验打磨]
```

每阶段独立可交付、可验收：阶段一交付后即可在浏览器完成「看历史」；阶段二交付后完成「看进度」；阶段三交付后完成「看结果」；阶段四交付后形成操作闭环（启动、观察、取消全在浏览器内完成）。

---

## 9 类比理解

把整套可视化想成**快递查件系统**：

- 运行历史列表 = 快递单列表（哪几单、什么状态：运输中/已签收/异常/已取消）；
- 进度树 = 物流轨迹（已揽收 → 转运中 → 派送中 → 已签收），running 的节点数字每两秒跳一下，像轨迹页的"最新位置"；
- 节点详情 = 点开某一站看签收底单——谁签的（子会话）、几时几分开箱（耗时）、货物清单（result）、运费（token 计量）；
- 事件增量轮询 = 你每隔两秒刷新一次页面只拉新增轨迹，而不是每次都重新加载整个物流档案；
- 失联提示 = 快递App上"轨迹更新延迟"，货没丢，只是暂时查不到。

---

## 10 引用说明

- 参考对象源码（本仓库 `thirdparties/opencode-dynamic-workflows`，磁盘链接不提交）：
  - TUI 渲染端：`src/tui/plugin.tsx`（视图体系、路由、交互、刷新纪律）
  - 状态提取与树组装：`src/tui/workflow-store.ts`（WorkflowProgress 形状、buildSidebarRows、格式化函数、viewKey 差分）
  - 快照通道读取：`src/tui/run-snapshot-reader.ts`（版本号、失联判定、多树合并排序）
  - journal 读取与结果渲染：`src/tui/journal-reader.ts`、`src/tui/result-view.ts`（20KB 截断、脱敏、三态判定）
  - 快照写入契约：`src/tools/run-snapshot.ts`（原子写、心跳 3 秒、失联 8 秒、版本号）
  - metadata 通道：`src/tools/workflow-progress.ts`（数据流说明）
- 本项目接口与持久化：`lib/workflow-api.mjs`（7 接口）、`node_modules/@mickorz/workflow-core/src/events/types.ts`（事件类型全集与 sequence 契约）、`node_modules/@mickorz/durable-workflow/src/workflow/durable-persistence.mjs`（单文档聚合形状）
- 相关文档：`docs/项目接入指南.md`（底座接入与 API）、`docs/V3_PLAN.md`（整体规划）、`docs/持久任务检查点机制详解.md`（checkpoint 语义）
