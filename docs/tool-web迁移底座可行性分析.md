# tool-web（XC 需求工作台）迁移统一执行底座可行性分析

日期：2026-12-23　分析对象：xc-spec-clarify/tool-web（OpenCode CLI 方式）→ pi-durable v0.3.0 底座

## 一、tool-web 现状实测

**技术栈**：React 19 + Vite 前端 + Express 后端 + OpenCode V2（HTTP 4096，Basic 认证）作为 AI 执行引擎。Docker 双容器（web + opencode）。

**OpenCode 集成面**（server/opencode.mjs，被 index.mjs 调用 12 处）：

| client 方法 | 底座对应能力 | 对等性 |
| --- | --- | --- |
| `create(sessionId, workspace, title, model)` | conversations 创建（可带 agent.model） | 大体对等 |
| `prompt(sessionId, parentId, instructions, isStart, model)` | messages POST（提交用户输入） | 对等（轮级模型除外） |
| `wait/waitLast(messageId)`（轮询回合完成，含 idle failed 判定） | submission.wait / SSE view | **底座更强**（SSE 推送替代轮询） |
| `messages(id)` / `children(id)`（会话树） | entries / view 快照 | 部分（底座无子会话树概念，子代理是任务不是会话） |
| `interruptTree(rootId)` | conversation.abort + abortTask | 对等 |
| `active()` / `info()` | SSE view 状态 | 对等 |
| `models()` / `hasModel()`（设置页选模型） | 进程级单模型注册 | **缺口**（见三） |
| 自研容错：FAULT_MS 环境故障 / INCOMPLETE_GRACE_MS 回合中断判定 / sweep 续跑 | **内建恢复协调（T54 强杀恢复实证）** | **底座白赚** |

**交互模式（关键定性）**：tool-web 是"**人机交互式多轮会话**"——AI 做一轮（如推荐基线）→ 网页渲染结构化确认/作答表单 → 用户输入 → 原会话继续（prompt 带 parentId 续轮）。**这不是静态编排的 Workflow**，对应底座的**聊天会话能力**（conversations API），而非 Workflow 七接口。

**任务工作区**：每任务独立 workspace（skills 副本同步 + opencode.json 权限写入 + FGUI 工程 junction + resources 复制）。技能源在仓库根 `.opencode/skills/`（xspec-baseline-update / xspec-structure-diff / xspec-structure-full / fgui）。

## 二、可行性结论（先给答案）

| 问题 | 结论 |
| --- | --- |
| 全量直迁当前底座 | **不可行**——三大缺口未补 |
| 增量迁移（补缺口后） | **可行且收益明确**——崩溃恢复/观测/单底座运维替代 tool-web 自研容错层 |
| 用 Workflow 方式还是会话方式 | **会话方式**（人机分轮交互是会话模型；Workflow 的静态编排与 FGUI 批次并发可作后续第二阶段） |

## 三、三大缺口（迁移前必须补）

| 缺口 | 现状 | 影响 | 补法 |
| --- | --- | --- | --- |
| ① 会话能力未对外 | conversations API 是宿主私有 REST，无 SDK、无契约文档 | tool-web 后端无从对接 | 底座把 conversations 契约化（chat-ui 文档第六章已列 6 接口）+ 直接 REST 调用（或后续 chat SDK） |
| ② workspace 隔离 | 底座全局单 `WORKSPACE_ROOT`；子 Agent 授权前缀固定（knowledge/source/.opencode/skills） | tool-web 每任务独立 workspace（skills 副本 + opencode.json + junction）无法平移 | **绕过方案**：全局 skills（`WORKSPACE_ROOT/.opencode/skills/` 共享，替代每任务副本同步）+ 任务子目录（`WORKSPACE_ROOT/tasks/<taskId>/`）+ 权限前缀扩展到任务子目录。目录级隔离替代根级隔离，架构不动 |
| ③ 模型选择 | 进程级单模型注册（demo provider 一个 model） | tool-web 设置页选模型（biangfeng 网关多模型）+ 每轮 override | 会话级：createConversation 已支持 agent.model，**注册多模型**即可（provider.models 数组扩容，小改）；轮级 override：不支持，但 tool-web 实际是"任务级选模型"（创建时探测+选定），会话级够用 |

## 四、白赚的能力（迁移即得）

1. **崩溃恢复**：tool-web 自研的 FAULT_MS/INCOMPLETE_GRACE_MS/sweep 续跑整套判定层可直接删除——底座内建（T54：SIGKILL 后重启自动接管，回合不丢）。
2. **持久化会话与任务记录**：SQLite（替代 opencode-data/web-state 双卷管理）。
3. **统一观测**：任务中心、token 用量/费用、失败记录页（宿主已有）。
4. **子 Agent 并发**：FGUI 美术"主 Agent 派 8 个子代理批次执行"模式 = 底座 delegate/delegate_background（模型自主调度）✓ 平移。
5. **技能加载**：子 Agent `read_workspace_file` 授权 `.opencode/skills` 前缀——与底座试用设计（gzh skill link 进 workspace）同构。

## 五、增量迁移路线（三阶段）

### 阶段 A：底座补口（约 1 天）

1. conversations API 契约文档化（以 server.mjs 代码为准固化 6 接口 + SSE 格式）
2. provider 注册多模型（config LLM_MODELS 列表，兼容现有单模型环境变量）
3. 权限前缀支持任务子目录（`tasks/<taskId>` 加入授权范围，策略化）

### 阶段 B：tool-web 适配层（约 1-2 天）

1. `createDurableChat()` 仿 `createOpenCode` 接口形状（12 个调用点零改动，只换 adapter 内部实现：REST + SSE 替代 OpenCode HTTP）
2. workspace 策略改造：skills 副本同步 → 全局共享目录；任务 workspace → `WORKSPACE_ROOT/tasks/<taskId>/`；opencode.json 权限 → 底座权限策略
3. 删除自研容错层（FAULT_MS/INCOMPLETE_GRACE/SWEEP）
4. 回归：单任务全流程（上传 → 基线确认 → 拆原子点 → 差异卡 → 校验 → 预览）+ 强杀恢复验证（对齐 T54 断言）

### 阶段 C（可选进阶）：FGUI 批次并发 Workflow 化

美术生成批次（主 Agent 认领/派发/校验）迁移为 Workflow 多节点 + delegate——获得跨批次重试预算与产物隔离。**仅在阶段 B 稳定后评估**。

### 架构图

```mermaid
flowchart TD
    subgraph 迁移前 [迁移前 tool-web]
        W1[React 页面] --> W2[Express 后端]
        W2 --> W3[createOpenCode 适配]
        W3 --> W4[OpenCode V2 容器]
        W4 --> W5[自研容错层]
    end
    subgraph 迁移后 [迁移后]
        N1[React 页面] --> N2[Express 后端]
        N2 --> N3[createDurableChat 适配]
        N3 --> N4[底座 conversations REST]
        N4 --> N5[统一执行底座 v0.3.0]
        N5 --> N6[内建崩溃恢复]
    end
```

## 六、风险与边界

| 风险 | 说明 |
| --- | --- |
| 会话树语义差异 | OpenCode children（prompt 树）在底座无直接对应；tool-web 实际只用作活动展示，可用 entries 替代——需逐点核对 12 个调用点 |
| workspace 权限等价性 | opencode.json 权限模型与底座 policy 前缀模型不同构（junction 写入边界等），阶段 B 需逐一映射验证，不能假设等价 |
| FGUI 长回合 | 单回合 25 分钟（美术批次），底座 attempt 超时 600s 需调大（run 级 timeout 配置） |
| 单宿主约束 | 底座全局单活动 Workflow 不影响会话模式（会话并发不受限）；FGUI Workflow 化后受单活动约束——批次是否算一个 Run 需设计 |
| 回归成本 | tool-web 无自动化测试兜底（server 5023 行手测为主），迁移回归靠人工脚本 |

## 七、建议

1. **先做阶段 A**（底座补口是通用能力，chat 契约 + 多模型 + 任务子目录对其他接入方同样有用——一举两得）。
2. 阶段 B 以"adapter 形状不变"为铁律（12 调用点零改动），把迁移风险压缩在 adapter 单文件内。
3. FGUI Workflow 化暂缓，等会话模式跑稳 + 有真实批次恢复需求再启动。

## 引用说明

- tool-web 实测：`server/opencode.mjs`（createOpenCode 全接口）、`server/index.mjs`（12 处 client 调用）、`server/workflow.mjs`（FGUI 三阶段与 workspace 准备）、`package.json`（@opencode/cli 2.4.3）、README（双容器架构）。
- 底座对应能力：`docs/项目接入指南.md`（v0.3.0）、T54 强杀恢复、`docs/web-ui-package化可行性分析.md`（conversations 契约六章）。
- 迁移先例：GameStudio 接入（adapter 单文件 + 业务脚本，t59 全链）。
