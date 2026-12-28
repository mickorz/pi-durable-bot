# I7 执行计划：tool-web（XC 需求工作台）迁移统一执行底座

日期：2026-12-23　依据：`docs/tool-web迁移底座可行性分析.md`（v2 收窄版）
范围铁律：**业务 Web 页面零改动**；仅替换 ①前端执行日志面板（Activity → 聊天信息流）②后台执行引擎（OpenCode → 统一执行底座 v0.3.0）。adapter 接口形状不变（12 个调用点零改动）。

---

## 总览

| 阶段 | 内容 | 估时 | 依赖 |
| --- | --- | --- | --- |
| A | 底座补口（4 项通用能力） | ~1 天 | 无 |
| B | tool-web 后端 adapter + SSE 透传 | ~0.5-1 天 | A |
| C | 前端 ChatStream 聊天信息流 | ~0.5 天 | B |
| D | OpenCode 移除 + Docker 收敛 | ~0.5 天 | B（与 C 并行） |
| E | 全流程回归 + 强杀恢复验证 + 收尾 | ~0.5 天 | A-D |

总计约 3 天有效开发。每阶段完成即提交推送（pi-durable-assistant 与 xc-spec-clarify 双仓库各自提交），阶段验收不过不进入下一阶段。

---

## 阶段 A：底座补口（pi-durable-assistant 仓库）

### A1. conversations API 契约文档化

- [x] 新建 `docs/chat-api契约.md`：以 `server.mjs` conversations 路由代码为准，固化 6 接口
  - `GET/POST /api/conversations`（列表/新建：ownership kind=ownerless、agent.model、init）
  - `POST /api/conversations/:id/messages`（text/attachments/requestId/mode=steer|followUp；202 返回 submissionId）
  - `GET /api/conversations/:id/events`（SSE：view 快照事件 + 15s ping；快照字段 entries/live/busy/tasks/subagents/usage/parentId）
  - `POST /api/conversations/:id/abort`
  - `POST /api/conversations/:id/fork`
  - `GET /api/info`
- [x] SSE 快照字段逐项记录（entries 的 kind/role/content 结构、tasks 的 kind/status/phase、live 的流式键）
- [x] 认证语义：同源校验（非 GET）+ Basic（`authorized()`）——接入方服务端代理持有口令

**验收**：文档能脱离源码独立指导 adapter 编写（对照 server.mjs 逐条核对无遗漏）。

### A2. 多模型注册（provider.models 扩容）

> 实现补充：原 `POST /api/conversations` 不读请求体，本次一并实现 `body.agent.model`（`{ provider, modelId }`）与 `body.model`（`provider/modelId` 字符串）两种指定方式，并在 Index item 记录 `model`；不传时用默认模型（`LLM_MODEL` 恒为首项）。

- [x] `lib/agent.mjs` `createModelCatalog()`：支持 `LLM_MODELS` 环境变量（JSON 数组或逗号分隔 `provider/model` 列表），逐个注册进 provider.models；兼容现有单模型变量（`LLM_MODEL` 恒为列表首项/默认项，向后兼容）
- [x] 新增 `GET /api/models`：返回已注册模型清单（id/name），供 tool-web 设置页（替代 OpenCode `/api/model`+`/api/provider`）
- [x] 会话级模型：`POST /api/conversations` 已支持 `agent.model`——文档补示例（`{ provider, modelId }` 形状，与 pi-ai ModelRef 一致）
- [x] 单元测试：LLM_MODELS 解析（单模型兼容/多模型/非法格式报错）+ `/api/models` 响应形状

**验收**：faux 环境注册 2 个模型 → `/api/models` 返回 2 项 → 创建会话指定非默认模型 → 消息轮次实际使用指定模型（日志/usage 核对）。**不改动已验收的单模型行为**（T55 等回归通过）。

### A3. workspace 任务子目录 + 全局 skills

> 实现落点修订（I3 迁移后）：`lib/agent-execution/permissions.mjs` 在本仓库已变为 `@mickorz/durable-workflow` 的兼容 shim（node_modules 为指向 `E:\WorkProjects\m-stack\packages\durable-workflow` 的符号链接），实际改动落在 m-stack 包源码；`createAgentExecutionPolicy` 新增可选 `taskId` 参数（tasks/<taskId> 模式）。测试在 `tests/tasks-permission.test.mjs`。

- [x] 权限策略扩展：`lib/agent-execution/permissions.mjs` 授权前缀支持任务子目录 `tasks/<taskId>/`（策略化：子 Agent read_workspace_file/write 授权范围加入）
- [x] 全局 skills：`WORKSPACE_ROOT/.opencode/skills/` 对所有会话可见（现有授权前缀已含 `.opencode/skills` ✓，验证即可）
- [x] 测试：tasks 子目录内 write_artifact/read_workspace_file 通过；越出 tasks 目录拒绝；skills 目录可读

**验收**：临时工作区模拟 tool-web 布局（`tasks/t1/`、`tasks/t2/`、`.opencode/skills/`），两任务互不可见对方文件、均可见全局 skills（对齐 T12/T16 断言风格）。

### A4. 长回合超时配置

> 结论：conversations 会话路径没有整回合/任务级超时（pi-durable TaskOptions 无 timeoutMs；harness 仅单次 LLM 请求 stream.timeoutMs），误杀来源是 Workflow 子 Agent 的 attempt/脚本超时（原硬编码 600000，durable-runner + subagent-tools）。实际改动落在 m-stack 包：`resolveExecTimeoutMs()` 读 `EXEC_TIMEOUT_MS`（默认 600000，上限 1800000，非法值报错），`createAgentExecutionPolicy` 默认值与 durable-runner 均改用它。测试在 `tests/exec-timeout.test.mjs`。

- [x] core 已有 run 级 `timeoutMs` 透传（engine execute options）→ 确认 conversations 创建时的任务超时如何传递（Workflow 是 maxAgents/retryPolicy；会话路径需确认 harness/task 层超时参数）
- [ ] 若会话任务超时不可配：在创建 messages 提交的 BackgroundJobs/任务选项中透传（底座任务 TaskOptions），上限放宽至 30 分钟（FGUI 25 分钟 + 余量）——**核实结论：pi-durable TaskOptions 无 timeoutMs，会话路径无任务超时，无需透传；实际可配限制点是 Workflow attempt/脚本超时（已 A4 配置化）**
- [x] 环境变量 `EXEC_TIMEOUT_MS`（默认保持现值）注入

**验收**：faux 长任务（wait_seconds 模拟）在配置的超时内正常完成/正常中止，无误杀。

### 阶段 A 收尾

- [x] `npm run check` 通过（27 个文件）；全量 `npm test`：83 项通过 64 项、失败 19 项（失败项均为下列既有问题；A4 测试初次因 100ms 超时过早触发进程树确认失败，已改为 800ms/脚本睡 3 秒，复跑通过）；新增测试 `models-api` / `tasks-permission` / `exec-timeout` + workflow-api / personal-http / v3-http / conversation-shelf / project-skills / attachments / t52 / t56 全部通过
  - 存量 suite 既有失败（与阶段 A 改动无关，未处理）：16 个测试仍 import 旧包名 `@pi-agentic-workflow/core`（已改名 `@mickorz/workflow-core`）；`knowledge.test.mjs` 依赖 Windows 符号链接权限（EPERM）；t32-t36 台账断言与现 Owner fencing 实现不一致；t22-t24 在 `node --test` 并行子进程下挂起（单独运行通过）
  - A3/A4 改动落在 m-stack 仓库 `packages/durable-workflow`（本仓库 lib 仅为 shim，node_modules 为指向 m-stack 的符号链接）；需 m-stack 提交、发版 durable-workflow 0.2.1 并把本仓库依赖版本号升级后，Docker/CI 才生效
- [ ] 提交推送（可拆 A1-A4 多个提交，每提交独立可回滚）——待确认提交范围（pi-durable-assistant + m-stack）

---

## 阶段 B：tool-web 后端 adapter（xc-spec-clarify 仓库）

> 前置：阶段 A 已推送；执行服务以新 DATA_DIR/WORKSPACE_ROOT 启动并部署 skills。

### B1. `server/durable.mjs`（替代 opencode.mjs）

> 实现：`tool-web/server/durable.mjs` 与旧客户端同形状；会话映射落 `.data/durable-sessions.json`；轮次匹配用「提交前 entry 基线 + 轮询 view」，`waitLast` 用于重启后重新挂接。已删除旧 opencode 客户端（见阶段 D），未保留 `EXEC_ENGINE` 开关。

- [x] `createDurableChat({ baseUrl, username, password, stateFile })` 返回与旧客户端 **同形状**对象：

| 方法 | 实现 |
| --- | --- |
| `create(sessionId, workspace, title, model)` | `POST /api/conversations`（agent.model 指定模型；sessionId 映射表本地维护——底座会话 id 为数字，tool-web 侧保持自己的 run.sessionId 不变，映射 `sessionId → 底座 conversationId`） |
| `prompt(sessionId, parentId, instructions, isStart, model)` | `POST /api/conversations/:cid/messages`（text=instructions；requestId=轮次幂等键；followUp 模式） |
| `wait(sessionId, messageId)` / `waitLast(sessionId)` | 订阅 SSE 直至该轮 assistant 完成（或轮询 messages 等价——**首版用轮询以贴近现有语义**，SSE 优化放 C 阶段） |
| `messages(id, limit)` | `GET /api/conversations/:cid/events` 或 view 快照 REST 化（A1 契约中补充只读快照端点，若缺则加 `GET /api/conversations/:id/view`） |
| `children(id)` | 空实现返回 `{ data: [] }`（子代理走底座 tasks 展示，见 C） |
| `interruptTree(rootId)` | `POST /api/conversations/:cid/abort` |
| `active()` / `info()` | view.busy / `/api/info` |
| `models()` / `hasModel()` | `GET /api/models`（A2） |

- [x] 保持 `error.fault` 语义（网络故障标记），供 index.mjs 现有 autoRetry 逻辑工作
- [ ] **不删除 opencode.mjs**（回滚保命）：index.mjs 通过环境变量 `EXEC_ENGINE=durable|opencode` 选择 adapter，默认 durable —— 本次按阶段 D 直接移除 OpenCode，故未保留开关（回滚依赖 git 历史）

### B2. SSE 透传 + chat 端点

> 实现：`GET /api/runs/:id/chat` 逐块转发 `client.events()` 并监听客户端断开中止上游；`/api/runs/:id/activity` 在 durable 模式下返回空明细 + `current`（兼容 PhaseTimingDialog，未返回 410）。环境故障重试改为 `reattach` 等待底座自己续跑，避免重复 prompt。

- [x] `GET /api/runs/:id/chat`（Express）：后端 fetch 底座 `/api/conversations/:cid/events`，逐事件透传（`res.write`），客户端断开即断上游
- [x] 保留 `/api/runs/:id/activity`（durable 模式下返回 200 空 entries + current，供阶段耗时弹窗不报错；实时过程改由 /chat 提供）
- [x] 中止/续跑语义核对：tool-web 终止按钮 → interruptTree → abort ✓；autoRetry 轮 → 新 requestId prompt ✓（环境故障走 reattach waitLast）

### B3. workspace 策略改造

> 实现：新任务 workspace = `WORKSPACE_ROOT/tasks/<runId>`（旧路径仍可读）；启动时在 `WORKSPACE_ROOT/.opencode/skills` 挂全局 skills 链接。**偏差**：任务内 `.opencode/skills` 副本保留（未删除），因为 `build-preview.js` 与 FGUI 技能脚本通过 `__file__`/`dirname` 向上定位工作区，删除副本会导致脚本定位到仓库根而非任务目录。

- [x] 任务 workspace：新任务工作区改为 `WORKSPACE_ROOT/tasks/<taskId>/` + 资源复制（FGUI 工程复制/实例化逻辑保留不动）；FGUI 阶段轮次前不再写权限配置
- [ ] skills 副本同步逻辑删除（改用全局 skills）——未执行：见上方偏差说明（全局 `WORKSPACE_ROOT/.opencode/skills` 已建立）
- [x] opencode.json 权限写入删除（改底座 CodingTools 护栏）

**验收**：EXEC_ENGINE=durable 下创建任务 → 底座出现对应会话 → prompt 一轮 → wait 拿到回复 → 中止生效；模拟底座进程 SIGKILL → 重启 → 续跑不丢轮次。

### 阶段 B 收尾

> 已做验证（faux 底座）：`/api/health` 返 engine=durable、`/api/models` 代理正确、adapter `create → prompt → wait 拿到回复 → interruptTree` 与 SSE 事件流均通。真实模型单任务回归未做（见阶段 E）。

- [ ] 单任务最小流程（上传 md → start 轮 → 确认轮 → 产物）人工回归
- [ ] 提交推送（xc-spec-clarify 仓库，含 vendor 无需——durable adapter 走 REST 无 SDK 依赖；**决策点：adapter 直接 REST 调用，不引 workflow-client**（SDK 面向 Workflow 七接口，会话 REST 更薄），文档说明此差异）

---

## 阶段 C：前端 ChatStream 聊天信息流（xc-spec-clarify 仓库）

### C1. `src/chat-stream.jsx`（替代 activity.jsx）

> 实现：`src/chat-stream.jsx` 订阅 `/api/runs/:id/chat`（EventSource `view` 事件），`vite build` 通过；`src/activity.jsx` 已删除，`main.jsx` 引用替换。验收项（真实模型实时信息流/断网重连/刷新恢复）未实测。

- [x] EventSource 订阅 `/api/runs/:id/chat`；断线自动重连（EventSource 内建）+ 重连后全量快照恢复
- [ ] 渲染映射（数据源 = view 快照）：
  - `entries`：pi.user（千字级 instructions **折叠展示**）/ pi.assistant（markdown.jsx 渲染）/ pi.tool-result（工具卡片 + isError 样式 + 去 harness 标签）
  - `tasks`：子任务状态条（替代现"子任务：xxx"）
  - `live`/`busy`：执行中状态（对应现 streaming/running 样式与"已持续 N 秒"）
  - `usage`：token/费用展示（新增，白赚）
- [x] 保留现有交互：实时/手动刷新按钮、时间戳、detail 的 markdown/pre 分支、aria-label
- [x] 组件改名 ChatStream，main.jsx 引用替换；**页面其余部分（上传/基线/差异卡/产物/规则/导览）零改动**

### C2. 细节

- [x] 轮次折叠：instructions 轮默认收起（点击展开），assistant 回复默认展开
- [x] tool 卡片与 markdown.jsx 复用（marked + dompurify 已有依赖）
- [x] 样式：复用现有 activity 类名体系（style.css 增补 chat-* 类，不动旧类）

**验收**：真实模型跑单任务 → 信息流实时出现轮次/回复/工具卡片 → 子任务状态正确 → 断网 10s 自动恢复 → 页面刷新后凭 runId 恢复查看。

---

## 阶段 D：OpenCode 移除 + Docker 收敛

> 实现：删除 `server/opencode.mjs`、`server/opencodeExample.mjs`、`server/activity.mjs`、`scripts/start-opencode.mjs`、`src/activity.jsx`、`opencode.docker.json`，移除 `@opencode/cli` 依赖（package-lock 同步）；compose 收敛为 web 单容器（底座外置）；`.env.example`/环境变量改为 `EXEC_BASE_URL`/`EXEC_PASSWORD`/`EXEC_USERNAME`；`scripts/start-all.mjs` 只启后端；docker-publish 脚本的模型白名单改为读取底座 `GET /api/models`（其余 opencode 相关文案/流程做了最小适配）。docker compose build/up 未执行。

- [x] 移除：`@opencode/cli` devDep、`scripts/start-opencode.mjs`、`npm:dev:opencode` 脚本、`opencode.docker.json`、compose 中 opencode 容器与 opencode-data 卷、`server/opencode.mjs`（git 保留历史可回溯）
- [x] compose：web 单容器 + 底座服务编排（首版底座服务独立于 tool-web compose 管理，compose 只留 web）
- [x] `.env`：OPENCODE_PASSWORD → EXEC_BASE_URL/EXEC_PASSWORD；`scripts/load-env.mjs` 同步（通用 .env 加载无需改，本地 .env 已解链为独立副本并补 EXEC_*）
- [x] docker-publish 技能脚本适配（check 项：模型清单来源改为 `/api/models`）

**验收**：`docker compose build && up` 单容器启动全流程可用；`grep -r opencode server/ scripts/ src/` 无残留引用（历史提交不算）。

---

## 阶段 E：全流程回归 + 收尾

- [ ] 人工回归脚本（tool-web 无自动化测试，逐条执行并记录）：
  1. 上传 md → start 轮（真实模型）→ 基线确认轮 → 拆原子点 → 差异卡 → 校验 → HTML 预览
  2. 分轮作答（有歧义场景）→ 原会话续轮
  3. 重复提交幂等（同 requestId）
  4. 运行中终止（abort）→ 已生成产物保留
  5. **强杀恢复**：执行中 SIGKILL 底座进程 → 重启 → 任务自动续跑、已完成轮不重跑（对齐 T54 断言）
  6. FGUI 流程（若本轮范围含）：工程准备 → 生图批次 → 写回预览（超时 30 分钟配置生效）
  7. 设置页模型切换 → 创建任务前探测
- [ ] 性能观察：SSE 连接稳定性、长任务内存、轮次费用（usage）
- [ ] 双仓库提交推送；pi-durable 侧 CHANGELOG 增补（v0.3.x：conversations 契约/多模型/任务子目录/超时）
- [ ] tool-web dev-docs 记录迁移决策与踩坑

---

## 里程碑与提交纪律

| 里程碑 | 提交物 | 回滚方式 |
| --- | --- | --- |
| M-A 底座补口 | pi-durable main（A1-A4 分提交） | 单提交 revert；LLM_MODELS 未设时行为与 v0.3.0 一致 |
| M-B adapter 可用 | xc-spec main（EXEC_ENGINE 开关，默认 durable；opencode.mjs 保留） | `EXEC_ENGINE=opencode` 一键回退 + OpenCode 容器未删 |
| M-C 前端完成 | xc-spec main（ChatStream 上线） | revert 前端提交回 activity.jsx |
| M-D OpenCode 移除 | xc-spec main（**不可逆点**：opencode.mjs 删除前打 tag `xc-opencode-last`） | tag 回溯 |
| M-E 验收通过 | 双仓库 + CHANGELOG | — |

## 全局风险登记

| 风险 | 概率 | 对策 |
| --- | --- | --- |
| FGUI junction/符号链接与底座文件工具校验冲突 | 中 | FGUI 经 run_script python 直读（不经底座 read/write 工具）预计不阻塞；阶段 E 第 6 条专项验证；阻塞则 FGUI 轮回退 opengine=opencode（开关保命） |
| 长回合超时误杀 | 中 | A4 配置化 + faux 长任务验收；默认值保守 |
| children→tasks 展示粒度变粗 | 低 | 首版接受；需要细粒度时按 subagents 列表加订子会话 SSE |
| SSE 中转断线 | 低 | EventSource 自带重连 + 底座快照流全量下发（重连即恢复） |
| 底座会话 REST 与 OpenCode 语义暗差（如 message id 形状） | 中 | B1 先写 adapter 契约对照表再动手；12 调用点逐个核对 |
| 双仓库协作丢步 | 低 | 每阶段末双仓库 push + 阶段验收清单勾选 |

## 明确不做（本轮范围外）

- Workflow 七接口方式编排差异结构化流程（会话模式已满足；FGUI Workflow 化见可行性分析阶段 C，另行评估）
- 前端整体重写/组件化
- 多租户、分布式、私有 registry
- tool-web 自动化测试体系建设（人工脚本先行）
