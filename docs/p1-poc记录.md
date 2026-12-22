# P1 POC 记录：统一 Harness 与原子派发

> 结论：**P1 两闸门全部通过**。统一 Harness 形态成立；事务化派发路线 B 可行。可以进入 P2。

## 一、P1 统一 Harness POC（tests/p1-unified-harness-poc.mjs，✅ 通过）

验证内容与结果：

| 验证项 | 结果 |
| --- | --- |
| ManagedAgentService 接收宿主已有 harness/root（单一 agent.sqlite） | ✅ 构造参数 { harness, root, cwd, models } |
| SubagentTasksExtension（AgentAnchor/AgentReporter 任务）装入业务 registry | ✅ |
| 命名 Managed Agent：spawn → 执行 → pendingReports → markReportDelivered | ✅ |
| 私有子 Agent：spawnPrivate + waitForReport，报告不进 pendingReports | ✅ 不污染主聊天 |
| 命名 agent 追加任务：send("name", "message") | ✅ |
| 状态查询：status("name")（含 conversationId 持久子会话） | ✅ |
| 受限工具集：spawn config.extensions 传扩展对象数组，CodingTools 不生效 | ✅ |

### POC 中确认的关键事实（接入约束）

1. **`harness.resume()` 必须显式调用**：ghita 的 openManagedAgentRuntime 内部调用它；直接 new ManagedAgentService 时漏掉会导致调度器 paused、子任务全部 pending（POC 首版踩坑，inspect 显示 scheduling: paused）
2. **spawn 的 config.extensions 必须传扩展对象数组**（Extension[]）：传名字数组会因 configure 内部 `names(items) = items.map(item => item.name)` 产生 [undefined] 触发 strict JSON 错误。settings.extensions（HarnessOptions）则相反，按名字数组
3. **spawn 时必须显式给 model 与 thinkingLevel**（thinkingLevel 可传 null）：rootAgent 缺省值可能为 undefined 导致 configure 序列化 strict JSON 错误
4. **Harness.open 需要传 env**（NodeExecutionEnv）：ghita runtime 同款；缺失会影响子会话执行
5. **harness.close(ctx)** 需要 context 参数
6. status(name) 按名查询单个 agent；send(name, message) 为位置参数

## 二、P1.7 原子派发 POC（tests/p17-atomic-dispatch-poc.mjs，✅ 通过，路线 B 定案）

| 验证项 | 结果 |
| --- | --- |
| 100 次相同 dispatchKey 并发提交 | ✅ 只创建 1 个任务，99 次查重命中 |
| 崩溃恢复后（重开 SQLite）相同 key 派发 | ✅ 命中已有记录，taskId 跨重启一致 |

路线 B 实现：`dispatchInTx(conversation, key, payload)`——conversation.commit 单事务内「查 DispatchDoc.dispatched[key] → 命中返回既有 taskId；未命中 → tx.createTask + 写入记录」。原子性由 pi-durable 事务保证（任务创建与派发记录同 commit 生效或同回滚），与 lib/v3.mjs backgroundInTx 的 requestId 去重模式同源。

DispatchDoc：kind "poc.dispatch"（P2 正式化为 app.dispatch）、conversation scope、checkpointWhen false。

## 三、对 P2 的输入

1. dispatch.mjs 直接以本 POC 的 dispatchInTx 为骨架，正式化 DispatchDoc（kind app.dispatch）并迁移入 lib/agent-execution/
2. spawn/config 的扩展对象数组约定写入 permissions.mjs（受限工具集按扩展对象注入）
3. resume() 语义进入 P2 的启动清单检查（Adapter 初始化必须确认调度器已启动）
4. 三层成功语义（P2 reports.mjs）：ghita Reporter 的 completed ≠ Skill 成功——Adapter 在 waitForReport 之后必须校验产物

## 引用说明

1. ghita 源码核对：service.ts（ManagedAgentServiceOptions 接收宿主 harness/root、#spawn 的 configure 组装）、runtime.ts（openManagedAgentRuntime 的 resume 与 env/settings 装配）、state.ts（ManagedAgentsDoc v2、checkpointWhen 已内置）
2. 本工程先例：lib/v3.mjs backgroundInTx（事务内查重 + 创建任务 + 写记录）
3. 测试文件：tests/p1-unified-harness-poc.mjs、tests/p17-atomic-dispatch-poc.mjs
