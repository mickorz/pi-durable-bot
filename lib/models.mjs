// 模型清单解析：LLM_MODELS（JSON 数组或逗号分隔 provider/model）+ LLM_MODEL 单模型向后兼容。
// 纯函数模块，便于单测；不读环境变量，由调用方传入原始字符串。
export const DEFAULT_PROVIDER = "demo";

/** 解析单条模型标识：provider/modelId；无斜杠归入默认 provider（兼容旧单模型配置）。 */
export function parseModelToken(raw, defaultProvider = DEFAULT_PROVIDER) {
	const token = String(raw ?? "").trim();
	if (!token) throw new Error("模型标识不能为空");
	if (/\s/.test(token)) throw new Error(`模型标识格式非法（不能含空白）：${token}`);
	const slash = token.indexOf("/");
	if (slash < 0) return { provider: defaultProvider, modelId: token };
	const provider = token.slice(0, slash);
	const modelId = token.slice(slash + 1);
	if (!provider || !modelId) throw new Error(`模型标识格式非法（应为 provider/model）：${token}`);
	return { provider, modelId };
}

/** 解析 LLM_MODELS：空返回 []；以 [ 开头按 JSON 数组，否则逗号分隔；去重保序。 */
export function parseModelsEnv(raw, defaultProvider = DEFAULT_PROVIDER) {
	const text = String(raw ?? "").trim();
	if (!text) return [];
	let tokens;
	if (text.startsWith("[")) {
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new Error("LLM_MODELS 格式非法：JSON 解析失败");
		}
		if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
			throw new Error("LLM_MODELS 格式非法：JSON 数组元素必须是非空字符串");
		}
		tokens = parsed;
	} else {
		tokens = text.split(",");
	}
	const seen = new Set();
	const out = [];
	for (const token of tokens) {
		const ref = parseModelToken(token, defaultProvider);
		const id = modelRefId(ref);
		if (seen.has(id)) continue;
		seen.add(id);
		out.push(ref);
	}
	return out;
}

/** 合并 LLM_MODELS 与 LLM_MODEL：LLM_MODEL 恒为列表首项（默认模型），向后兼容单模型配置。 */
export function resolveModelRefs({ models, model, defaultProvider = DEFAULT_PROVIDER }) {
	const refs = parseModelsEnv(models, defaultProvider);
	const legacy = String(model ?? "").trim();
	if (legacy) {
		const preferred = parseModelToken(legacy, defaultProvider);
		const id = modelRefId(preferred);
		const existing = refs.findIndex((ref) => modelRefId(ref) === id);
		if (existing >= 0) refs.splice(existing, 1);
		refs.unshift(preferred);
	}
	return refs;
}

/** 统一对外 id：provider/modelId（与 tool-web 设置页模型字符串一致）。 */
export function modelRefId(ref) {
	return `${ref.provider}/${ref.modelId}`;
}
