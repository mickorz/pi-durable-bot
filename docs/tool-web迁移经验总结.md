# tool-web 迁移统一执行底座经验总结（踩坑与对策）

日期：2026-12-29
范围：xc-spec-clarify/tool-web 从 OpenCode 后端迁移到 pi-durable 执行底座（阶段 A～E + 真实模型全链回归）
参考：
- `docs/tool-web迁移底座可行性分析.md`
- `docs/tool-web迁移执行计划.md`
- `docs/chat-api契约.md`
- `docs/p0-升级验证记录.md`
- `docs/CONFIGURATION.md`
- xc-spec-clarify 本地 Docs：`tool-web运行问题记录.md`、`tool-web页面断线重连不自动恢复分析.md`、`执行记录面板主Agent信息流不更新问题分析.md`

---

## 一、总体结论（优先看）

1. **adapter 同形状替换是正确主线**：`server/durable.mjs` 保持旧 `opencode.mjs` 的 12 个调用点接口不变，业务 Web 页面零改动，迁移范围可控。
2. **faux/单测全绿 != 真实链路可用**：真实模型跑长任务才暴露出上下文窗口、skill 引导 hash、跨 skill 契约字段、并发读文件、静态视图快照等深层问题。
3. **依赖升级的 API 迁移必须逐项验证实际运行时行为**：类型定义、文档甚至升级验证记录本身都可能是错的（例如 `Observation.value`、工具结果 `content/output`）。
4. **护栏/协议类改动要在上游校验处拦住，而不是下游报错处补救**：`mount_evidence_note` 这种跨 skill 必需字段，上游不校验就会在数小时后才炸。
5. **SSE、重连、流式视图是迁移最容易“看起来正常、实际不更新”的区域**，必须用持续变化的真实会话验证，而不是只验证首帧连通。
6. **改底座代码后必须重启底座进程**；Node ESM 模块启动时加载，未重启时监控里看到的旧报错不代表新代码无效。
7. **任务运行中避免连续重启底座**：同一 delegate 被打断 5 次后会报 `interrupted in a row; not run again`；重启应选任务终态或人工闸门时。
8. **每个问题沉淀成监控规则/单测/文档**：监控事件、known-issues、经验文档三者联动，后续复发能秒定位。

---

## 二、分类问题与根因/对策

### 2.1 pi-durable 依赖升级适配（1.1.0 → 1.8.0）

| 现象 | 根因 | 修复/经验 |
| --- | --- | --- |
| `does not provide an export named 'Type'`，多个模块文件级失败 | 1.8.0 中 TypeBox `Type` 迁移到 `@earendil-works/pi-schema` | 批量迁移 import；升级后先跑 `node --check` 与模块 import 级测试 |
| 服务启动崩溃：`harness.taskGraph is not a function` | 1.8.0 改为 `watchTaskGraph(ctx)`，且单个 WatchHandle 只支持一个 listener | 改为模块级广播层 `graphListeners Set`，每个 SSE 连接注册独立 listener；`taskGraph.start` 统一分发 |
| 文档提交 500：`checkpointWhen is not a function` | 1.8.0 `defineDoc` 必须提供 `checkpointWhen` | 所有 defineDoc 补齐；升级检查清单增加 defineDoc 项 |
| SSE 首帧正常但执行记录主 Agent 信息流不更新，F5 刷新才正常 | `observeConversation()` 返回的 `Observation.value` 是**挂载时静态快照**；后续变化只通过 `advance(call)` 的 `call.value` 传入。旧迁移只把 `advance` 写成 `() => schedule()`，push 仍然读静态 `view.value` | 在 `advance(call)` 中 `kind === "value"` 时更新 `current = call.value` 再 schedule；push 读取 `current`（提交 `e46c0fd`）。**教训：1.8 升级验证时只记录了“advance 推 schedule”，没有验证持续帧变化；微信 watch 已改为更新容器值，但 SSE 漏了** |
| 工具结果被忽略/字段丢失 | 1.8.0 工具输出字段改认 `output`，旧的 `content` 会被忽略；p0 验证文档曾误记为仍认 content | `lib/personal.mjs`、`lib/v3.mjs`、m-stack `project-skills.mjs` 统一改用 `output`（提交 `4932d6f`、m-stack `2eb6233`）；**以运行时真实工具结果为准，不轻信类型别名说明** |
| 升级后数据库打不开或出现不可逆变化 | 1.8.0 首次打开 1.1.0 SQLite 库会自动迁移 schema，迁移后旧版无法打开 | 升级前备份；确认新版本可用后再切换生产库；把 schema 迁移视为不可逆操作 |
| 长回合频繁触发上下文压缩 | `LLM_CONTEXT_WINDOW` 默认 128000、`LLM_MAX_TOKENS` 8192，而实际模型支持 1M 上下文与 32k 输出 | 默认值改为 `1048576` / `32768`（提交 `1d113c7`），同步 `.env.example` 与 `docs/CONFIGURATION.md`；真实模型参数必须和模型能力对齐 |
| 升级后部分老测试失败 | 老测试仍 import 旧包名、Windows 符号链接 EPERM、并行子进程挂起、台账断言与现实现不一致等存量问题 | 记录为“既有失败”并给出对照证据；新增功能单独建测试；不把存量失败与本次改动混为一谈 |

### 2.2 底座补口与契约边界

- **chat API 契约先固化为文档**：`docs/chat-api契约.md` 明确 6+ 接口、SSE 快照字段、认证/同源、模型注册、只读 `/view`、会话执行能力。adapter 按契约实现，避免“读源码猜字段”。
- **多模型注册**：`LLM_MODELS` 支持 JSON 数组/逗号分隔，`LLM_MODEL` 仍为默认首项；`POST /api/conversations` 支持 `agent.model`（`{ provider, modelId }`）与 `model` 字符串；新增 `GET /api/models`；模型参数不合法时返回 400。
- **A3/A4 改动落点要分清 shim 与真实源码**：`pi-durable-assistant/lib/agent-execution/permissions.mjs` 已是 `@mickorz/durable-workflow` 的兼容 shim，真正要改 m-stack 的 `packages/durable-workflow` 源码；发版依赖 m-stack publish，并升级依赖版本号后 Docker/CI 才生效（m-stack 提交 `6942d79`、`2eb6233`）。
- **不要把不存在的能力硬做出来**：经核实 pi-durable `TaskOptions` 没有 `timeoutMs`，会话路径本身没有整回合超时；实际超时限制点在 Workflow attempt/脚本（`EXEC_TIMEOUT_MS` 默认 600000，上限 1800000）。记录为“核实结论：无需透传”，避免增加无用复杂度。
- **任务 workspace 隔离与 skills 定位**：新任务工作区为 `WORKSPACE_ROOT/tasks/<runId>`，全局 skills 在 `WORKSPACE_ROOT/.opencode/skills`；但任务内 `.opencode/skills` 副本必须保留——`build-preview.js` 和 FGUI 技能脚本通过 `__file__`/`dirname` 向上找工作区，删副本会定位到仓库根。**这是契约偏差，需在计划里显式记录而不是偷偷删除**。
- **权限策略与子 Agent 隔离**：
  - 普通会话移除 `SubagentAgentTools`（默认拒绝策略下避免误报 `未找到本会话的执行策略`）；
  - 派发侧（Workflow 子会话）显式挂载所需工具；
  - delegate 子会话继承父会话 `model` 与 `cwd`，同时移除 `Delegate` 与 `SubagentAgentTools`，防递归派发与权限越界。
- **view 快照体积控制**：`simplifyView` 对 user 8000/assistant 12000/tool 4000 字截断，避免长会话把 SSE/页面撑爆；长回合窗口只有最近 50 条 entries，等待轮次时需要 baseline 切分并在 user 被挤出窗口时退化为按 baseline 过滤 assistant（`turnOf`）。

### 2.3 CodingTools 护栏：按真实 Agent 行为迭代

护栏不能一开始就写太死，也不能为了省事放掉边界。真实 FGUI 子 Agent 暴露的合法形态（均已补单测）：

- 只读命令链：`ls/cat/grep/find/head/tail/wc/sort/uniq/cut/tr/sed -n/date/sha256sum/rev/base64/jq` 等；支持 `&& ; |` 串联与管道；
- 引号内的 `<`、`|`、`;`、`$` 属于模式/文本，不按 shell 元字符处理；
- `cd <工作区内目录>` 后相对路径以新 cwd 为准，但不能越出工作区；
- `cp` 允许但源/目标限工作区且目标必须在可写前缀；`rm` 仅 `-f`、禁通配符与递归、限可写前缀；
- `sed` 仅 `-n` 只读；`awk` 明确拒绝并提示用 `sed -n`/脚本；
- `/dev/null`、`2>&1` 等无害重定向/特殊设备放行；其它重定向、后台单个 `&`、反引号、`$(...)` 仍拒绝；
- `mkdir -p` 限 `xtemp/` 或 `knowledge/<玩法>` 可写前缀；
- `env KEY=VALUE ...`、`export KEY=VALUE`、前置赋值/纯赋值、`$VAR`/`${VAR}` 展开，但未知变量拒绝（防 `$HOME` 等逃逸）；
- Git Bash 路径 `/e/foo` 归一化为 `E:/foo` 后再做工作区边界校验；
- 简单 `for VAR in v1 v2; do ...; done` 逐值展开变量并校验循环体；
- `python -m json.tool <单个工作区内文件>` 只读白名单（禁输出文件参数/越界）；
- 脚本运行允许 `.opencode/skills`、`xtemp/tools`、`tool-web/scripts` 下 python/node 脚本；允许已进入 skill 目录后的相对 `scripts/xxx.py`；
- `python -c` / `node -e` 仍禁止，但提示正则要正确匹配 `python -c`（旧正则错误导致回退成通用白名单错误）；提示用户改用 read 工具或 `xtemp/tools` 脚本。

**经验**：
- 护栏迭代必须用真实任务 monitor 的拒绝样本驱动，并把每个样本固化成测试；
- 每放宽一个命令都要问：能否写文件、能否逃出工作区、能否注入命令/读敏感文件；
- 修改护栏后必须重启底座，否则新子会话仍走旧模块。

### 2.4 SSE 与前端聊天信息流

- **代理下 EventSource 非 200 会永久失败**：浏览器经 Vite/nginx 连 tool-web `/api/runs/:id/chat`，tool-web 后端重启时代理返回 HTTP 500/502，EventSource 规范判 `fail the connection` 不再自动重连。修复：前端 `onerror` 主动 `source.close()` + 1s/2s/4s/8s 退避手动重建；`onopen`/收到首帧后清错误与 attempt；子 Agent 面板终态（`!busy && live 为空`）主动关闭停止重连。
- **SSE 透传实现**：Express 订阅底座 `/events` 逐块转发；监听客户端 `close` 立即 abort 上游；子会话 SSE 通过 `?conversationId=` 且必须校验属于本 run 的 `subagents`；`/api/runs/:id/activity` 保留 200 空明细兼容耗时弹窗。
- **底座 SSE 静态快照 bug**：见 2.1 `ObserveConversation`；注意 `Observation.value` 只能用于挂载瞬间读一次（`/view`、`export.md`），实时推送必须用 `advance(call.value)`。
- **前端信息流要点**：
  - 工具调用与 tool result 按 `toolCallId` 合并成卡片，支持展开全文；
  - `view.live` 渲染流式文本/thinking/运行中工具；`busy` 兜底提示；
  - 子 Agent 显示只展示仍有活跃 task 的（过滤 delegate 中断后的 running 残留）；名称派生短名（`单卡 V-FAN-01`/`FGUI 工程落位批次 st001`）；429 与“疑似卡住”用名称旁 badge；任务状态分组并其中文化；
  - 没有输入框、没有 emoji、不展示“模型用量”；
  - 自动滚动贴底，用户上滚后暂停跟随；
  - 断线时显示重连横幅并提供手动刷新退路（重建 EventSource）。
- **旧页面刷新才正常的排查入口**：先看“最近检查”时间是否停住；停住且无断线横幅通常是服务端 SSE 没推新帧（本案例就是静态快照）；有横幅则查代理/后端重启与重连逻辑；再不行直接 curl SSE 订阅并触发会话变化看是否 >1 帧。

### 2.5 adapter 轮次与容错语义

- **sessionId → conversationId 映射持久化**：tool-web 侧 sessionId 保持不变，映射写 `.data/durable-sessions.json`；服务重启后可续接，不要求底座 conversationId 稳定等于 sessionId。
- **轮次匹配**：提交前记录 baseline（当前最大 entry id），`wait` 只看 baseline 之后的 assistant；`waitLast` 用于重启/环境故障后重新挂接，不按 baseline 切（否则旧窗口内容被排除）。
- **view 只有最近 50 条窗口**：长回合里 user 条目可能已被挤出；此时退化为按 baseline 过滤后的 assistant 列表判断本轮结束。
- **结束判定不能只看 `!busy`**：还要看 `inbox` 为 0、有 assistant；`settled` 后看 `error` / 最终文本。
- **回合被中断 vs 模型空回复**：必须区分！模型只输出 thinking 后因 max_tokens 结束（无文本、无 toolCalls）如果误判为“回合被中断”，会被上层当环境故障反复 reattach，形成死循环；正确做法是等约 3 秒后报“模型回合已结束但没有返回任何文本（可能仅输出思考内容达到 max_tokens）”。
- **环境故障判定**：连续 30 秒连不上底座才抛环境故障（`fault` 语义交给 autoRetry）；429 归类为可重试瞬时错误但不算环境故障（避免 `NO_AUTO_RETRY`/错误预算被误用）。
- **重试/续跑**：
  - 环境故障续跑用 `reattach` + `waitLast`，避免同一轮重复 prompt；
  - `conversationIsActive` 判活，防 `reattach` 对已结束会话死循环；
  - autoResume 带失败原因发续跑，连续失败且产物指纹无变化会判失速停止；预算用尽后网页手动 resume 仍可用；
  - 重启底座要避免在任务执行中连续做；同一 delegate 被打断 5 次会 `interrupted in a row; not run again`。

### 2.6 真实模型回归暴露的 skill / 工具链问题

这些问题不是 adapter 代码问题，但会在迁移后的真实任务中成为“任务失败/产物缺失”的直接原因：

1. **上下文窗口默认值太小**：见 2.1 `1d113c7`。
2. **FGUI 原型引导 hash 缺 `sha256:` 前缀 + 无控制器提前返回**：
   - `fgui-proto-contract/scripts/run-pipeline.mjs` 的 `EMPTY_TREE_SHA` 是纯 hex，而 `skinPatch.treeDigest()` 返回带 `sha256:` 前缀，sync-bootstrap 从第二个组件开始整包校验失败，clib 只剩 `0.0.0/meta.json` 占位；
   - 之后重跑因 clib 已存在跳过 bootstrap，`derive-controllers` 得到 0 个控制器后直接 `return ok:true`，跳过 `build-composite`/`compose-overlay`，导致 `prototype.json` 根本没生成但任务仍 completed。
   - 修复：补 `sha256:` 前缀；无控制器时不再提前返回，跳过 P2 业务化继续 P1 结构原型；对历史任务清 clib 重跑验证（25 overlay widgets / 44 edges）。
3. **上游生成校验与下游 ingest 契约不一致**：
   - `fgui_delivery_generator` 的 `refine.md` 要求 `reuse_base_capability` 填 `host.mount_evidence_note`，下游 `fgui_project_placement/ingest.py` 也强制校验；
   - 但上游 `gates.py` 与 `render_stage.py` 没校验该字段，交付通过 `check → render → verify` 后卡在 `fgui_build` 第 4 步。
   - 修复：上游 `gates.py`/`render_stage.py` 必填校验 + `refine.md` 明确说明；对当前任务用 `fgui.py refine --force` 重交补齐字段，更新 `client_briefs.json` 的 `output_digest`，重跑 `check → render → verify`（24 rules / 34 elements passed），再 resume `fgui_build` 完成。
   - **经验：必需字段校验必须放在最上游生成阶段；人工修复交付时要同步所有摘要凭证**。
4. **Windows 并发读写瞬时 PermissionError**：多子 Agent 并发读写 `state/cards/*.json`，另一进程 `os.replace` 原子替换时 Python `read_text` 偶发 `[Errno 13] Permission denied`。修复：`file_lock.py` 的 `os.replace` 短退避重试 + `read_text_retry`，覆盖 `state_store.py` 卡状态/meta 与 `parse_stage.py` 的 run.json 读取。
5. **skill references 相对路径歧义**：`references/agent_common.md` 等写 `workflows/analyze.md`，子 Agent 按 skill 根目录拼成 `.../fgui_delivery_generator/workflows/analyze.md` 报 ENOENT；统一改为 `references/workflows/...`。
6. **其它 FGUI/落位链路问题（真实任务修复记录）**：
   - `anchors.py` 不能强依赖 `base_knowledge.md`；`ingest` 对 `spatial.quote=null` 归一化为空串；`apply.py` preflight 跳过 `ensure` 新建宿主；`acceptance.py` 零动作批次免 preview；`settings` 补 `imageModel` 透传；`fgui_build` 提示词补 references/workflows 路径；
   - 移除 FGUI 报告确认闸门（`waiting_fgui_confirm` 直接进入 `fgui_build`），`recoverZombies` 自动迁移旧闸门任务。
7. **Docker/协作环境特有坑**：
   - tool-web 后端静态 import 不能指向 `.opencode/skills`（容器挂载路径不同会启动失败），后端脚本放 `tool-web/scripts`；
   - 新增后端路由要同步 Vite proxy，验证必须走用户实际路径（5174/代理）而不是只测后端直连端口；
   - `.data/settings.json` 是仓库跟踪文件，本地测试改动需还原不入库；
   - worktree 的 `.data/runs`、`workspaces` 要独立目录，避免与 main 共享互相干扰。

### 2.7 监控、排障与运维经验

- 监控脚本按 runId/URL 轮询 REST 状态与 `view`，监控根会话与活跃子 Agent（tool 级 `isError`）并输出：
  - `STATUS` / `EVENT tool-error` / `stuck` / `subagent-stall`（默认 3 分钟无变化）/ `subagent-aborted`（默认 5 分钟自动 abort）/ `waiting` / `failed` / `completed`；
  - 事件同时落盘 `<tool-web>/.data/monitor/<runId>.log` 与 `.state.json`。
- **监控噪音治理**：纯 `Command exited with code 1`、只读命令 `... No such file or directory` 通常不报；但注意 monitor 把非 0 退出都标 `tool-error`，串联命令打印前段输出会形成假报错；子 Agent 校验自纠错误（如引文定位失败、字段校验失败）需要人工判断是否自愈。
- **“失败但 auto-resume 又跑起来”**：monitor 看到 failed 后进程退出，但 tool-web autoResume 可能立刻 reattach 继续；需要配合看 run.json 状态，不要重复重启或重复触发。
- **排障要查产物而不是只看状态**：任务 completed 不等于产物完整（案例：原型任务 completed 但 prototype.json 缺失）；要检查关键文件存在与内容统计。
- **监控到期**：30 分钟 deadline 自动停止；长任务需要按同一命令重建监控。
- **日志/路径**：
  - 底座日志 `tool-web/.data/durable-base-real/base-restart.log`；
  - 工作区 `tool-web/.data/workspaces/tasks/<runId>/`；
  - 会话映射 `tool-web/.data/durable-sessions.json`；
  - 底座 SQLite `tool-web/.data/durable-base-real/agent.sqlite`；
  - 本地服务端口：底座 3780、tool-web 后端 3778、前端 5174（main 可能是 5173/3777/3780 之外的对应端口，按工作区确认）。
- **重启底座**：使用监控 skill 的 `scripts/restart-base.mjs`（读 `.env`、真实模型参数、旧进程清理、health 检查）；注意不要读取/打印 `.env` 密钥，不要在任务活跃时连续重启。
- **abort 子会话**：`scripts/abort-conversation.mjs`；子 Agent 3 分钟无更新标疑似卡住，5 分钟自动 abort，但先确认不是 retry 退避等待（429 退避不算卡住）。

### 2.8 测试与验证方法经验

1. **先契约后实现**：先写 `docs/chat-api契约.md` 与接口测试（`models-api`、`tasks-permission`、`exec-timeout`），再写 adapter/前端。
2. **faux 测试用于确定性逻辑**：多模型解析、权限前缀、超时读取、CodingTools 护栏放/拒、Clarify 等用 faux/测试替身覆盖边界；真实模型 E2E 负责覆盖模型行为、skill 脚本、跨 skill 契约。
3. **测试用例要按真实日志形态补**：CodingTools 的 `for`/`env`/`export`/`$VAR`/`/e/...` 全部来自真实子 Agent 拒绝记录，不是想象出来的。
4. **超时测试不要卡太紧**：进程树/子进程启动有抖动，100ms 会假失败（改 800ms/脚本睡 3s）。
5. **验证要走真实用户路径**：Vite 代理（5174）而非只 curl 后端；SSE 要验证持续帧数而不只是 HTTP 200；页面刷新、断线重连、子 Agent 面板展开/关闭都算交互路径。
6. **修复历史产物要可追溯**：本次对 5668217b 的 `V-MATCH-01` 修复完整走过 `refine --force → 更新 client_briefs digest → check → render → verify → resume`，不要直接改 delivery.json 而不重算凭证。
7. **提交纪律**：按阶段/主题分批提交到对应仓库；m-stack 包改动需单独 publish 并升级依赖版本；本地测试改动（如 tracked `settings.json`）不要混入提交。

---

## 三、踩坑速查表

| 现象 | 根因 | 修复位置/提交 |
| --- | --- | --- |
| 服务启动 `taskGraph is not a function` | 1.8.0 改 `watchTaskGraph` 且单 listener | `server.mjs` 广播层；P0 升级提交 |
| 提交文档 500 `checkpointWhen` | 1.8.0 defineDoc 必填 | 各 `lib/*.mjs`；P0 升级提交 |
| SSE 连接后执行记录不更新，F5 正常 | `Observation.value` 静态快照 | `server.mjs` 改读 `advance(call.value)`，提交 `e46c0fd` |
| 后端重启后页面一直“正在重连” | 代理非 200 让 EventSource 永久失败 | `src/chat-stream.jsx` 手动退避重连；前端提交 |
| 工具调用结果丢失 | 1.8 只认 `output` 不认 `content` | `lib/personal.mjs`/`lib/v3.mjs`/m-stack，提交 `4932d6f`/`2eb6233` |
| 长任务频繁上下文压缩 | 默认 128k/8192 与 1M 模型不匹配 | `lib/agent.mjs`/`.env.example`，提交 `1d113c7` |
| 正常会话报“未找到本会话的执行策略” | 普通会话仍挂 SubagentAgentTools | `POST /api/conversations` 移除该扩展；子 Agent 显式挂载 |
| 子 Agent 报 `shell 命令不在白名单`（大量） | 护栏过窄且未覆盖真实形态 | `lib/coding-guard.mjs` 迭代 + 单测，提交 `db831d1`/`b1fa2ee`/`4fbf2be`/`b0dd89c` |
| 普通会话 delegate 递归/越权风险 | 子会话继承 Delegate/策略工具 | 子会话移除 `Delegate`、`SubagentAgentTools`，继承 model/cwd |
| 强杀/重启后重复 prompt 或死循环 | reattach 未用 waitLast、空回复误判中断、判活缺失 | `durable.mjs` waitForTurn/reattach/conversationIsActive；带原因续跑 |
| FGUI 原型页面明显不对 | bootstrap hash 缺前缀 + 0 控制器提前 return，prototype.json 未生成 | `fgui-proto-contract/run-pipeline.mjs` 修复并重跑任务 |
| fgui_build 第 4 步失败 `missing mount_evidence_note` | 上游 gates/render 未校验下游必需字段 | `gates.py`/`render_stage.py`/`refine.md` 修复；当前任务重交交付并 resume |
| 多子 Agent 并发读卡状态 `Permission denied` | Windows `os.replace` 与读并发瞬时冲突 | `file_lock.py`/`state_store.py`/`parse_stage.py` 重试 |
| 子 Agent 读 skill 文件 ENOENT | references 文档相对路径缺 `references/` | `references/*.md` 统一 `references/workflows/...` |
| 任务 completed 但产物缺失 | 只校验状态不校验产物 | 原型/交付/落位验收检查实际文件与统计 |
| 任务长期卡住某子 Agent | 子 Agent 无更新或死循环 | monitor 3 分钟 stall / 5 分钟 abort，查 view/日志；429 退避不算卡住 |

---

## 四、可复用操作清单

### 改动前
- [ ] 确认改动属于 pi-durable-assistant 本体、m-stack 包（node_modules 链接的 shim）还是 xc-spec-clarify tool-web/skill 侧；
- [ ] 读相关契约/升级文档与实际 `node_modules` 版本 API，不凭记忆；
- [ ] 区分“旧问题/存量失败”和本次改动影响，保留基线证据。

### 改完自检
- [ ] `npm run check` + 适用单测（新增边界补成用例）；
- [ ] 改底座进程代码后重启底座并确认 health；
- [ ] 改 tool-web server/脚本后确认 `--watch` 或手动重启，注意 SSE 会断一次；
- [ ] 改 skill 后同步到任务快照（如任务在跑）并 `py_compile`/单跑脚本；
- [ ] 改 tracked 配置或测试数据后还原，不混入提交。

### 真实任务验收
- [ ] 真实模型跑端到端，不只看 faux；
- [ ] 看执行记录信息流是否持续更新、子 Agent 列表/面板是否正常、断线重连是否恢复；
- [ ] 检查关键产物实际存在（prototype.json、delivery/verification、acceptance PASS 等）；
- [ ] 异常时按 monitor → 会话 view → 产物文件 → skill 脚本报错逐层定位；
- [ ] 修复历史失败任务时保留凭证链（check/render/verify、summary digest）并在完成后 resume。

---

## 五、类比理解

- **Observation.value 静态快照**：像墙上挂的照片，拍下时是什么就永远是什么；真正的实时画面通过 `advance(call.value)` 的新消息送来。旧代码只收“有新包裹”的铃声，却一直看墙上的旧照片，于是页面停在初始态。
- **adapter 同形状**：像换发动机但保留同一套方向盘和踏板——业务页面不用重新学开车，出问题也容易定位在发动机还是传动轴。
- **护栏按真实日志迭代**：像给新员工定门禁白名单，不能一开始只给一把钥匙；要看他真实每天用什么工具，再把合法工具加进白名单，同时每加一把都确认不能开保险柜。
- **上游校验拦截**：像机场安检要在登机口前查证件；如果放人到登机口才查，后面整个航班都要返工。
- **faux 测试 vs 真实模型**：faux 像模拟驾驶考试路线固定；真实长任务像真实路况，才会遇到连续上下坡（上下文窗口）、临时封路（权限/并发文件锁）和跨部门交接（跨 skill 契约）。

---

## 六、引用说明

- `docs/tool-web迁移底座可行性分析.md`（v2 收窄版需求与风险）
- `docs/tool-web迁移执行计划.md`（阶段 A～E 设计、完成项与实现偏差）
- `docs/chat-api契约.md`（conversations 接口、SSE 快照字段、模型注册、会话执行能力）
- `docs/p0-升级验证记录.md`（pi-durable 1.1.0→1.8.0 的 API 迁移与数据库迁移证据）
- `docs/CONFIGURATION.md`（上下文窗口/重试/模型等配置项）
- pi-durable-assistant 提交：`f1ab460`、`db831d1`、`4932d6f`、`b1fa2ee`、`4fbf2be`、`1d113c7`、`b0dd89c`、`e46c0fd`
- m-stack 提交：`6942d79`、`2eb6233`
- 本地问题记录：xc-spec-clarify Docs 下 `tool-web运行问题记录.md`、`tool-web页面断线重连不自动恢复分析.md`、`执行记录面板主Agent信息流不更新问题分析.md`
