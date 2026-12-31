# anchor-vocab 说明

正式词表：`knowledge/Fgui/project-placement/anchor-vocab.json`

定位：`fgui_project_placement` 的**基线词表（数据文件）**。座位识别、复用候选的 role 匹配、大参照物 sanity 判断都从这里读词，脚本内不写死座位名、role 关键词或大参照词。按 `03-资源种类与替换.md` 的分工，它随基座包更换而重置；换基座只改这个数据文件，不改任何脚本。

## 一、文件格式

```json
{
  "seat_by_component": { "PlayerSelf": "self", "PlayerRight": "right", "PlayerTop": "top", "PlayerLeft": "left" },
  "seat_by_player_index": { "0": "self", "1": "right", "2": "top", "3": "left" },
  "role_keywords": { "牌面": ["牌面", "麻将", "卡牌", "牌"] },
  "big_reference_keywords": ["桌心", "盘面", "面板", "底板", "桌面"],
  "big_reference_name_hints": ["Desk", "Board", "BackView", "MainView"]
}
```

顶层是 JSON 对象，5 个键均为必需；脚本对每个键分别做类型校验，类型不符或为空即按「缺键」处理（置空 + WARN）。

## 二、字段说明

| 键 | 类型 | 读取方 | 用途 | 取值约束 |
| --- | --- | --- | --- | --- |
| `seat_by_component` | object（string → string） | `seat_map.py` → `anchors.py` / `check.py` / `solver.py` | 按宿主 XML 文件名（去扩展名 stem）判断元素属于哪个座位 | 值只能是 `self` / `top` / `left` / `right`（与 `anchors.schema.json` 的 `seat` enum 一致） |
| `seat_by_player_index` | object（string → string） | 同上 | 实例路径里匹配 `KW_BTNS_PLAYER_<n>` 时按索引 n 回退映射座位 | 键为数字字符串（`"0"`…`"3"`），值同上 |
| `role_keywords` | object（string → string[]） | `anchors.py` | 需求元素 `role` → 用于匹配基座组件/公用件描述的关键词列表，生成复用候选 `reuse_candidates.json` | 键是需求里的 `role` 原文；值为关键词数组；某 role 缺键时脚本回退为用 role 字面本身匹配 |
| `big_reference_keywords` | array（string） | `anchors.py` | 需求文本（role + 原句 + spatial region/quote）包含任一关键词时，该锚点按「大参照语义」进入几何 sanity 判断 | 关键词应指向桌心/盘/面板/底板类大参照，避免放入「牌桌」「上方」等普通方位词以免误报 |
| `big_reference_name_hints` | array（string） | `anchors.py` | 节点名包含任一片段时也按「大参照语义」进入 sanity 判断 | 用稳定名称片段（如 `Desk`），避免过于宽泛的片段（如 `Panel`）误伤小面板 |

## 三、加载与降级行为

加载发生在脚本 import 阶段，无缓存文件：

- `seat_map.py`：读取 `seat_by_component`、`seat_by_player_index` → 模块常量 `SEAT_BY_COMPONENT`、`SEAT_BY_PLAYER_INDEX`。
- `anchors.py`：读取 `role_keywords`、`big_reference_keywords`、`big_reference_name_hints` → 模块常量 `ROLE_KEYWORDS`、`BIG_REFERENCE_KEYWORDS`、`BIG_REFERENCE_NAME_HINTS`。

文件缺失、JSON 解析失败、或某个键类型不对/为空时：脚本向 stderr 输出 `[WARN] anchor-vocab.json 缺失...（<section> 置空）` 并**置空该表继续运行**（宁可空不可猜）。此时：

- 座位识别失效（`seat` 为 `null`，检查/求解按同座位匹配锚点的能力降级）；
- `big_reference_keywords` / `big_reference_name_hints` 为空时，没有任何锚点会被判为大参照语义，`sanity` 全部落到「非大参照」的 pass 口径；
- 涉及座位、大参照的结论必须标注「词表缺失，未做锚点识别」，相关 sanity 断言按未识别口径解读。

## 四、各项如何被使用

### 1. 座位映射

- `anchors.seat_for(instance_path, xml_path)`：先看 `xml_path` 的 stem 是否在 `seat_by_component`；否则在 `instance_path` 里匹配 `KW_BTNS_PLAYER_(\d+)`，用 `seat_by_player_index`。
- 结果写入 `anchors.json` 每条锚点的 `seat` 字段（`self/top/left/right` 或 `null`）。
- `check.py` / `solver.py` 的 `seat_for_target(target_xml)` 直接按目标 XML 的 stem 查 `seat_by_component`，用于解析锚点时优先匹配同座位的锚点，避免跨座位串用。

### 2. role 关键词

`anchors.py` 生成复用候选时，对每个需求元素的 `role`，在 `base_knowledge.md` / `base_index.json` / `interface_catalog.json` 的组件描述和 `usage_rule.suitable_for` 里找关键词命中；命中即把候选纳入 `reuse_candidates.json` 供代理选择。

### 3. 大参照 sanity 判断

`anchors.py` 的 `compute_sanity` 依据 `02#八`：

- `big_claim = 文本包含任一 big_reference_keywords OR 节点名包含任一 big_reference_name_hints`；
- 判为大参照后检查几何量级/位置是否匹配语义角色：
  - 面积占比（相对画布）< 1% → review；
  - 中心 x 偏离画布中心 > 画布宽 5% → review；
  - 中心 y 偏离画布中心 > 画布高 10% → review；
- 不满足则 `sanity.status = "review"`，并在 `reason` 里给出实测偏差；`review` 锚点在 `check.py` 中不得作为唯一布局参照（S6-11 / 06#一）。
- 不命中大参照语义的锚点直接 `pass`（例如 `KW_Txt_Game_Name`）。

## 五、当前数据来源

- **座位映射**：来自 `resources/fgui/fgui_game_42355` 与 `resources/fgui/fgui_game_10001` 的 `YunNanMahPlayerView` 实例父链：
  - `KW_BTNS_PLAYER_0 → PlayerSelf(self)`、`KW_BTNS_PLAYER_1 → PlayerRight(right)`、`KW_BTNS_PLAYER_2 → PlayerTop(top)`、`KW_BTNS_PLAYER_3 → PlayerLeft(left)`；
  - 各座位的 `*Base` 组件（`PlayerSelfBase` / `PlayerRightBase` / `PlayerTopBase` / `PlayerLeftBase`）随主组件同座位。
- **大参照词**：来自 `02-对齐与成组.md#八`（桌心/盘面/面板/底板）与 `supplement-工程手工补充事实.md`（骰盘、轮转盘、桌心盘等别名），并补充「桌面」「牌桌中央」覆盖实际文案。
- **role 关键词**：覆盖现有 draft 中出现的 17 个 role（倒计时/动画/头像/底板/手牌/按钮/控件/提示/数值/文本/显示对象/标题/横幅/牌组/牌面/箭头/面板），按 `base_knowledge.md` 公用件描述（操作按钮/用户头像等）与组件通用描述整理。
- 注：git 历史中没有旧版 `anchor-vocab.json`（只有本文档说明缺失），当前内容为按工程与知识文档重建的基线。

## 六、什么时候需要更新

| 变动场景 | 要不要改 | 改哪里 |
| --- | --- | --- |
| 换基座包（组件命名/座位结构不同） | 必须重置 | 按新工程的座位父链与知识库重写 `seat_by_component` / `seat_by_player_index`，按新组件描述复查 `role_keywords` 与 `big_reference_*` |
| 新需求出现新的 `role` 取值 | 按需 | `role_keywords` 追加该 role 的关键词（缺键时默认只用 role 字面匹配） |
| 出现新的大参照叫法/别名 | 按需 | `big_reference_keywords` 追加；工程级的个别别名优先写进 `supplement-工程手工补充事实.md`，不删基线词 |
| 新增座位类组件（如把座位拆出新组件） | 按需 | `seat_by_component` 追加 组件stem → 座位 |
| 每次普通落位任务 | 不需要 | 不动 |

## 七、自检方法

- 改完后在工作区根执行：`python -X utf8 -B -c "import sys; sys.path.insert(0, '.opencode/skills/fgui/fgui_project_placement/scripts'); import seat_map, anchors; print(len(anchors.ROLE_KEYWORDS), seat_map.SEAT_BY_COMPONENT)"`，不应出现 `[WARN] anchor-vocab.json` 字样。
- 也可以直接跑 `python -X utf8 -B .opencode/skills/fgui/fgui_project_placement/scripts/check.py --self-check`（应只输出 `SELF-CHECK PASS`）。
- JSON 必须保持 UTF-8 编码、合法 JSON、五个键齐全；修改后建议用 `python -m json.tool knowledge/Fgui/project-placement/anchor-vocab.json` 复核格式。

## 参考

- `.opencode/skills/fgui/fgui_project_placement/scripts/seat_map.py`
- `.opencode/skills/fgui/fgui_project_placement/scripts/anchors.py`
- `.opencode/skills/fgui/fgui_project_placement/scripts/check.py`
- `.opencode/skills/fgui/fgui_project_placement/scripts/solver.py`
- `knowledge/Fgui/project-placement/02-对齐与成组.md`（`02#八`）
- `knowledge/Fgui/project-placement/03-资源种类与替换.md`（基座词表两层职责）
- `knowledge/Fgui/project-placement/06-验收知识.md`
- `knowledge/Fgui/project-placement/supplement-工程手工补充事实.md`
- `resources/fgui/fgui_game_42355`、`resources/fgui/fgui_game_10001`
