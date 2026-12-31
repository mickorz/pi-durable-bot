# FGUI 统一知识库

本目录集中存放 FGUI 各 skill 复用的领域知识，按消费领域分类：

| 子目录 | 消费 skill | 内容 |
|---|---|---|
| `base-extraction/` | `fgui_base_extractor` | 基座工程架构、麻将领域规则、番型皮肤、能力补充 |
| `delivery-generation/` | `fgui_delivery_generator` | 交付决策、控制器状态、界面归属、资源与规则索引 |
| `project-placement/` | `fgui_project_placement` | 资源复用、对齐、资源形态、包规范、组件、验收与工程补充事实 |
| `art-generation/` | `fgui_art_generator` / `fgui_art_generator_photoCraft` | 美术提示词、文本样式、route_rules、PhotoCraft 部署配置 |

维护规则：
1. 知识文件按消费领域放子目录，不放根目录；
2. 至少两个领域共用且内容一致才建 `common/`；
3. 各 skill 内不再保留独立 knowledge 副本；
4. `knowledge/Fgui` 不参与 xspec 基线库候选扫描，不含 `index.md`。
