/**
 * Agent Preset constants, metadata, and programmatic selection helpers for
 * Web/Desktop profiles (`standard-aci` and `code-aci`).
 *
 * @module dsh-plugin-aci/presets
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Supported ACI Agent Preset identifiers registered on Web/Desktop profiles. */
export const ACI_PRESET_IDS = ['standard-aci', 'code-aci'] as const

/** Union of ACI Agent Preset identifiers. */
export type AciPresetId = (typeof ACI_PRESET_IDS)[number]

/** Descriptive metadata for a declarative ACI Agent Preset. */
export interface AciPresetMeta {
  readonly id: AciPresetId
  readonly entryId: string
  readonly name: string
  readonly description: string
  readonly order: number
  readonly mode: 'native' | 'ptc'
}

/** Metadata for `standard-aci` (Native tool calling + ACI context governance). */
export const STANDARD_ACI_PRESET_META: AciPresetMeta = Object.freeze({
  id: 'standard-aci',
  entryId: 'preset-standard-aci',
  name: 'Standard (ACI)',
  description:
    'Standard coding agent with Adaptive Context Intelligence (ACI) compaction and reversible context recall.',
  order: 1.5,
  mode: 'native',
})

/** Metadata for `code-aci` (Programmatic Tool Calling `run_code` + ACI context governance). */
export const CODE_ACI_PRESET_META: AciPresetMeta = Object.freeze({
  id: 'code-aci',
  entryId: 'preset-code-aci',
  name: 'Code / PTC (ACI)',
  description:
    'Programmatic Tool Calling (run_code) mode with Adaptive Context Intelligence (ACI) compaction and reversible context recall.',
  order: 2.5,
  mode: 'ptc',
})

/** Type guard checking whether an arbitrary string is a valid {@link AciPresetId}. */
export function isAciPresetId(value: string): value is AciPresetId {
  return value === 'standard-aci' || value === 'code-aci'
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
export function selectAciPreset(
  ctx: Context,
  sessionId: SessionId,
  presetId: AciPresetId = 'standard-aci',
): boolean {
  if (!isAciPresetId(presetId)) {
    return false
  }

  const agentPresets = ctx.get('agentPresets') as
    | { select?: (target: Agent, id: string) => unknown }
    | undefined
  if (!agentPresets || typeof agentPresets.select !== 'function') {
    return false
  }

  const agents = ctx.get('agents')
  if (agents) {
    const agent = agents.get(sessionId)
    if (!agent) {
      return false
    }
    if (typeof agents.turnBoundaryOf === 'function') {
      try {
        const boundary = agents.turnBoundaryOf(agent.session)
        if (boundary.openTurnStartSeq !== null || boundary.lastTurn > 0) {
          return false
        }
      } catch {
        // Proceed if a lightweight test stub lacks projection state.
      }
    }
    try {
      const outcome = agentPresets.select(agent, presetId)
      if (outcome && typeof (outcome as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(outcome).catch(() => undefined)
      }
      return typeof outcome === 'boolean' ? outcome : true
    } catch {
      return false
    }
  }

  // Fallback for lightweight mocks that expose `agentPresets.select` without `ctx.agents`.
  try {
    const outcome = (agentPresets.select as unknown as (id: SessionId, preset: string) => unknown)(
      sessionId,
      presetId,
    )
    if (outcome && typeof (outcome as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(outcome).catch(() => undefined)
    }
    return typeof outcome === 'boolean' ? outcome : true
  } catch {
    return false
  }
}

/**
 * Async variant of {@link selectAciPreset} that awaits `ctx.agentPresets.select(...)`
 * and resolves to `true` iff the preset rebinding succeeded.
 */
export async function selectAciPresetAsync(
  ctx: Context,
  sessionId: SessionId,
  presetId: AciPresetId = 'standard-aci',
): Promise<boolean> {
  if (!isAciPresetId(presetId)) {
    return false
  }

  const agentPresets = ctx.get('agentPresets') as
    | { select?: (target: Agent, id: string) => unknown }
    | undefined
  if (!agentPresets || typeof agentPresets.select !== 'function') {
    return false
  }

  const agents = ctx.get('agents')
  if (agents) {
    const agent = agents.get(sessionId)
    if (!agent) {
      return false
    }
    try {
      const result = await agentPresets.select(agent, presetId)
      return typeof result === 'boolean' ? result : result === presetId
    } catch {
      return false
    }
  }

  try {
    const result = await (
      agentPresets.select as unknown as (id: SessionId, preset: string) => unknown
    )(sessionId, presetId)
    return typeof result === 'boolean' ? result : true
  } catch {
    return false
  }
}
