# Web UI Package 化可行性分析（修订版：聊天框 UI 方向）

日期：2026-12-23（修订）　基线：v0.3.0　性质：方案分析（未实施）

> 修订说明：初版基于"聊天 UI 绑死宿主私有 API"的判断得出"不建议封装"结论。源码实测推翻该判断（app.js 仅依赖 conversations/info 两组 API，宿主扩展在独立文件），且需求方确认目标就是**聊天框 web-ui 的复用**。本文按修正后事实重新分析。

## 一、UI 分层现状（源码实测）

| 文件 | 行数 | 依赖 API | 定性 |
| --- | --- | --- | --- |
| public/app.js | 2233 | `/api/conversations/*`（列表/创建/消息/SSE/abort/fork）+ `/api/info` + `/api/crash`（演示用） | **聊天框核心** |
| public/v3.js | 256 | 任务中心/记忆/知识库状态展示 | 宿主扩展 |
| public/failures.js | 93 | `/api/tool-failures` | 宿主扩展（独立页面） |
| public/index.html | 247 | 挂载上述三者 | 宿主编排页 |
| public/style.css | 2142 | — | 全站样式 |

关键事实：**文件级天然分层已存在**。聊天核心（app.js）与宿主扩展（v3/failures）零交叉引用；宿主特有能力经 index.html 编排组合，不在核心代码里。

## 二、结论（先给答案）

| 问题 | 结论 |
| --- | --- |
| 聊天框 UI 封装成 package | **可行且推荐**——耦合面小且边界天然 |
| 单包还是多包 | **单包 `@pi-durable-bot/chat-ui`**，不按模块拆分 |

## 三、为什么可行

1. **API 契约面小且已稳定**：聊天核心只依赖 6 个接口（列表/创建/提交消息/SSE 事件流/中止/分叉 + info）。这套契约自 v1 起在跑、经多轮验收，本身就是底座"聊天会话服务"的对外能力。
2. **消费者真实存在**：各业务项目（GameStudio/MahjongRuleKB/AIGameHot）内嵌"与底座对话"的聊天框 = 把底座同时当聊天后端与执行后端；宿主自己也改为消费包（I3 精神：宿主不维护两套实现）。
3. **零重构成本路径**：文件原样搬迁（无构建、原生 JS），宿主 staticAssets 改指包内路径——与 durable-workflow 的 I1-I3 迁移完全同构，已有成功先例（13 个 shim + 宿主切换，回归全绿）。

## 四、为什么单包（不按模块拆多包）

- **聊天核心内部无模块边界**：会话状态、消息流渲染（SSE 视图模型）、输入框状态、附件提交是同一状态机驱动的强耦合整体；按"会话列表/消息流/输入框"拆包 = 重写前端（约 2233 行命令式 DOM → 组件化），违反冻结纪律。
- **有边界的部分用子路径导出即可**：宿主扩展（v3 任务中心、failures 页）留在宿主编排层，不进包；未来若有人要"裸聊天框"，包 exports 主入口即全部。
- 类比：拆包要沿**已有的缝**下手——现在唯一的缝在 app.js 与 v3/failures 之间（文件级），不在 app.js 内部（无级缝）。沿不存在的缝切割，切出来的不是模块是碎片。

## 五、实施清单（约半天）

| 步骤 | 内容 | 对应先例 |
| --- | --- | --- |
| 1 | `git mv public/app.js public/style.css → packages/chat-ui/src/`；包 package.json（private、无构建、exports 直指 .js/.css） | I1-I3 迁移 |
| 2 | 宿主 staticAssets 改指包内文件；index.html 留宿主（继续编排 v3/failures） | I3 宿主切换 |
| 3 | 包内新增 `demo.html`（最小聊天框页，只链 app.js）——即"裸聊天框"用法示范 | 新增 |
| 4 | 契约文档：6 接口 + SSE 事件格式（view 快照 + ping）+ 同源 Basic 认证语义 + 可选项（crash 演示接口） | 新增（本文件第六章） |
| 5 | 回归：宿主页面手动冒烟（会话/消息/SSE/附件/abort）+ `npm run check` | 惯例 |
| 6 | 发布：随下一 Release 附 chat-ui tarball（与 workflow-client 同目录分发） | v0.3.0 分发模式 |

## 六、chat-ui 后端契约（消费方需实现的全集）

| 接口 | 方法 | 用途 |
| --- | --- | --- |
| `/api/conversations` | GET/POST | 会话列表 / 新建 |
| `/api/conversations/:id/messages` | POST | 提交用户消息（含附件 base64、requestId、steer/followUp 模式） |
| `/api/conversations/:id/events` | GET(SSE) | 视图快照流（view 事件 + 15s ping），驱动消息流/任务状态渲染 |
| `/api/conversations/:id/abort` | POST | 中止当前回合 |
| `/api/conversations/:id/fork` | POST | 从某条消息分叉新会话 |
| `/api/info` | GET | 模型标签等状态栏信息 |
| 会话归档/删除/切换 | REST | 列表管理（宿主已实现，消费方可裁剪） |

认证：同源校验（非 GET）+ 可选 Basic（口令只放消费方服务端）。参考实现 = pi-durable-assistant server.mjs（接口形状以代码为准，本表为索引）。

## 七、风险与边界（诚实声明）

| 风险 | 说明 |
| --- | --- |
| 定制深度有限 | 单体 app.js + 单一 style.css：消费方可做 CSS 变量级换肤与布局微调；**深度改交互 = fork 或重写**。这是封装"现状 UI"的固有边界，文档需明示 |
| SSE 视图模型与底座耦合 | view 事件快照格式（entries/model 结构）是底座会话模型的一部分——chat-ui 的消费方后端要么是底座本身，要么需实现同构视图模型（成本高）。**实际上第一消费者群 = 直连底座的项目** |
| 2233 行单文件后续演进 | 包内演进仍受无模块化约束；重大 UI 改版时再评估组件化（届时是真实需求驱动） |
| crash 演示接口 | 契约中标可选；消费方后端可 404 |

## 八、与 workflow-panel 的关系

Workflow 面板（初版分析方案 C）与聊天框是**两条独立封装线**：聊天框面向"对话能力输出"，面板面向"任务执行可视化"。互不阻塞；面板仍按原触发条件（第二个接入项目出现）启动。

## 引用说明

- 实测数据：public/ 文件统计与 API 引用 grep（app.js 8 处 fetch、6 组接口；personal/knowledge/wechat 引用为 0——推翻初版判断）；index.html 脚本挂载结构（2026-12-23，main）。
- 实施先例：durable-workflow I1-I3 迁移（docs/i0-package-boundary-audit.md）、v0.3.0 Release 分发模式（docs/项目接入指南.md 第 03 章）。
- 契约参考实现：server.mjs conversations 路由与 SSE 推送实现（streamEvents/simplifyView）。
