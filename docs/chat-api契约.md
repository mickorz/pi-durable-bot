# Chat API 契约（conversations）

以 `server.mjs` 实现为准（A1 固化）。面向交换式客户端（如 tool-web 的 `durable` adapter）：认证 → 建会话 → 提交消息 → 订阅/轮询视图 → 中止/分叉。

- 默认端口：`PORT`（默认 3000）；服务只监听本机或全部网卡取决于是否设置口令（`DEMO_PASSWORD`）。
- 所有响应均为 JSON（SSE 除外），`cache-control: no-store`。

## 1. 认证与同源

- **Basic 认证**：除 `/channels/wechat/incoming` 外，所有请求都走 `authorized()`。设置了 `DEMO_PASSWORD` 时要求 `Authorization: Basic base64("demo:<password>")`；未设置口令时放行（仅本机调试）。
  - 401 响应带 `www-authenticate: Basic realm="pi-durable-assistant", charset="UTF-8"`，正文纯文本「需要口令」。
  - 接入方服务端代理持有口令；浏览器直连会被 401 挡住。
- **同源校验（写请求）**：非 GET 请求若带 `Origin` 头，其 host 必须等于请求 `Host`，否则 `403 {"error":"只接受同源请求"}`（服务端到服务端调用不带 Origin 即可）。
- **微信通道独立令牌**：`POST /channels/wechat/incoming` 用 `Authorization: Bearer <WECHAT_WEBHOOK_KEY>`，不参与网页/API 的 Basic 认证。

## 2. 通用约定

- 请求体为 JSON 对象；非法 JSON 或非对象体返回 `400`；请求体默认上限 100KB（提交消息 `/messages` 放宽到 14MB，容纳 base64 附件）。
- 错误响应统一 `{ "error": "<中文描述>" }`，状态码：
  - `400` 参数/格式错误、会话不存在于列表、状态不允许
  - `401` 未认证
  - `403` 非同源
  - `404` 接口不存在 / 会话不存在 / 图片不存在
  - `413` 请求体或消息超限
- 会话 id 为**数字**（pi-durable 会话 id）；`GET /api/conversations/:id/view` 等的 `:id` 必须是正整数。
- 会话列表项（Index item）形状：`{ id, createdAt, title, model?, archivedAt?, forkOf?, forkAtEntry? }`。`model` 为创建时指定的模型 id（`provider/modelId`，A2 起记录）。

## 3. 接口清单

### 3.1 `GET /api/conversations`

返回会话列表（Index 逆序，最新在前）：`[{ id, createdAt, title, model?, archivedAt?, forkOf?, forkAtEntry? }]`。

### 3.2 `POST /api/conversations`

创建会话，返回 `201 { id, model }`。

- 归属：`ownership: { kind: "ownerless" }`（无主会话，列入 Index）。
- 创建后默认写入 Index：`title: "新对话"`、`createdAt`、`model`（`provider/modelId`）。
- 请求体可选（空体合法）：
  - 模型：`{ "agent": { "model": { "provider": "demo", "modelId": "xxx" } } }`（pi-ai `ModelRef`）
    或简写 `{ "model": "demo/xxx" }`（`provider/modelId` 字符串）。
  - 工作目录：`{ "agent": { "cwd": "<绝对路径>" } }`（可选，B 阶段前置补口）。设置后会话的 CodingTools（read/write/edit/bash）以该目录为执行环境基准；缺省用服务端 `WORKSPACE_ROOT` / 进程 cwd。
    - `LLM_MODEL` 恒为默认模型（`agent` 未指定模型时使用）；未注册的模型返回 `400 {"error":"未注册的模型：..."}`。
    - 其它字段忽略。

```bash
curl -u demo:pass -X POST http://127.0.0.1:3000/api/conversations \
  -H 'content-type: application/json' \
  -d '{"agent":{"model":{"provider":"demo","modelId":"deepseek-chat"}}}'
```

### 3.3 `POST /api/conversations/:id/messages`

提交一轮用户输入，返回 `202 { submissionId }`（幂等键为 `requestId`）。

请求体：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `text` | string | 消息正文，`trim` 后为空且无附件时 `400 "消息不能为空"`；长度 > 8000 字符 `413 "消息太长"` |
| `attachments` | array | 可选，最多 5 个；见 §4 |
| `requestId` | string | 可选，轮次幂等键（截断到 100 字符）。相同 `requestId` 重复提交不会重复执行；崩溃恢复后同一轮不会重跑 |
| `mode` | `"steer"` \| `"followUp"` | 可选，默认 `followUp`。会话忙碌时：`steer` 立即插队注入，`followUp` 排队等当前轮结束后执行 |

- 响应 `submissionId` 是 pi-durable 的 submission id（字符串）；客户端用它定位轮次（也可通过 view 快照的 `entries` 判断）。
- 首条消息提交成功后，若列表项标题仍为 `"新对话"`，会改写为正文（或 `[附件] <文件名>`）前 20 个字符。

### 3.4 `GET /api/conversations/:id/events`（SSE）

连接后立即下发一份完整快照，随后状态变化时再下发新快照；**每个事件都是全量快照，不是增量**。约定：

- 事件名 `view`，格式：`event: view\ndata: <JSON>\n\n`。
- 初始快照在订阅建立后推送；后续变化以 **150ms 合并窗口**推送（同一时间只推一份，期间多个变化合并成下一份最新快照；客户端读得慢时按 `drain` 等待，不堆积旧快照）。
- 心跳：每 15 秒写入一行 SSE 注释 `: ping\n\n`（仅在发送缓冲为空时写）。
- 客户端断开连接即释放订阅并断开上游视图。
- 响应头：`content-type: text/event-stream; charset=utf-8`、`cache-control: no-store`、`connection: keep-alive`、`x-accel-buffering: no`。
- 断线重连由 EventSource 内建重试；重连后第一条仍为完整快照，可全量恢复 UI。

快照 payload 字段（`simplifyView` 输出）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `conversationId` | number | 会话 id |
| `entries` | array | 消息与工具记录（见下表） |
| `live` | object | `docs["pi.live"]` 原样透传，键为正在流式生成的会话/任务标识；空对象表示无流式内容 |
| `busy` | boolean | `Object.keys(live).length > 0` |
| `inbox` | number | 排队待处理的输入条数（`pi.inbox.items.length`） |
| `notes` | `{ todos, memos }` | 会话记事本：`todos: [{text, done}]`、`memos: string[]` |
| `usage` | object \| null | `pi.usage` 用量（token/费用，原样透传，可能为 null） |
| `tasks` | array | 本会话及其子会话中存活的任务（见下表） |
| `reminders` | array | 定时提醒（按 `at` 升序）：`{ id, text, at, status }` |
| `subagents` | array | 本会话派出的子 Agent（Delegations items，原样透传） |
| `parentId` | number \| null | 子会话所属父会话 id；根会话为 null |

`entries[]` 三种形状：

| kind | 字段 |
| --- | --- |
| `user` | `{ id, kind: "user", text, attachments: [{ kind: "image"\|"text", name, mimeType, size, url?, index? }] }`；图片附件的 `url` 为 `/api/conversations/:id/images/:entryId/:index`（取图需带 Basic 认证，可长期缓存） |
| `assistant` | `{ id, kind: "assistant", text, toolCalls: [{ id, name, args }], error? }`；`error` 仅当模型调用失败（`stopReason === "error"`）时出现 |
| `tool` | `{ id, kind: "tool", toolCallId, name, text, isError }`；`text` 已去掉 Harness 的 `<harness>` 标签与 `[error]` 前缀并 trim |

`tasks[]` 形状：`{ id, kind, status, phase, owner, background, conversationId, conversations }`（来自任务图，仅保留本会话及子会话）。

### 3.5 `POST /api/conversations/:id/abort`

中止当前会话的普通所有权范围（当前轮 + 其子会话中的非后台任务；后台任务默认存活，不在此接口范围）。返回 `200 { ok: true }`。

### 3.6 `POST /api/conversations/:id/fork`

从指定 entry 分叉出新会话。请求体必须含 `entryId`（number，否则 `400 "缺少 entryId"`）。返回 `201 { id }`（新会话 id，登记进 Index，标题 `分叉：<原会话标题>`）。

### 3.7 `GET /api/conversations/:id/view`（只读快照，A1 补充）

REST 化的当前快照，结构**与 SSE `view` 事件 payload 完全一致**（一次读取后立即 detach）。供轮询式 adapter（如 tool-web 的 `messages()`/`wait()`）替代 SSE 消费；不建立长连接。

### 3.8 `GET /api/info`

返回 `{ model, api, pid, startedAt, boots }`：`model` 为启动时默认模型标签（`faux` 模式为「faux（本地演示剧本）」，真实模型为默认模型的 `modelId`），`boots` 为启动次数（证明进程重启过）。

### 3.9 `GET /api/models`（A2 新增）

返回已注册的对话模型清单（数组，顺序为注册顺序，默认模型在首位）：

```json
[{ "id": "demo/deepseek-chat", "name": "deepseek-chat", "provider": "demo", "modelId": "deepseek-chat" }]
```

- `id` 为 `provider/modelId`，与 `POST /api/conversations` 的 `model` 字符串、tool-web 设置页模型字符串同形。
- `provider`/`modelId` 可直接拼成 `{ provider, modelId }` 的 `ModelRef`。
- 注册来源见 §5。

## 4. 消息附件

`attachments` 数组元素：`{ name, mimeType, data }`（`data` 为 base64，无 `data:` 前缀）。

- 数量上限 5；总大小 ≤ 10MB；图片 ≤ 5MB；文本类 ≤ 200KB。
- 图片按文件头核对类型（PNG/JPEG/WebP/GIF，SVG 拒绝），MIME 声明与实际内容不符时 `400`。
- 文本类按扩展名或 `text/*` MIME 识别，必须是合法 UTF-8 且不含 NUL；非文本/非图片直接 `400`。
- 服务端把附件编码进消息内容：正文 → 文本附件全文（`<附件 name=…>` 包裹）→ 图片（`image` part）。回读用户消息时由 `splitUserContent` 还原为 `text` + `attachments`。

## 5. 模型注册（`LLM_MODELS`，A2）

- `LLM_MODELS`：JSON 数组（`["demo/a","demo/b"]`）或逗号分隔（`demo/a,demo/b`）的 `provider/modelId` 列表；无斜杠项归入默认 provider `demo`；重复项去重保序；空白、空段、含空白字符均报格式错误（启动即失败）。
- `LLM_MODEL` 仍为默认模型（恒为列表首项）：若同时在 `LLM_MODELS` 中，会被提到首位；仅配 `LLM_MODEL` 时行为与旧版单模型完全一致（provider 固定 `demo`）。
- 真实模型（非 `faux`）：按 `provider` 前缀分组建 provider（同 `LLM_BASE_URL`/`LLM_API`/`LLM_API_KEY`），逐个注册进 pi-ai `Models`。
- `faux` 本地演示：同样支持 `LLM_MODELS`（如 `faux/faux-1,faux/faux-2` 注册两个模型供测试），未配时默认一个 `faux/faux-1`。
- 启动后 `GET /api/models` 返回注册结果；`POST /api/conversations` 可指定其中任一模型作为该会话的 `agent.model`。

## 6. 与 tool-web adapter 的对应关系（阶段 B 参考）

| adapter 方法 | 对接接口 |
| --- | --- |
| `create(sessionId, workspace, title, model)` | `POST /api/conversations`（`agent.model` 指定模型；本地维护 `sessionId → conversationId` 映射） |
| `prompt(sessionId, parentId, instructions, isStart, model)` | `POST /api/conversations/:cid/messages`（`text=instructions`，`requestId` 为幂等键，`mode=followUp`） |
| `wait(sessionId, messageId)` / `waitLast(sessionId)` | 轮询 `GET /api/conversations/:cid/view` 直至 `busy=false` 且目标 assistant 条目出现（或切 SSE `/events`） |
| `messages(id, limit)` | `GET /api/conversations/:cid/view` 的 `entries`（或 `/events` 首帧） |
| `children(id)` | 空数组（子代理展示走 `tasks`/`subagents`） |
| `interruptTree(rootId)` | `POST /api/conversations/:cid/abort` |
| `active()` / `info()` | `/view` 的 `busy` / `GET /api/info` |
| `models()` / `hasModel()` | `GET /api/models` |

> 说明：B 阶段 adapter 直接走 REST，不引 workflow-client SDK（SDK 面向 Workflow 七接口；会话 REST 更薄）。

## 7. 会话执行能力（B 阶段前置补口）

- 已安装 pi-durable 内置 `CodingTools`：`read` / `write` / `edit` / `bash`；工具的文件与进程操作走会话级 `agent.cwd` 对应的 `NodeExecutionEnv`。
- 护栏（`lib/coding-guard.mjs`）：
  - `write` / `edit`：目标必须落在会话 cwd 内，且相对路径以 `xtemp/` 或 `knowledge/` 开头；`knowledge` 路径段含「基座」「基线」时拒绝。
  - `bash`：仅放行白名单命令（可带前导环境变量赋值）：
    - `python[-3] -X utf8 -B .opencode/skills/**/*.py`
    - `node .opencode/skills/**/*.{mjs,js,cjs}`
    - `node tool-web/scripts/**/*.{mjs,js,cjs}`
    其它命令返回 `Permission denied: shell 命令不在白名单`。
  - `read`：不限制路径。
- 子 Agent（`delegate`）：继承父会话模型与 cwd（同一任务工作区）。
- 项目技能工具（`list_workspace_files` / `read_workspace_file` / `write_workspace_file` / `run_project_script`）优先使用会话 cwd 作为工作区根（`api.env.cwd`），未设置时回退 `WORKSPACE_ROOT`。
