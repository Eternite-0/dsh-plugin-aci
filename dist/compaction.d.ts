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
import { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { i as AciConfig, n as AciToolResultPruner, t as AciCompactionEngine } from "./compaction-engine-BJB99vBq.js";
export declare const name = "dsh-plugin-aci:compaction";
/**
 * Cordis 4.1.0 required service dependencies for the isolated compaction group.
 */
export declare const inject: string[];
/**
 * Schemastery configuration schema for `dsh-plugin-aci/compaction`.
 */
export declare const Config: z<AciConfig>;
/**
 * Activate isolated `compaction` and `toolResultPruner` services without leaking
 * any un-isolated service into the preset root realm.
 */
export declare function apply(ctx: Context, config?: AciConfig): void;
export { AciCompactionEngine, AciToolResultPruner };
//# sourceMappingURL=compaction.d.ts.map