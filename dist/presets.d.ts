/**
 * Agent Preset constants, metadata, and programmatic selection helpers for
 * Web/Desktop profiles (`standard-aci` and `code-aci`).
 *
 * @module dsh-plugin-aci/presets
 */
import { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
/** Supported ACI Agent Preset identifiers registered on Web/Desktop profiles. */
export declare const ACI_PRESET_IDS: readonly ["standard-aci", "code-aci"];
/** Union of ACI Agent Preset identifiers. */
export type AciPresetId = (typeof ACI_PRESET_IDS)[number];
/** Descriptive metadata for a declarative ACI Agent Preset. */
export interface AciPresetMeta {
  readonly id: AciPresetId;
  readonly entryId: string;
  readonly name: string;
  readonly description: string;
  readonly order: number;
  readonly mode: 'native' | 'ptc';
}
/** Metadata for `standard-aci` (Native tool calling + ACI context governance). */
export declare const STANDARD_ACI_PRESET_META: AciPresetMeta;
/** Metadata for `code-aci` (Programmatic Tool Calling `run_code` + ACI context governance). */
export declare const CODE_ACI_PRESET_META: AciPresetMeta;
/** Type guard checking whether an arbitrary string is a valid {@link AciPresetId}. */
export declare function isAciPresetId(value: string): value is AciPresetId;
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
export declare function selectAciPreset(ctx: Context, sessionId: SessionId, presetId?: AciPresetId): boolean;
/**
 * Async variant of {@link selectAciPreset} that awaits `ctx.agentPresets.select(...)`
 * and resolves to `true` iff the preset rebinding succeeded.
 */
export declare function selectAciPresetAsync(ctx: Context, sessionId: SessionId, presetId?: AciPresetId): Promise<boolean>;
//# sourceMappingURL=presets.d.ts.map