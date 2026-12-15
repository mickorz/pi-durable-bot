# 集成分析：把 1-diff-baseline-skill 接入 pi-durable-assistant

## 一、背景与目标

目标：让 pi-durable-assistant（下称「小助手」）能够使用 OpenCode 格式的技能 `1-diff-baseline-skill`（位于本工程 `skills/xspec-structure-diff/1-diff-baseline-skill/`，已通过 junction 链接进来）。

该技能的作用：对照已有知识库推荐一个基线并等待用户确认，是「差异结构化」流程的第 1 步。

## 二、技能解剖：它到底是什么

类比理解：OpenCode 技能像**一份带工具箱的施工图纸**——图纸（SKILL.md 的指令）、工具箱（scripts 脚本和 references 参考文件）、施工现场（一个有文件系统的工程目录）。三者缺一不可。

`1-diff-baseline-skill` 的实际构成：

| 组成 | 内容 | 说明 |
| --- | --- | --- |
| SKILL.md | 2734 字节正文 | frontmatter 含 name 和 description，正文是执行步骤 |
| 依赖的参考文件 | `../references/rules.md` | 路径定义，技能第一步就要读它 |
| 产物要求 | 写入 `xtemp/<玩法名>/diff/baseline.md` | 推荐基线、短名、依据、状态「待确认」 |
| 家族资源 | scripts 下 11 个 js 校验脚本、tools 下 rule-studio.exe、yaml 流程 | 同家族其他技能用到，本技能不直接调用但流程上相关 |

正文的操作全是**文件读写**：读全文基线和差异库的 `index.md`、写入 `xtemp` 下的产物文件、停下来等用户确认。

## 三、关键差距：执行环境对比

类比：小助手现在**有眼睛没有手**——能看懂图纸，但拿不了工具。

| 能力 | OpenCode 原宿主 | 小助手现状 | 差距 |
| --- | --- | --- | --- |
| 读技能全文 | 天然支持 | 无文件读取工具，读不到 | 需补读取工具 |
| 读 references 和基线文件 | 有文件读取 | 无 | 需补 |
| 写产物文件（xtemp） | 有文件写入 | 无 | 需补 |
| 跑 scripts 脚本 | 有 shell | 无 | 需补（本技能暂不需要） |
| 停下来等用户确认 | 宿主交互 | 有现成机制（submission、任务中心） | 已具备 |
| 检索已有知识库 | 文件遍历 | 有 search_knowledge（仅限 OBSIDIAN 白名单） | 可部分复用 |

结论：**只导入技能文本（方式 B）或只加只读工具（方式 A）都跑不通这个技能**，因为它的核心动作是写产物文件。要真正执行，必须走方式 C 的最小子集。

## 四、三种集成方式对比

```mermaid
flowchart TD
    A[OpenCode 技能目录] --> B{选择集成方式}
    B --> C[方式A 只读技能工具]
    B --> D[方式B 导入任务中心]
    B --> E[方式C 受控文件环境]
    C --> F[能读懂 不能写产物 适合纯指导型]
    D --> F
    E --> G[完整执行 1-diff 可跑通]
```

### 方式 A：加只读技能工具（成本最低）

给 Agent 加 `list_project_skills` 和 `read_project_skill` 两个工具，限定只能访问 `./skills` 目录下的 SKILL.md。

- 优点：改动小、只读安全、保留 OpenCode 原格式、junction 实时同步
- 缺点：只能「读懂」，1-diff 要求的读写文件动作执行不了
- 适合：纯指导型技能（比如「code review 清单」这类只需要按步骤思考的）

### 方式 B：导入任务中心技能库（SkillsDoc）

把 SKILL.md 的 frontmatter 和正文转成一条技能写入任务中心。

- 优点：零代码，界面上可管理（批准、撤回）
- 缺点：正文 2734 字符接近 4000 上限；**快照式**——源文件更新后要重新导入；同样执行不了文件操作；还会丢失对 references 的引用能力
- 适合：一次性的短指令型技能

### 方式 C：受控文件环境（真正可执行）

给 Agent 补三个受限工具：`read_workspace_file`、`write_workspace_file`、`list_workspace_files`，工作目录映射到 xc-spec-clarify 工程（基线库和 xtemp 产物都在那里）。

- 优点：技能原样执行，读 references、写 baseline.md、等确认全部跑通；工具带路径校验，边界可控
- 缺点：改动最大；引入文件写入面，需要防提示注入和路径穿越
- 适合：本技能这类以文件为输入输出的流程型技能

## 五、推荐路线：分三步走

1. **第一步（方式 A）**：加只读工具，让 Agent 能列出并读取 skills 目录的全部技能。立刻可用，所有技能至少「能看懂」
2. **第二步（方式 C 最小子集）**：加受限的 `read_workspace_file` 和 `write_workspace_file`，工作目录指向 `E:\WorkProjects\xc-spec-clarify`，只放行 `xtemp/` 写入、放行基线库目录读取
3. **第三步（按需）**：跑通 1-diff 后，家族后续技能（2 拆原子点、3 写卡、4 覆盖检查）涉及 scripts 校验脚本时，再考虑加受限的 `run_script` 工具（白名单执行 scripts 目录下的 js）

不建议单独用方式 B 处理这个技能：写不进产物，Agent 只会「演一遍」。

## 六、实施细节

### 方式 A 的工具实现要点（lib/agent.mjs 追加）

```typescript
const SKILLS_DIR = join(import.meta.dirname, "..", "skills");

// 防路径穿越：解析后必须仍在 SKILLS_DIR 内
function safeSkillPath(relative) {
    const full = resolve(SKILLS_DIR, relative);
    if (!full.startsWith(resolve(SKILLS_DIR))) throw new Error("路径越界");
    return full;
}

const readProjectSkill = defineTool({
    name: "read_project_skill",
    description: "读取 skills 目录下某个 OpenCode 技能的 SKILL.md 全文",
    parameters: Type.Object({ path: Type.String() }),
    replay: "safe",
    execute: async ({ path }) => {
        const full = safeSkillPath(path);
        if (basename(full) !== "SKILL.md") throw new Error("只能读 SKILL.md");
        return { output: [{ type: "text", text: await readFile(full, "utf8") }] };
    },
});
```

配套 `list_project_skills` 用 `readdir` 递归列出所有 SKILL.md，返回路径加 frontmatter 里的 name 和 description。

### 方式 C 的边界设计

| 边界 | 规则 |
| --- | --- |
| 读取范围 | xc-spec-clarify 工程内的基线库、references、index.md |
| 写入范围 | 仅 `xtemp/` 子树（技能产物约定位置） |
| 路径校验 | resolve 后必须落在允许前缀内，拒绝 `..` 和绝对路径 |
| 禁止内容 | 不执行脚本、不碰 `.git`、不碰 `.env`（复用 knowledge.mjs 的 DENY 思路） |
| 审计 | 每次写入把路径和字节数作为工具输出回给模型，天然进入对话记录 |

### 方式 B 的转换脚本要点（如果仍要导入）

读 frontmatter 的 name 和 description，正文作为 body；超 4000 字截断并附「全文见 read_project_skill」提示；在 SkillsDoc 里加来源标注，避免和源文件失同步。

## 七、风险与注意事项

1. **提示注入**：1-diff 的输入是用户上传的需求原文，恶意原文可能诱导 Agent 乱写文件。缓解：write 工具只放行 `xtemp/`，越界直接拒绝
2. **确认机制别丢**：技能第 2 步「等待用户确认基线」要映射到小助手的天然交互（Agent 停下来问，用户在聊天里确认），不要做成自动确认
3. **基线库位置要先定**：技能假设「已有差异库」在工程里可遍历。接入前先确认基线库目录，把它加入读取白名单
4. **junction 是双刃剑**：源工程更新技能，小助手立刻可见（好事）；但如果哪天删了链接目标，工具要友好报错而不是崩
5. **版本对应**：Pi Durable 仍是实验性 API，升级版本后 defineTool 签名要对 README 复核（1.2.0 曾把工具结果 content 改名 output）

## 八、验收清单

- [ ] Agent 能列出 skills 目录全部技能（含嵌套的 1-diff-baseline-skill）
- [ ] 能读出 1-diff SKILL.md 全文和 references/rules.md
- [ ] 给它一份测试需求原文，它推荐基线并停下来等确认
- [ ] 用户确认后，`xtemp/<玩法名>/diff/baseline.md` 出现且格式符合技能要求
- [ ] 故意给一个 `../` 路径，工具拒绝
- [ ] 杀进程重启后，已完成步骤不重跑（检查点生效）

## 引用说明

1. 技能源文件：`skills/xspec-structure-diff/1-diff-baseline-skill/SKILL.md`（链接自 E:\WorkProjects\xc-spec-clarify\.opencode\skills）
2. 小助手工具定义参考：`lib/agent.mjs`（defineTool 模式）、`lib/personal.mjs`（技能与记忆的批准机制）、`lib/knowledge.mjs`（路径白名单与拒绝规则）
3. Pi Durable 工具系统：node_modules/@earendil-works/pi-durable/README.md
4. 同目录文章：如何用 Pi Durable 构建能在崩溃后恢复的 Agent（replay safe 与工具重放机制）
5. exe.dev 部署教程（CodingTools 与 workspace 的文件工具形态）：https://exe.dev/deploy/pi-durable
