import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { a as ReversibleContextStore, c as ACI_CONFIG_DEFAULTS, n as AciToolResultPruner, r as SessionStateManager, s as resolveAciConfig, t as AciCompactionEngine } from "./compaction-engine-D3aQkyT4.js";
// src/compaction.ts
/**
* Preset-realm compaction entrypoint (`dsh-plugin-aci/compaction`).
*
* Mounted inside `standard-aci` and `code-aci` presets' isolated `compaction`
* `cordis:group` (`isolate: { compaction: true, toolResultPruner: true }`).
*
* CRITICAL ISOLATION INVARIANT (`mountPreset` `leakedServices`):
* This entrypoint MUST NEVER provide root-realm services (such as `ctx.aci`) or
* re-register global tools. It provides ONLY `compaction` (`AciCompactionEngine`)
* and `toolResultPruner` (`AciToolResultPruner`) inside the preset's isolated
* realm while sharing `ctx.get('aci')` from the Host plane (with a non-provided
* local fallback when run standalone in unit tests).
*
* @module dsh-plugin-aci/compaction
*/
const name = "dsh-plugin-aci:compaction";
/**
* Cordis 4.1.0 required service dependencies for the isolated compaction group.
*/
const inject = [
	"sessions",
	"tokenMeter",
	"llm"
];
/**
* Schemastery configuration schema for `dsh-plugin-aci/compaction`.
*/
const Config = z.object({
	mode: z.union([
		z.const("auto"),
		z.const("governance"),
		z.const("compaction")
	]).default("compaction"),
	storeDir: z.string().default(ACI_CONFIG_DEFAULTS.storeDir),
	cooldownSteps: z.number().default(ACI_CONFIG_DEFAULTS.cooldownSteps),
	agedMinStepAge: z.number().default(ACI_CONFIG_DEFAULTS.agedMinStepAge),
	maxSemanticVerdictCalls: z.number().default(ACI_CONFIG_DEFAULTS.maxSemanticVerdictCalls),
	enableSemanticVerdict: z.boolean().default(ACI_CONFIG_DEFAULTS.enableSemanticVerdict),
	semanticVerdictTimeoutMs: z.number().default(ACI_CONFIG_DEFAULTS.semanticVerdictTimeoutMs),
	lowOccupancyFallbackThreshold: z.number().default(ACI_CONFIG_DEFAULTS.lowOccupancyFallbackThreshold),
	defaultContextWindow: z.number().default(ACI_CONFIG_DEFAULTS.defaultContextWindow),
	duplicateMinChars: z.number().default(ACI_CONFIG_DEFAULTS.duplicateMinChars),
	summarizationProvider: z.string().default(ACI_CONFIG_DEFAULTS.summarizationProvider),
	summarizationModel: z.string().default(ACI_CONFIG_DEFAULTS.summarizationModel),
	summaryMaxTokens: z.number().default(ACI_CONFIG_DEFAULTS.summaryMaxTokens)
});
/**
* Activate isolated `compaction` and `toolResultPruner` services without leaking
* any un-isolated service into the preset root realm.
*/
function apply(ctx, config = {}) {
	const compactionConfig = {
		...config,
		mode: "compaction"
	};
	const resolved = resolveAciConfig(compactionConfig);
	let engineRef;
	let fallbackRuntime;
	const getSharedRuntime = () => {
		const hostRuntime = ctx.get("aci");
		if (hostRuntime !== void 0) return hostRuntime;
		if (engineRef !== void 0) return engineRef.getRuntime();
		if (!fallbackRuntime) fallbackRuntime = {
			config: resolved,
			store: new ReversibleContextStore(resolved),
			state: new SessionStateManager(resolved)
		};
		return fallbackRuntime;
	};
	if (!ctx.get("toolResultPruner")) ctx.plugin({
		name: "dsh-plugin-aci:preset-pruner",
		inject: ["tokenMeter"],
		apply(childCtx) {
			return new AciToolResultPruner(childCtx, getSharedRuntime)[Service.init]?.();
		}
	});
	if (!ctx.get("compaction")) ctx.plugin({
		name: "dsh-plugin-aci:preset-engine",
		inject: [
			"sessions",
			"tokenMeter",
			"llm"
		],
		apply(childCtx) {
			const engine = new AciCompactionEngine(childCtx, compactionConfig);
			engineRef = engine;
			childCtx.effect(() => () => {
				if (engineRef === engine) engineRef = void 0;
			}, "dsh-plugin-aci:preset-engine-ref");
			return engine[Service.init]?.();
		}
	});
}
export { AciCompactionEngine, AciToolResultPruner, Config, apply, inject, name };

//# sourceMappingURL=compaction.js.map