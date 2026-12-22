# 更新日志（CHANGELOG）

本项目遵循"底座按需演进"原则：底座阶段已完成集中建设（v0.2.0/v0.3.0 冻结），此后小版本迭代仅修复实际业务触发的缺陷。

## v0.3.0（2026-12-22）统一执行底座 · 跨项目接入就绪

发布物：
- Workflow REST API（七接口：启动/历史/详情/事件/产物/取消 + 注册清单）
- `@pi-durable-bot/workflow-client` 0.1.0（TypeScript SDK，零运行时依赖，tarball 分发 + SHA256 校验）
- 跨项目接入指南（docs/项目接入指南.md）
- GameStudio 首个真实业务接入案例（游戏需求文档生成，真实模型全链验收 t59）

契约收口（I5 评审四项）：
- 幂等键按 projectId + requestId 组合隔离（事务内判定）
- 取消终态保护结构化映射 409
- 脚本白名单统一 *.workflow.js 后缀
- 单活动门禁（含停止未确认）入原子启动事务

## v0.2.0（2026-12-22）统一持久化执行底座稳定基线

P0–P5.6 全程：
- 统一 Harness 执行底座、权限与产物隔离、持久化崩溃恢复（T54 真实 SIGKILL 验收）
- 取消与重试控制（stop_failed 不自动重试）、真实业务 Workflow（公众号文章产物交付）
- 日常聊天入口（run_workflow / workflow_status / workflow_cancel）
- 单活动 Run 约束（T56）与 Attempt 台账（T57）
- 工具结果字段名修复（content → output，全工具链生效）

## v0.2.0 之前

见 docs/ 下 P5 系列专项报告（p5-2-3-A 至 p5-6 各批次）与 SPEC.md 历史段落。
