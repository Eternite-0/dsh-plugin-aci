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

import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'

import { AciCompactionEngine, AciToolResultPruner } from './compaction-engine.js'
import { SessionStateManager } from './state.js'
import { ReversibleContextStore, resolveAciConfig } from './store.js'
import {
  ACI_CONFIG_DEFAULTS,
  type AciConfig,
  type AciHostRuntime,
} from './types.js'

export const name = 'dsh-plugin-aci:compaction'

/**
 * Cordis 4.1.0 required service dependencies for the isolated compaction group.
 */
export const inject = ['sessions', 'tokenMeter', 'llm']

/**
 * Schemastery configuration schema for `dsh-plugin-aci/compaction`.
 */
export const Config: z<AciConfig> = z.object({
  mode: z
    .union([z.const('auto'), z.const('governance'), z.const('compaction')])
    .default('compaction'),
  storeDir: z.string().default(ACI_CONFIG_DEFAULTS.storeDir),
  cooldownSteps: z.number().default(ACI_CONFIG_DEFAULTS.cooldownSteps),
  agedMinStepAge: z.number().default(ACI_CONFIG_DEFAULTS.agedMinStepAge),
  maxSemanticVerdictCalls: z.number().default(ACI_CONFIG_DEFAULTS.maxSemanticVerdictCalls),
  enableSemanticVerdict: z.boolean().default(ACI_CONFIG_DEFAULTS.enableSemanticVerdict),
  semanticVerdictTimeoutMs: z.number().default(ACI_CONFIG_DEFAULTS.semanticVerdictTimeoutMs),
  lowOccupancyFallbackThreshold: z
    .number()
    .default(ACI_CONFIG_DEFAULTS.lowOccupancyFallbackThreshold),
  defaultContextWindow: z.number().default(ACI_CONFIG_DEFAULTS.defaultContextWindow),
  duplicateMinChars: z.number().default(ACI_CONFIG_DEFAULTS.duplicateMinChars),
  summarizationProvider: z.string().default(ACI_CONFIG_DEFAULTS.summarizationProvider),
  summarizationModel: z.string().default(ACI_CONFIG_DEFAULTS.summarizationModel),
  summaryMaxTokens: z.number().default(ACI_CONFIG_DEFAULTS.summaryMaxTokens),
})

/**
 * Activate isolated `compaction` and `toolResultPruner` services without leaking
 * any un-isolated service into the preset root realm.
 */
export function apply(ctx: Context, config: AciConfig = {}): void {
  const compactionConfig: AciConfig = {
    ...config,
    mode: 'compaction',
  }
  const resolved = resolveAciConfig(compactionConfig)

  let engineRef: AciCompactionEngine | undefined
  let fallbackRuntime: AciHostRuntime | undefined
  const getSharedRuntime = (): AciHostRuntime => {
    const hostRuntime = ctx.get('aci')
    if (hostRuntime !== undefined) {
      return hostRuntime
    }
    if (engineRef !== undefined) {
      return engineRef.getRuntime()
    }
    if (!fallbackRuntime) {
      fallbackRuntime = {
        config: resolved,
        store: new ReversibleContextStore(resolved),
        state: new SessionStateManager(resolved),
      }
    }
    return fallbackRuntime
  }

  if (!ctx.get('toolResultPruner')) {
    ctx.plugin({
      name: 'dsh-plugin-aci:preset-pruner',
      inject: ['tokenMeter'],
      apply(childCtx: Context) {
        const pruner = new AciToolResultPruner(childCtx, getSharedRuntime)
        return (pruner as unknown as { [Service.init]?: () => unknown })[Service.init]?.()
      },
    })
  }

  if (!ctx.get('compaction')) {
    ctx.plugin({
      name: 'dsh-plugin-aci:preset-engine',
      inject: ['sessions', 'tokenMeter', 'llm'],
      apply(childCtx: Context) {
        const engine = new AciCompactionEngine(childCtx, compactionConfig)
        engineRef = engine
        childCtx.effect(() => () => {
          if (engineRef === engine) {
            engineRef = undefined
          }
        }, 'dsh-plugin-aci:preset-engine-ref')
        return (engine as unknown as { [Service.init]?: () => unknown })[Service.init]?.()
      },
    })
  }
}

export { AciCompactionEngine, AciToolResultPruner }
