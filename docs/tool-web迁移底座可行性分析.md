# tool-web（XC 需求工作台）迁移统一执行底座可行性分析（v2 需求收窄版）

日期：2026-12-23（v2 修订）　对象：xc-spec-clarify/tool-web　基线：pi-durable v0.3.0

> v2 修订：需求方确认收窄——**业务 Web 页面全部保留**，仅两处替换：
> ① 前端"执行日志"面板（Activity 组件）→ 底座聊天信息流；
> ② 后台执行引擎 OpenCode CLI → 统一执行底座。
> 不再考虑全量迁移与前端重写。

## 一、改造面精确定位（改动集中，其余零触碰）

### 前端（2 个文件）

| 文件 | 现状 | 改造 |
| --- | --- | --- |
| `src/activity.jsx`（72 行） | "OpenCode 执行过程"面板：2 秒轮询 `/runs/:id/activity`，渲染 label/状态/耗时/子任务/detail | **重写为 `src/chat-stream.jsx`（React 聊天信息流）**：EventSource 订阅后端 SSE（透传底座 view 快照），渲染轮次/assistant 回复/工具卡片/子任务状态/费用 |
| `src/main.jsx`（609 行） | 引用 Activity | 引用替换（其余业务流程：上传/基线/差异卡/产物/规则页**零改动**） |

### 后端（1 个 adapter + 1 个聚合层）

| 位置 | 现状 | 改造 |
| --- | --- | --- |
| `server/opencode.mjs` createOpenCode | OpenCode V2 HTTP（12 个调用点消费） | **`server/durable.mjs` createDurableChat**（同形状接口：create/prompt/wait/messages/interruptTree/active/models——12 个调用点零改动） |
| `/api/runs/:id/activity` 聚合 | 拉 OpenCode messages+children 树聚合 | **`/api/runs/:id/chat` SSE 透传**（Express 订阅底座 `/api/conversations/:id/events` 流式转发）——聚合层与 2 秒轮询删除 |
| 容错层 | FAULT_MS/INCOMPLETE_GRACE_MS/sweep 自研 | **整体删除**（底座内建恢复，T54 实证） |

### 移除清单

`@opencode/cli` devDep、`scripts/start-opencode.mjs`、`opencode.docker.json`、Docker 双容器 → 单 web 容器（底座服务外置或同 compose 编排）、opencode-data/web-state 双卷 → 底座 SQLite。

## 二、聊天信息流的数据与渲染映射

底座 SSE view 快照（`simplifyView`，server.mjs 实测）**恰好覆盖 Activity 全部语义**：

| Activity 现语义 | 底座 view 字段 | 备注 |
| --- | --- | --- |
| 执行记录（label/状态/耗时） | `entries`（pi.user/pi.assistant/pi.tool-result 时间线） | 更细：真实轮次与工具调用 |
| 子任务（children 树标题） | `tasks`（taskGraph 过滤本会话+子代理+后台任务：kind/status/phase） | 粒度稍粗，无子会话逐条工具流；需要时后续按 `subagents` 列表加订子会话 SSE |
| 当前项 + 持续时长 | `live`（pi.live 流式状态）+ `busy` | 对等 |
| 轮询"最近检查" | SSE 推送（view 快照流 + 15s ping） | **升级**（2 秒轮询 → 推送） |
| —（新增可得） | `usage`（token/费用）、`reminders` | 白赚 |

渲染规则（参考底座 app.js 消息流语义，React 实现）：

- `pi.user`：用户轮次——tool-web 每轮 instructions 为千字级业务提示，**折叠展示**（默认收起，展开看全文）
- `pi.assistant`：markdown 回复（复用现有 `markdown.jsx`/marked）
- `pi.tool-result`：工具卡片（工具名 + 结果摘要 + isError 样式，去 `<harness>` 标签——底座同款处理）
- `tasks`：子任务状态条（对应现"子任务：xxx"行）
- `live`/`busy`：执行中状态（对应现 streaming/running 样式）

## 三、底座侧前置缺口（收窄后重估）

| 缺口 | 必要性 | 补法 |
| --- | --- | --- |
| conversations 契约化（6 接口 + SSE 快照格式） | **必须**（adapter 依赖） | 文档固化（chat-ui 分析第六章已列清单） |
| 多模型注册 | **必须**（设置页选模型 + 创建任务前探测） | provider models 数组扩容（兼容单模型环境变量） |
| workspace 任务子目录 + 全局 skills | **必须**（FGUI 工程/junction/资源） | 全局 `WORKSPACE_ROOT/.opencode/skills/` 共享 + `tasks/<taskId>/` 子目录 + 权限前缀扩展 |
| 长回合超时 | **必须**（FGUI 单回合 25 分钟） | 会话/任务级 timeout 配置（当前 attempt 600s） |
| ~~子代理可见性~~ | **不缺**（v1 判断修正） | SSE view 已含 tasks/subagents/live |

## 四、链路图

```mermaid
flowchart TD
    subgraph 保留 [业务页面 零改动]
        B1[上传与基线确认]
        B2[差异卡与产物预览]
        B3[规则面板]
    end
    subgraph 替换 [两处替换]
        R1[ChatStream 聊天信息流] --> R2[Express SSE 透传]
        R2 --> R3[createDurableChat 适配层]
    end
    R3 --> D1[底座 conversations REST 加 SSE]
    D1 --> D2[统一执行底座 v0.3.0]
    subgraph 删除 [整体删除]
        X1[OpenCode 容器与 CLI]
        X2[自研容错层]
        X3[活动聚合与轮询]
    end
```

## 五、工作量与风险

**工作量：约 3 天**

| 项 | 估时 |
| --- | --- |
| 底座补口（契约文档/多模型/任务子目录/超时） | ~1 天 |
| createDurableChat adapter + SSE 透传 | ~0.5-1 天 |
| ChatStream 组件（React） | ~0.5 天 |
| OpenCode 移除 + docker 单容器收敛 | ~0.5 天 |
| 人工全流程回归 + 强杀恢复验证 | ~0.5 天 |

**风险（收窄后仍存）**：

| 风险 | 应对 |
| --- | --- |
| FGUI junction/symlink 与底座文件工具校验 | FGUI 主要经 `run_script`（python 直读文件，不经底座 read/write 工具）预计不阻塞；junction 指向 workspace 内副本 ✓；列为回归验证点 |
| children→tasks 展示粒度变粗 | 子代理逐条工具流需按 subagents 加订子会话 SSE（底座 API 已有），首版可不做 |
| Express→底座 SSE 中转的断线重连 | EventSource 自带重连；中转层补 Last-Event-ID 或简单重订阅（底座快照流全量下发，重连即恢复） |
| 会话树语义（prompt parentId 续轮） | 底座 conversation 是线性多轮（followUp/steer），tool-web 分轮作答语义直接匹配 ✓ |
| tool-web 无自动化测试 | 人工回归脚本 + 强杀恢复对齐 T54 断言 |

## 六、结论

**收窄后方案可行且改动集中**：前端 2 文件 + 后端 2 处 + 移除清单，业务流程零触碰；底座前置 4 项补口全部是通用能力（对其他接入方同样有用）。建议按"底座补口 → adapter → ChatStream → 移除 OpenCode → 回归"顺序推进，adapter 形状不变是风险控制铁律。

## 引用说明

- tool-web 实测：`src/activity.jsx`（Activity 全逻辑）、`server/index.mjs` `/api/runs/:id/activity` 聚合（messages+children+active）、`server/opencode.mjs`（12 调用点接口形状）、`package.json`/README（容器与依赖）。
- 底座实测：`server.mjs` simplifyView（entries/tasks/subagents/live/usage 字段实证——修正 v1 的"子代理可见性缺口"判断）、streamEvents（SSE 快照流 + ping）。
- 前置缺口与先例：`docs/web-ui-package化可行性分析.md`（conversations 契约）、`docs/项目接入指南.md`（v0.3.0 接入模式）、T54（强杀恢复）。
