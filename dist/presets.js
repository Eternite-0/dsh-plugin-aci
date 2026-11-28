// src/presets.ts
/** Supported ACI Agent Preset identifiers registered on Web/Desktop profiles. */
const ACI_PRESET_IDS = ["standard-aci", "code-aci"];
/** Metadata for `standard-aci` (Native tool calling + ACI context governance). */
const STANDARD_ACI_PRESET_META = Object.freeze({
	id: "standard-aci",
	entryId: "preset-standard-aci",
	name: "Standard (ACI)",
	description: "Standard coding agent with Adaptive Context Intelligence (ACI) compaction and reversible context recall.",
	order: 1.5,
	mode: "native"
});
/** Metadata for `code-aci` (Programmatic Tool Calling `run_code` + ACI context governance). */
const CODE_ACI_PRESET_META = Object.freeze({
	id: "code-aci",
	entryId: "preset-code-aci",
	name: "Code / PTC (ACI)",
	description: "Programmatic Tool Calling (run_code) mode with Adaptive Context Intelligence (ACI) compaction and reversible context recall.",
	order: 2.5,
	mode: "ptc"
});
/** Type guard checking whether an arbitrary string is a valid {@link AciPresetId}. */
function isAciPresetId(value) {
	return value === "standard-aci" || value === "code-aci";
}
/**
* Programmatically request switching an unstarted session's Agent Preset to
* `'standard-aci'` or `'code-aci'` when `ctx.agentPresets` is available.
*
* Returns `false` synchronously when:
* - `presetId` is not a valid {@link AciPresetId},
* - `ctx.agentPresets` is absent (e.g. CLI / Headless / SDK profiles),
* - `ctx.agents` is present and either no live `Agent` exists for `sessionId`
*   or the session has already begun its first turn.
*
* Note: `AgentPresetRegistry.select(agent, presetId)` is asynchronous in DSH;
* this helper initiates the switch safely (catching async rejections) and returns
* `true` when accepted. Use {@link selectAciPresetAsync} when awaiting completion.
*/
function selectAciPreset(ctx, sessionId, presetId = "standard-aci") {
	if (!isAciPresetId(presetId)) return false;
	const agentPresets = ctx.get("agentPresets");
	if (!agentPresets || typeof agentPresets.select !== "function") return false;
	const agents = ctx.get("agents");
	if (agents) {
		const agent = agents.get(sessionId);
		if (!agent) return false;
		if (typeof agents.turnBoundaryOf === "function") try {
			const boundary = agents.turnBoundaryOf(agent.session);
			if (boundary.openTurnStartSeq !== null || boundary.lastTurn > 0) return false;
		} catch {}
		try {
			const outcome = agentPresets.select(agent, presetId);
			if (outcome && typeof outcome.then === "function") Promise.resolve(outcome).catch(() => void 0);
			return typeof outcome === "boolean" ? outcome : true;
		} catch {
			return false;
		}
	}
	try {
		const outcome = agentPresets.select(sessionId, presetId);
		if (outcome && typeof outcome.then === "function") Promise.resolve(outcome).catch(() => void 0);
		return typeof outcome === "boolean" ? outcome : true;
	} catch {
		return false;
	}
}
/**
* Async variant of {@link selectAciPreset} that awaits `ctx.agentPresets.select(...)`
* and resolves to `true` iff the preset rebinding succeeded.
*/
async function selectAciPresetAsync(ctx, sessionId, presetId = "standard-aci") {
	if (!isAciPresetId(presetId)) return false;
	const agentPresets = ctx.get("agentPresets");
	if (!agentPresets || typeof agentPresets.select !== "function") return false;
	const agents = ctx.get("agents");
	if (agents) {
		const agent = agents.get(sessionId);
		if (!agent) return false;
		try {
			const result = await agentPresets.select(agent, presetId);
			return typeof result === "boolean" ? result : result === presetId;
		} catch {
			return false;
		}
	}
	try {
		const result = await agentPresets.select(sessionId, presetId);
		return typeof result === "boolean" ? result : true;
	} catch {
		return false;
	}
}
export { ACI_PRESET_IDS, CODE_ACI_PRESET_META, STANDARD_ACI_PRESET_META, isAciPresetId, selectAciPreset, selectAciPresetAsync };

//# sourceMappingURL=presets.js.map