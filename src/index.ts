/**
 * Main Cordis plugin entrypoint for `dsh-plugin-aci` (Adaptive Context Intelligence).
 *
 * Coordinates all three ACI subsystems inside DSH's Cordis fiber architecture:
 * - **Module A (Host Governance)**: Content-addressed secret-redacting `ReversibleContextStore`,
 *   per-session `SessionStateManager` (`rho` & horizon `H`), lifecycle hooks, and 3-arg
 *   `tools/post-execute` online admission & deduplication gate.
 * - **Module B (DTOC Compaction)**: Cache-aware dynamic programming suffix cut `k*`,
 *   toolless Epoch semantic verdict (`tools: []`), `AciCompactionEngine`, and `AciToolResultPruner`.
 * - **Module C (Recall & Telemetry)**: `aci_expand` & `aci_status` tools (Native + PTC `run_code`)
 *   and byte-constant `dsh-plugin-aci:guidance` system prompt section.
 *
 * @module dsh-plugin-aci
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-tools'

import { createPostExecuteListener, registerAdmissionGate } from './admission-gate.js'
import { AciCompactionEngine, AciToolResultPruner } from './compaction-engine.js'
import { classifyCandidates, planOptimalSuffixCut } from './dp-planner.js'
import {
  ACI_PRESET_IDS,
  CODE_ACI_PRESET_META,
  STANDARD_ACI_PRESET_META,
  isAciPresetId,
  selectAciPreset,
  selectAciPresetAsync,
  type AciPresetId,
  type AciPresetMeta,
} from './presets.js'
import { evaluateSemanticVerdict, type EpochVerdictResult } from './semantic-verdict.js'
import { SessionStateManager, registerSessionLifecycleHooks } from './state.js'
import { ReversibleContextStore, resolveAciConfig } from './store.js'
import {
  buildStructuralSummary,
  estimateTextTokens,
  type StructuralSummaryInput,
} from './summarizer.js'
import {
  ACI_SYSTEM_PROMPT_TEXT,
  createAciExpandTool,
  createAciStatusTool,
  createAciTools,
  parseAciRef,
  registerAciSystemPrompt,
  type ParsedAciRef,
} from './tools.js'
import {
  ACI_CONFIG_DEFAULTS,
  type AciConfig,
  type AciContextSource,
  type AciHostRuntime,
  type AciPluginMode,
  type ActiveDedupEntry,
  type ArtifactKind,
  type ArtifactRecord,
  type CandidateTier,
  type CommandRunObservation,
  type CompactionCandidate,
  type DpCutEvaluation,
  type ExpandQueryOptions,
  type ExpandResult,
  type IReversibleContextStore,
  type ISessionStateManager,
  type PutArtifactInput,
  type ResolvedAciConfig,
  type SemanticVerdictInput,
  type SemanticVerdictOutput,
  type SessionGovernanceState,
  type SessionLedgerStats,
  type ToolReadObservation,
} from './types.js'

/** Canonical Cordis plugin name. */
export const name = 'dsh-plugin-aci'

/**
 * Required Cordis 4.1.0 service dependencies.
 *
 * Note: In Cordis 4.1.0 (`Inject.resolve`), every entry in `inject` (array element or
 * object key) is treated as a required service name; optional host services
 * (`sessionQuery`, `sessionProjections`, `fs`, `agentPresets`, `agents`, `settings`,
 * `toolResultPruner`) are accessed dynamically via `ctx.get(...)`.
 */
export const inject = ['sessions', 'tokenMeter', 'llm', 'tools', 'systemPrompt']

/**
 * Schemastery configuration schema for `dsh-plugin-aci`.
 */
export const Config: z<AciConfig> = z.object({
  mode: z
    .union([z.const('auto'), z.const('governance'), z.const('compaction')])
    .default(ACI_CONFIG_DEFAULTS.mode)
    .description('Operating mode: auto (default), governance, or compaction.'),
  storeDir: z
    .string()
    .default(ACI_CONFIG_DEFAULTS.storeDir)
    .description('Directory for content-addressed reversible artifacts ($DSH_HOME/aci-store).'),
  cooldownSteps: z
    .number()
    .default(ACI_CONFIG_DEFAULTS.cooldownSteps)
    .description('Minimum agent steps between automatic compactions on the same session.'),
  agedMinStepAge: z
    .number()
    .default(ACI_CONFIG_DEFAULTS.agedMinStepAge)
    .description('Minimum step age before a surface node becomes an aged candidate.'),
  maxSemanticVerdictCalls: z
    .number()
    .default(ACI_CONFIG_DEFAULTS.maxSemanticVerdictCalls)
    .description('Maximum toolless semantic-verdict LLM calls per session.'),
  enableSemanticVerdict: z
    .boolean()
    .default(ACI_CONFIG_DEFAULTS.enableSemanticVerdict)
    .description('Enable toolless JSON semantic-verdict LLM calls during compaction.'),
  semanticVerdictTimeoutMs: z
    .number()
    .default(ACI_CONFIG_DEFAULTS.semanticVerdictTimeoutMs)
    .description('Cooperative timeout in milliseconds for semantic-verdict LLM calls.'),
  lowOccupancyFallbackThreshold: z
    .number()
    .default(ACI_CONFIG_DEFAULTS.lowOccupancyFallbackThreshold)
    .description('Context occupancy ratio below which verdict fallback restricts to superseded items only.'),
  defaultContextWindow: z
    .number()
    .default(ACI_CONFIG_DEFAULTS.defaultContextWindow)
    .description('Fallback model context window in tokens when adapter metadata omits one.'),
  duplicateMinChars: z
    .number()
    .default(ACI_CONFIG_DEFAULTS.duplicateMinChars)
    .description('Minimum character count before deduplicating identical read-only tool outputs.'),
  summarizationProvider: z
    .string()
    .default(ACI_CONFIG_DEFAULTS.summarizationProvider)
    .description('Optional explicit provider route override for auxiliary calls.'),
  summarizationModel: z
    .string()
    .default(ACI_CONFIG_DEFAULTS.summarizationModel)
    .description('Optional explicit model id override for auxiliary calls.'),
  summaryMaxTokens: z
    .number()
    .default(ACI_CONFIG_DEFAULTS.summaryMaxTokens)
    .description('Maximum output tokens requested for checkpoint/verdict generation.'),
})

/**
 * Activate `dsh-plugin-aci` on the given Cordis `Context`.
 * Every service provision, event listener, tool registration, prompt section,
 * and child compaction fiber is bound to `ctx` effects for clean HMR reload/teardown.
 */
export function apply(ctx: Context, config: AciConfig = {}): void {
  const resolved = resolveAciConfig(config)
  const existingRuntime = ctx.get('aci')
  const runtime: AciHostRuntime = existingRuntime ?? {
    config: resolved,
    store: new ReversibleContextStore(resolved),
    state: new SessionStateManager(resolved),
  }

  if (resolved.mode !== 'compaction' && !existingRuntime) {
    // Cordis 4.1.0 `ctx.provide(name, value)` registers inside `ctx.fiber.effect(...)`
    // and automatically removes the provision and notifies dependents on HMR unload.
    ctx.provide('aci', runtime)
  }

  if (resolved.mode !== 'compaction') {
    registerSessionLifecycleHooks(ctx, runtime)
    registerAdmissionGate(ctx, () => runtime)
    registerAciSystemPrompt(ctx)

    ctx.effect(() => {
      const [expandTool, statusTool] = createAciTools(ctx, () => runtime)
      const disposeExpand = ctx.tools.register(expandTool)
      const disposeStatus = ctx.tools.register(statusTool)
      return () => {
        disposeStatus()
        disposeExpand()
      }
    }, 'dsh-plugin-aci:tools')
  }

  if (resolved.mode !== 'governance') {
    if (!ctx.get('toolResultPruner')) {
      ctx.plugin({
        name: 'dsh-plugin-aci:tool-result-pruner',
        inject: ['tokenMeter'],
        apply(childCtx: Context) {
          const pruner = new AciToolResultPruner(childCtx, () => runtime)
          return (pruner as unknown as { [Service.init]?: () => unknown })[Service.init]?.()
        },
      })
    }

    if (!ctx.get('compaction')) {
      ctx.plugin({
        name: 'dsh-plugin-aci:compaction-engine',
        inject: ['sessions', 'tokenMeter', 'llm'],
        apply(childCtx: Context) {
          const engine = new AciCompactionEngine(childCtx, config, runtime)
          return (engine as unknown as { [Service.init]?: () => unknown })[Service.init]?.()
        },
      })
    }
  }
}

export {
  ACI_CONFIG_DEFAULTS,
  ACI_PRESET_IDS,
  ACI_SYSTEM_PROMPT_TEXT,
  AciCompactionEngine,
  AciToolResultPruner,
  CODE_ACI_PRESET_META,
  ReversibleContextStore,
  STANDARD_ACI_PRESET_META,
  SessionStateManager,
  buildStructuralSummary,
  classifyCandidates,
  createAciExpandTool,
  createAciStatusTool,
  createAciTools,
  createPostExecuteListener,
  estimateTextTokens,
  evaluateSemanticVerdict,
  isAciPresetId,
  parseAciRef,
  planOptimalSuffixCut,
  registerAciSystemPrompt,
  registerAdmissionGate,
  registerSessionLifecycleHooks,
  resolveAciConfig,
  selectAciPreset,
  selectAciPresetAsync,
}

export type {
  AciConfig,
  AciContextSource,
  AciHostRuntime,
  AciPluginMode,
  AciPresetId,
  AciPresetMeta,
  ActiveDedupEntry,
  ArtifactKind,
  ArtifactRecord,
  CandidateTier,
  CommandRunObservation,
  CompactionCandidate,
  DpCutEvaluation,
  EpochVerdictResult,
  ExpandQueryOptions,
  ExpandResult,
  IReversibleContextStore,
  ISessionStateManager,
  ParsedAciRef,
  PutArtifactInput,
  ResolvedAciConfig,
  SemanticVerdictInput,
  SemanticVerdictOutput,
  SessionGovernanceState,
  SessionLedgerStats,
  StructuralSummaryInput,
  ToolReadObservation,
}
