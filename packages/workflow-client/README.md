# @pi-durable-bot/workflow-client

统一持久化执行底座的 TypeScript 远程客户端。**只负责 HTTP 调用与轮询，不承担任何 Workflow 执行逻辑**，不依赖 Durable、Workflow Core、SQLite 等运行时库。

## 安装（本地引用阶段）

```bash
# 仓库内 Monorepo / 本地路径引用（尚未发布 npm）
npm i ../pi-durable-assistant/packages/workflow-client
```

## 快速上手

```ts
import { WorkflowClient, waitForCompletion, watchEvents } from "@pi-durable-bot/workflow-client";

const client = new WorkflowClient({
  baseUrl: "http://127.0.0.1:3000",
  projectId: "GameStudio",            // 自动随请求携带（run 归属与隔离维度）
  username: process.env.WORKFLOW_USERNAME,  // Basic 认证——只保存在项目服务端，不进浏览器
  password: process.env.WORKFLOW_PASSWORD,
});

// 发起（requestId 幂等：网络重试复用同一键，不重复创建）
const run = await client.start({
  workflowId: "game-design.workflow.js",   // 必须是 .workflow.js 注册脚本
  requestId: "game-design-task-001",
  args: { gameType: "puzzle", theme: "海洋世界" },
});

// 轮询至终态（completed/failed/cancelled/interrupted；超时抛 WaitForTimeoutError）
const result = await client.waitForCompletion(run.runId, { timeoutMs: 600_000 });

// 产物（限本 Run 隔离目录）
const artifacts = await client.listArtifacts(run.runId);
const doc = await client.readArtifact(run.runId, "doc/design.md");

// 增量事件流
for await (const event of watchEvents(client, run.runId, { signal })) {
  console.log(event.sequence, event.type, event.nodeId ?? "");
}
```

## 能力清单

| 方法 | 功能 |
| --- | --- |
| `listWorkflows()` | 获取可用工作流（注册白名单） |
| `start({workflowId, requestId?, args?, projectId?})` | 发起工作流（网络级重试复用 requestId） |
| `listRuns({projectId?, limit?})` | 获取项目运行历史 |
| `getRun(runId)` | 查询运行详情 |
| `getEvents(runId, {after?})` | 获取增量执行事件 |
| `listArtifacts(runId)` | 获取产物列表 |
| `readArtifact(runId, path)` | 读取产物内容（文本，≤512KB） |
| `cancel(runId)` | 取消任务（终态返回 409） |
| `waitForCompletion(runId, {timeoutMs?, intervalMs?, signal?})` | 轮询直至终态 |
| `watchEvents(runId, {fromSequence?, intervalMs?, signal?})` | 持续获取增量事件（async generator） |

## 关键语义

- **幂等**：`requestId` 是幂等键；`start()` 网络级重试（3 次）复用同一 requestId，服务端按 `projectId + requestId` 组合隔离去重。
- **停止轮询 ≠ 取消任务**：`waitForCompletion` 超时/中止后服务端任务仍在运行；需要停止请显式 `cancel()`。
- **归属**：Run 记录 projectId 后，请求必须声明同一 projectId（严格模式，不声明/不符均 403）。
- **单活动门禁**：存在未终结 Run（含取消未确认/stop_failed）时 `start()` 返回 409。
- **错误**：HTTP 非 2xx 抛 `WorkflowApiError`（`status`/`isConflict`/`isForbidden`/`isNotFound`）。

## 构建

```bash
npm run build   # tsc → dist/（NodeNext ESM + d.ts）
npm test        # 构建 + 真实 HTTP 服务验收（faux，无需 API Key）
```
