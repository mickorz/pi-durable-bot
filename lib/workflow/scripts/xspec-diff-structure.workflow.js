// 差异结构化 Workflow（P3 集成脚本）：1-diff 基线推荐 → 并行三规则分析 → Join 汇总。
// 部署形态：P4 将此脚本放 workspace（如 .opencode/workflows/）；P3 期先随工程内置验证引擎闭环。
export const meta = {
	name: "xspec-diff-structure",
	description: "差异结构化：基线推荐 → 胡牌/吃碰杠/结算三规则并行分析 → 汇总",
	phases: [{ title: "baseline" }, { title: "parallel-rules" }, { title: "summary" }],
}

phase("baseline")
const baseline = await agent(
	`对照已有知识库推荐基线并等待确认。原文：${args?.requirement ?? "（未提供）"}。输出：推荐基线目录与短名。`,
	{ label: "1-diff-baseline" },
)

phase("parallel-rules")
const rules = await parallel([
	() => agent(`基于基线 ${baseline}，分析胡牌相关规则的差异。输出差异清单。`, { label: "hu-rules" }),
	() => agent(`基于基线 ${baseline}，分析吃碰杠相关规则的差异。输出差异清单。`, { label: "chi-peng-gang-rules" }),
	() => agent(`基于基线 ${baseline}，分析结算相关规则的差异。输出差异清单。`, { label: "score-rules" }),
])

phase("summary")
const [hu, chiPengGang, score] = rules
return {
	baseline,
	rules: { hu, chiPengGang, score },
	status: "待确认",
}
