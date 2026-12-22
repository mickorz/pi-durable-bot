# I0 Package 边界与宿主依赖审计

日期：2026-12-22　基线：v0.2.0（main 26776d5）

## 一、审计结论

**采用单运行时包 `@pi-durable-bot/durable-workflow`，不拆 durable-execution / durable-workflow 两包。**

依据（import 图实测）：

| 方向 | 边数 | 具体边 |
| --- | --- | --- |
| execution → workflow | 3 | dispatch→durable-persistence（AttemptDoc/WorkflowRunsDoc）；runner→subagent-tools；work-task→durable-persistence、subagent-tools |
| workflow → execution | 3 | durable-runner→policy/runner；production→dispatch；subagent-tools→permissions |

双向共 6 条耦合边。拆两包需反转至少 3 处已验收逻辑（违反"只搬迁不改逻辑"纪律）。
单包与最终架构图一致：深度接入（MahjongRuleKB 等）本就只 import 一个
`@pi-durable-bot/durable-workflow`。未来出现"只要执行不要工作流"的真实消费者再拆。
`workflow-client` 仍按计划独立成包（I5，纯 HTTP 无运行时依赖）。

## 二、宿主耦合审计（全部解除或随迁）

| 耦合点 | 处置 |
| --- | --- |
| `subagent-tools → ../project-skills.mjs`（safeResolve/ensureInsideReal） | project-skills.mjs（346 行，纯 pi-durable/pi-schema/node 依赖）随迁入包，`../project-skills.mjs` 相对路径不变 |
| `process.env / import.meta / 模块路径依赖` | 实测为 0——14 个运行时文件无环境与路径耦合 |
| `agent.mjs` 消费面 | 5 处 import 切换到包路径（project-skills/work-task/subagent-tools/production ×2） |
| 模块级单例（production.runtime、subagent-tools.setPolicyRootId） | shim 与直连均解析到同一包内模块实例，单例保持（T52 实证） |

## 三、兼容策略

- **lib 旧路径保留为 re-export shim**（13 个：agent-execution×8、workflow×4、project-skills×1），
  全部既有测试与引用零改动（I3 要求"保留原有功能与测试"的最小代价实现）。
- **不启用 npm workspaces**：bot 经相对路径消费包；运行时依赖经目录向上解析到仓库根
  node_modules（pi-durable 1.8.0 / @pi-agentic-workflow core file: 链接），零 install 风险。
  I4/I5（HTTP API + client SDK）需要跨仓库安装时再启用 workspaces 或发布。
- package.json（private，type:module，无构建，exports 直指 src/*.mjs）与 src/index.mjs
  （42 个具名导出）已就位，`main`/子路径 exports 供未来 file: 引用。

## 四、搬迁清单

```
packages/durable-workflow/src/
  index.mjs                     新增（公共面）
  project-skills.mjs            git mv 自 lib/
  agent-execution/×8            git mv 自 lib/agent-execution/（目录结构原样，相对 import 零改动）
  workflow/×4 + scripts/        git mv 自 lib/workflow/（含样例 workflow 脚本）
scripts/check.mjs               新增（39 文件语法门禁，替代显式清单）
lib/                            13 个 shim + agent.mjs 改 import
```

## 五、回归记录

- `npm run check`：39 文件通过
- `node --test tests/project-skills.test.mjs`：通过
- faux 专项：b1-b4 / T10 / T25 / T52 / T12 / T16 通过
- 真实模型全链：T13（openAgent→run_workflow→Core→子 Agent 写盘→产物校验）通过
- T12/T13/T16 的 `.content[0].text` 断言修正为 `.output[0].text`
  （2717382 text() 契约修复的遗留测试断言，main 上预存回归，与搬迁无关）

## 六、遗留登记（不阻塞）

- t12 的 ENV-BLOCKED 项（Windows symlink 权限）为历史环境限制
- T54/T55/T56/T57 等长耗时真实模型测试按约定跳过本轮全量回归
