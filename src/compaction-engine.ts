/**
 * Replay-safe ACI Compaction Engine (`AciCompactionEngine`) and model-free
 * superseded tool-result pruner (`AciToolResultPruner`) adhering strictly to
 * DeepSeek Harness `SESSION_FORMAT_VERSION = 4` transaction and shadow-price invariants.
 *
 * @module dsh-plugin-aci/compaction-engine
 */

import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import {
  CompactionEngine,
  ManualCompactionError,
  compactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
  type CompactionAgentContext,
  type CompactionId,
  type CompactionResult,
  type CompactionTrigger,
  type ManualCompactAgentContext,
} from '@deepseek-ai/dsh-compaction'
import type { PrunedEntry, PruneResult } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
  createUserMessage,
  errorChain,
  freezeMessage,
  type ContentBlock,
  type TokenUsage,
  type ToolResultMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import {
  SessionSeq,
  isSurfaceEvent,
  type EpochHeader,
  type Session,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import type { TokenMeasurement, TokenMeter } from '@deepseek-ai/dsh-token-meter'
import {
  classifyCandidates,
  extractBlocksText,
  extractSurfaceEventText,
  planOptimalSuffixCut,
} from './dp-planner.js'
import {
  evaluateSemanticVerdict,
  matchesVerdictRef,
} from './semantic-verdict.js'
import { SessionStateManager } from './state.js'
import { ReversibleContextStore, resolveAciConfig } from './store.js'
import type {
  AciConfig,
  AciHostRuntime,
  ArtifactKind,
  CompactionCandidate,
  ResolvedAciConfig,
} from './types.js'

const CHECKPOINT_PREAMBLE =
  'This is an automatically generated ACI checkpoint condensing an earlier span of the conversation while preserving lossless reversible recall handles. Treat the captured facts as established background and call `aci_expand` on any `[ACI-REF artifact://...]` handle whenever exact lines or details are needed.'

const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'
const DEFAULT_MAX_OVERFLOW_RETRIES = 2

interface RoutePair {
  readonly provider: string
  readonly model: string
}

interface ValidatedSpan {
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly startIdx: number
  readonly endIdx: number
  readonly shadowedSeqs: readonly SessionSeq[]
}

interface PreparedSpan extends ValidatedSpan {
  readonly measurement: TokenMeasurement
  readonly selectedNodes: TokenMeasurement['nodes']
  readonly shadowedTokenCount: number
  readonly shadowedRouteTokenCount: number
}

interface CompactionEntryState {
  readonly openTurn: number | null
  readonly unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined
  readonly latestEndSeedSeq: SessionSeq | undefined
}

interface TransactionFailure {
  readonly error: unknown
  readonly stage: 'summary' | 'commit'
}

class SurfaceChangedError extends Error {}

function isHostRuntime(value: unknown): value is AciHostRuntime {
  return value !== null
    && typeof value === 'object'
    && 'store' in value
    && 'state' in value
    && 'config' in value
}

function completeRoute(route: { provider?: string; model?: string } | undefined): RoutePair | undefined {
  if (route?.provider === undefined || route.provider.length === 0
    || route.model === undefined || route.model.length === 0) {
    return undefined
  }
  return { provider: route.provider, model: route.model }
}

function latestAnsweredRoute(session: Session): RoutePair | undefined {
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated
    const ev = session.eventAt(SessionSeq(seq))
    if (ev?.type === 'assistant/message') {
      const src = ev.data.message.source
      const found = completeRoute(src)
      if (found !== undefined) return found
    }
  }
  return undefined
}

function resolveSessionRoute(agent: CompactionAgentContext): RoutePair | undefined {
  return completeRoute(agent.session.requestHeader()?.config)
    ?? latestAnsweredRoute(agent.session)
    ?? completeRoute(agent.options)
}

function systemHeadEvent(session: Session, headSeq: SessionSeq): SessionEvent<'system/message'> | undefined {
  // oxlint-disable-next-line typescript/no-deprecated
  const ev = session.eventAt(headSeq)
  return ev?.type === 'system/message' ? ev : undefined
}

function inspectCompactionEntryState(session: Session): CompactionEntryState {
  let openTurn: number | null = null
  let openTurnStateKnown = false
  let unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined
  let compactionEntryStateKnown = false
  let latestEndSeedSeq: SessionSeq | undefined

  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
    const event = session.eventAt(SessionSeq(seq))!
    if (latestEndSeedSeq === undefined && event.type === 'session/end-seed') {
      latestEndSeedSeq = event.seq
    }
    if (!compactionEntryStateKnown) {
      if (event.type === 'compaction/start') {
        unmatchedCompactionStart = event
        compactionEntryStateKnown = true
      } else if (event.type === 'compaction/end') {
        compactionEntryStateKnown = true
      }
    }
    if (!openTurnStateKnown) {
      if (event.type === 'turn/start') {
        openTurn = event.data.turn
        openTurnStateKnown = true
      } else if (event.type === 'turn/end') {
        openTurnStateKnown = true
      }
    }
    if (openTurnStateKnown && compactionEntryStateKnown && latestEndSeedSeq !== undefined) {
      break
    }
  }

  return { openTurn, unmatchedCompactionStart, latestEndSeedSeq }
}

function assertCompactionInactive(
  unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined,
  latestEndSeedSeq: SessionSeq | undefined,
  stage: string,
): void {
  if (
    unmatchedCompactionStart === undefined
    || (latestEndSeedSeq !== undefined && latestEndSeedSeq > unmatchedCompactionStart.seq)
  ) {
    return
  }
  throw new ManualCompactionError(
    'busy',
    `${stage}: compaction already in progress; the session compaction lock is already active`,
  )
}

function validateSurfaceRegion(session: Session, start: SessionSeq, end: SessionSeq): ValidatedSpan {
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(start)
  const endIdx = nodes.indexOf(end)
  if (startIdx === -1) throw new Error(`compactRegion: start seq ${start} not found in surface`)
  if (endIdx === -1) throw new Error(`compactRegion: end seq ${end} not found in surface`)
  if (startIdx > endIdx) {
    throw new Error(
      `compactRegion: start seq ${start} (position ${startIdx}) is after end seq ${end} (position ${endIdx}) on the surface`,
    )
  }
  if (startIdx === 0 && systemHeadEvent(session, nodes[0]!) !== undefined) {
    throw new Error('compactRegion: the selected range includes the protected initial system message')
  }
  if (!toolPairingBalancedBefore(session, nodes[startIdx]!)) {
    throw new Error(`compactRegion: start seq ${start} is not a balanced boundary (would split a tool-call/result pair)`)
  }
  if (!toolPairingBalancedAfter(session, nodes[endIdx]!)) {
    throw new Error(`compactRegion: end seq ${end} is not a balanced boundary (would split a tool-call/result pair)`)
  }

  return {
    start,
    end,
    startIdx,
    endIdx,
    shadowedSeqs: nodes.slice(startIdx, endIdx + 1),
  }
}

function prepareSpan(meter: TokenMeter, session: Session, span: ValidatedSpan): PreparedSpan {
  const measurement = meter.measure(session)
  const selectedNodes = measurement.nodes.slice(span.startIdx, span.endIdx + 1)
  if (
    selectedNodes.length !== span.shadowedSeqs.length
    || selectedNodes.some((node, index) => node.seq !== span.shadowedSeqs[index])
  ) {
    throw new SurfaceChangedError('compaction: selected surface changed before checkpoint synthesis began')
  }
  return {
    ...span,
    measurement,
    selectedNodes,
    shadowedTokenCount: selectedNodes.reduce((sum, n) => sum + n.heuristicTokens, 0),
    shadowedRouteTokenCount: selectedNodes.reduce((sum, n) => sum + n.tokens, 0),
  }
}

function assertWholeSurfaceUnchanged(
  meter: TokenMeter,
  session: Session,
  prepared: PreparedSpan,
): void {
  const current = meter.measure(session)
  if (!isDeepStrictEqual(current.nodes, prepared.measurement.nodes)) {
    throw new SurfaceChangedError('compaction: session surface changed during compaction')
  }
}

function assertSelectedSpanStable(
  meter: TokenMeter,
  session: Session,
  prepared: PreparedSpan,
): void {
  let current: ValidatedSpan
  try {
    current = validateSurfaceRegion(session, prepared.start, prepared.end)
  } catch (error: unknown) {
    throw new SurfaceChangedError(
      'compaction: the selected span is no longer a valid replacement target',
      { cause: error },
    )
  }
  if (!isDeepStrictEqual([...current.shadowedSeqs], [...prepared.shadowedSeqs])) {
    throw new SurfaceChangedError('compaction: the selected span changed during manual compaction')
  }
  const measured = meter.measure(session).nodes.slice(current.startIdx, current.endIdx + 1)
  if (!isDeepStrictEqual(measured, prepared.selectedNodes)) {
    throw new SurfaceChangedError('compaction: the selected span was rewritten during manual compaction')
  }
}

function throwManualFailure(failure: TransactionFailure): never {
  if (failure.stage === 'commit') {
    throw new ManualCompactionError(
      'commit',
      'manual compaction did not commit cleanly',
      { cause: failure.error },
    )
  }
  if (failure.error instanceof SurfaceChangedError) {
    throw new ManualCompactionError(
      'changed',
      'the compacted history changed during manual compaction',
      { cause: failure.error },
    )
  }
  throw new ManualCompactionError(
    'summary',
    'manual compaction could not produce a smaller checkpoint summary',
    { cause: failure.error },
  )
}

function inferArtifactKind(cand: CompactionCandidate): ArtifactKind {
  if (cand.eventType === 'tool/result') {
    const tool = (cand.toolName ?? '').toLowerCase()
    if (tool.includes('read') || tool.includes('view') || tool.includes('cat')) {
      return 'file-read'
    }
    if (tool === 'bash' || tool === 'pwsh' || tool === 'sh' || tool === 'exec' || tool === 'run_command') {
      return 'command-output'
    }
    return 'tool-result'
  }
  return 'message'
}

function singleLineExcerpt(text: string, maxLen = 120): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 3)}...`
}

function formatPreservedEvent(
  session: Session,
  event: SessionEvent,
  compactedCallIds: ReadonlySet<string>,
): string {
  const derived = session.deriveEventMessage(event)
  if (derived === null) return ''
  if (derived.role === 'assistant') {
    const parts: string[] = []
    const textPart = extractBlocksText(derived.content, { separator: '\n', trim: true })
    if (textPart.length > 0) parts.push(textPart)
    for (const block of derived.content) {
      if (block.type === 'tool-call') {
        const argPreview = compactedCallIds.has(String(block.id))
          ? singleLineExcerpt(block.arguments, 80)
          : singleLineExcerpt(block.arguments, 200)
        parts.push(`[tool-call ${block.name}(${argPreview})]`)
      }
    }
    return parts.length > 0 ? `[seq ${event.seq} | assistant] ${parts.join(' ')}` : ''
  }
  const body = extractBlocksText(derived.content, { separator: '\n', trim: true })
  if (body.length === 0) return ''
  return `[seq ${event.seq} | ${derived.role}] ${body}`
}

/**
 * Model-free deterministic pruner (`ctx.toolResultPruner`) replacing superseded
 * `tool/result` surface nodes in-place via DSH's `compaction/prune` shadow-price protocol.
 */
export class AciToolResultPruner extends Service {
  static inject = ['tokenMeter']

  private readonly resolveRuntime: () => AciHostRuntime
  private fallbackRuntime: AciHostRuntime | undefined

  constructor(
    ctx: Context,
    runtimeOrConfig?: (() => AciHostRuntime | undefined) | AciHostRuntime | AciConfig,
  ) {
    super(ctx, 'toolResultPruner')
    const baseConfig = resolveAciConfig(
      typeof runtimeOrConfig === 'object' && runtimeOrConfig !== null && !isHostRuntime(runtimeOrConfig)
        ? runtimeOrConfig
        : undefined,
    )
    this.resolveRuntime = () => {
      if (typeof runtimeOrConfig === 'function') {
        const provided = runtimeOrConfig()
        if (provided !== undefined) return provided
      } else if (isHostRuntime(runtimeOrConfig)) {
        return runtimeOrConfig
      }
      const host = this.ctx.get('aci')
      if (host !== undefined) return host
      this.fallbackRuntime ??= {
        config: baseConfig,
        store: new ReversibleContextStore(baseConfig),
        state: new SessionStateManager(baseConfig),
      }
      return this.fallbackRuntime
    }
  }

  /**
   * Synchronously prune deterministic Tier-1 `'superseded'` `tool/result` nodes
   * on `session.surface.nodes`, archiving raw text in `ReversibleContextStore` and
   * committing adjacent `compaction/prune` + `tool/result` replace pairs.
   */
  pruneSession(session: Session): PruneResult {
    const runtime = this.resolveRuntime()
    const measurement = this.ctx.tokenMeter.measure(session)
    const govState = runtime.state.getOrCreate(session.id)
    const candidates = classifyCandidates(session, measurement, govState, runtime.config)

    const supersededToolResults = candidates.filter(
      c => !c.protected && c.tier === 'superseded' && c.eventType === 'tool/result',
    )

    const pruned: PrunedEntry[] = []
    let charsRemoved = 0

    for (const cand of supersededToolResults) {
      const seq = cand.seq
      if (!session.surface.nodes.includes(seq)) continue
      // oxlint-disable-next-line typescript/no-deprecated
      const event = session.eventAt(seq)
      if (event?.type !== 'tool/result') continue

      const original = session.deriveEventMessage(event) as ToolResultMessage | null
      if (original === null) continue
      const rawText = extractBlocksText(original.content, { separator: '\n' })
      const charsBefore = Array.from(rawText).length
      if (charsBefore <= 160) continue

      const redacted = runtime.store.redactSecrets(rawText)
      const sha256 = createHash('sha256').update(redacted, 'utf8').digest('hex')
      const refId = `artifact://${sha256}`

      // Persist asynchronously in background while in-memory store index populates immediately.
      void runtime.store.put({
        sessionId: session.id,
        kind: inferArtifactKind(cand),
        content: rawText,
        refId,
        estimatedTokens: cand.tokens,
        sourceSeqs: [seq],
        ...(cand.toolName === undefined ? {} : { toolName: cand.toolName }),
        toolCallId: original.toolCallId,
        ...(cand.targetKey === undefined ? {} : { filePath: cand.targetKey }),
      }).catch(() => undefined)

      const stubText = `[ACI-REF ${refId} | seq ${seq} | superseded ${cand.toolName ?? 'tool'} output (${charsBefore} chars) | call aci_expand to view]`
      const charsAfter = Array.from(stubText).length
      if (charsAfter >= charsBefore) continue

      const newMessage = freezeMessage<ToolResultMessage>({
        ...original,
        content: [{ type: 'text', text: stubText }],
      })

      const shadowedTokenCount = this.ctx.tokenMeter.estimateMessage(original)
      const replacementTokens = this.ctx.tokenMeter.estimateMessage(newMessage)
      if (replacementTokens >= shadowedTokenCount) continue

      session.append('compaction/prune', {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount,
      })
      const replacement = session.append('tool/result', {
        ...event.data,
        message: newMessage,
      }, {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      })

      pruned.push({
        originalSeq: seq,
        replacementSeq: replacement.seq,
        callId: event.data.message.source.callId,
        charsBefore,
        charsAfter,
      })
      charsRemoved += charsBefore - charsAfter
      govState.ledger.prunedNodes += 1
      govState.ledger.prunedTokensSaved += Math.max(0, cand.tokens - replacementTokens)
    }

    return { pruned, charsRemoved }
  }
}

/**
 * Cache-aware DP Optimal Suffix Cut (`k*`) Compaction Engine (`ctx.compaction`).
 */
export class AciCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions']

  readonly resolvedConfig: ResolvedAciConfig

  private readonly runtimeOverride: AciHostRuntime | undefined
  private localFallbackRuntime: AciHostRuntime | undefined
  private readonly overflowRetries = new WeakMap<object, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()

  constructor(ctx: Context, config: AciConfig = {}, runtimeOverride?: AciHostRuntime) {
    super(ctx)
    this.resolvedConfig = resolveAciConfig(config)
    this.runtimeOverride = runtimeOverride

    if (this.resolvedConfig.mode !== 'governance') {
      this._registerAutomaticHooks()
    }
  }

  /** Resolve shared `AciHostRuntime` (`runtimeOverride ?? ctx.get('aci') ?? localFallback`). */
  getRuntime(): AciHostRuntime {
    if (this.runtimeOverride !== undefined) return this.runtimeOverride
    const hostRuntime = this.ctx.get('aci')
    if (hostRuntime !== undefined) return hostRuntime
    this.localFallbackRuntime ??= {
      config: this.resolvedConfig,
      store: new ReversibleContextStore(this.resolvedConfig),
      state: new SessionStateManager(this.resolvedConfig),
    }
    return this.localFallbackRuntime
  }

  /**
   * When `resolvedConfig.mode === 'auto'` on the Host plane, skip agents bound to an
   * Agent Preset (`standard-aci` / `code-aci` run their own isolated preset engine).
   */
  private _shouldSkipPresetBoundAgent(agent: { ctx?: Context }): boolean {
    if (this.resolvedConfig.mode !== 'auto') return false
    if (agent.ctx === undefined) return false
    return this.ctx.get('agentPresets')?.composedPreset(agent.ctx) !== undefined
  }

  private _registerAutomaticHooks(): void {
    const { ctx } = this

    ctx.effect(function* (this: AciCompactionEngine) {
      yield ctx.on('agent/pre-step', async (
        { agent, signal },
        next,
      ): Promise<PreStepDecision> => {
        if (this._shouldSkipPresetBoundAgent(agent)) return next()
        if (!signal.aborted) {
          try {
            await this.compactIfNeeded(agent, 'pressure', signal)
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            ctx.logger.warn(`aci pre-step compaction failed: ${msg}; continuing turn`)
          }
        }
        return next()
      })

      yield ctx.on('agent/status', ({ agent, status }) => {
        if (status === 'idle') {
          this.overflowRetries.delete(agent)
        }
      })

      yield ctx.on('session/event', (session, event) => {
        if (event.type !== 'assistant/message') return
        const tracked = this.overflowAgents.get(session)
        if (tracked !== undefined) {
          this.overflowRetries.delete(tracked)
        }
      })

      yield ctx.on('agent/request', async ({ agent, signal }, next) => {
        if (this._shouldSkipPresetBoundAgent(agent)) return next()
        const nextConfig = await next()
        const previous = agent.session.requestHeader()
        if (
          signal.aborted
          || previous === undefined
          || nextConfig.provider === ''
          || nextConfig.model === ''
          || (previous.config.provider === nextConfig.provider && previous.config.model === nextConfig.model)
        ) {
          return nextConfig
        }
        try {
          const proposedHeader: EpochHeader = { ...previous, config: nextConfig }
          await this._planAndCompact(agent, 'pressure', signal, proposedHeader)
        } catch (err: unknown) {
          signal.throwIfAborted()
          const msg = err instanceof Error ? err.message : String(err)
          throw new LlmError(
            `Cannot switch to ${nextConfig.provider}/${nextConfig.model}: ACI compaction failed: ${msg}`,
            'MODEL_SWITCH_COMPACTION_FAILED',
            { cause: err },
          )
        }
        return nextConfig
      }, { prepend: true })

      yield ctx.on('agent/request-error', async (
        { agent, failure, signal },
        next,
      ) => {
        if (this._shouldSkipPresetBoundAgent(agent)) return next()
        if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) {
          return next()
        }
        this.overflowAgents.set(agent.session, agent)
        const retries = this.overflowRetries.get(agent) ?? 0
        if (retries >= DEFAULT_MAX_OVERFLOW_RETRIES) return next()

        const beforeGen = agent.session.surface.replaceGeneration
        try {
          await this.compactIfNeeded(agent, 'context-overflow', signal)
        } catch (err: unknown) {
          if (!signal.aborted && agent.session.surface.replaceGeneration > beforeGen) {
            this.overflowRetries.set(agent, retries + 1)
            return { kind: 'retry' }
          }
          const msg = err instanceof Error ? err.message : String(err)
          ctx.logger.warn(`aci context-overflow recovery failed: ${msg}`)
          return next()
        }

        if (signal.aborted || agent.session.surface.replaceGeneration <= beforeGen) {
          return next()
        }
        this.overflowRetries.set(agent, retries + 1)
        return { kind: 'retry' }
      })
    }.bind(this), 'dsh-plugin-aci:compaction-hooks')
  }

  private async _resolveContextWindow(
    route: RoutePair | undefined,
    session: Session,
    config: ResolvedAciConfig,
    signal?: AbortSignal,
  ): Promise<number> {
    if (route !== undefined) {
      try {
        const info = await this.ctx.get('llm')?.resolveModelInfo(route.provider, route.model, signal)
        if (info?.context?.contextWindow !== undefined && info.context.contextWindow > 0) {
          return info.context.contextWindow
        }
      } catch {
        // Fall through to session context / pressure / default window.
      }
    }
    const reqCtxWindow = session.requestContext()?.contextWindow
    if (reqCtxWindow !== undefined && reqCtxWindow > 0) return reqCtxWindow

    try {
      const pressureWindow = this.ctx.tokenMeter.contextPressure(session).contextWindow
      if (pressureWindow !== undefined && pressureWindow > 0) return pressureWindow
    } catch {
      // TokenMeter.contextPressure may be uninitialized in synchronous unit tests.
    }

    const govWindow = this.getRuntime().state.get(session.id)?.contextWindow
    if (govWindow !== undefined && govWindow > 0) return govWindow

    return config.defaultContextWindow
  }

  private async _planAndCompact(
    agent: CompactionAgentContext,
    trigger: 'pressure' | 'context-overflow' | 'manual',
    signal: AbortSignal,
    headerOverride?: EpochHeader,
    manualOptions?: {
      readonly sourceCommandId?: CommandId
      readonly flush: () => Promise<void>
    },
  ): Promise<CompactionResult | null> {
    const { session } = agent
    const runtime = this.getRuntime()
    const config = runtime.config
    const entryState = inspectCompactionEntryState(session)
    assertCompactionInactive(
      entryState.unmatchedCompactionStart,
      entryState.latestEndSeedSeq,
      `${trigger} compaction`,
    )

    if (trigger === 'manual' && entryState.openTurn !== null) {
      throw new ManualCompactionError('busy', 'manual compaction: the session already has an open turn')
    }

    const route = headerOverride !== undefined
      ? completeRoute(headerOverride.config)
      : resolveSessionRoute(agent)
    if (trigger === 'pressure' && route === undefined) {
      return null
    }

    const contextWindow = await this._resolveContextWindow(route, session, config, signal)
    // Re-verify lock after async model resolution.
    const postResolveState = inspectCompactionEntryState(session)
    assertCompactionInactive(
      postResolveState.unmatchedCompactionStart,
      postResolveState.latestEndSeedSeq,
      `${trigger} compaction`,
    )

    const effectiveHeader = headerOverride ?? session.requestHeader()
    const measurement = this.ctx.tokenMeter.measure(session, effectiveHeader)
    const govState = runtime.state.getOrCreate(session.id)
    govState.contextWindow = contextWindow
    govState.lastPressureTokens = measurement.totalTokens

    let candidates = classifyCandidates(session, measurement, govState, config)
    let onlySuperseded = false
    let verdictUsage: TokenUsage | undefined

    let plan = planOptimalSuffixCut({
      session,
      measurement,
      candidates,
      govState,
      config,
      contextWindow,
      trigger,
      onlySuperseded: false,
    })

    if (!plan.shouldAct || plan.startSeq === undefined || plan.endSeq === undefined) {
      if (trigger === 'context-overflow') {
        this.ctx.get('toolResultPruner')?.pruneSession(session)
      }
      return null
    }

    // Epoch Semantic Verdict check when active 'aged' items exist in the planned suffix span.
    if (plan.requiresSemanticVerdict && plan.startIdx !== undefined && plan.endIdx !== undefined) {
      const spanCandidates = candidates.filter(
        c => !c.protected && c.surfaceIndex >= plan.startIdx! && c.surfaceIndex <= plan.endIdx!,
      )
      const verdict = await evaluateSemanticVerdict({
        ctx: this.ctx,
        session,
        candidates: spanCandidates,
        govState,
        config,
        occupancyRatio: plan.occupancyRatio,
        provider: route?.provider ?? '',
        model: route?.model ?? '',
        signal,
      })
      verdictUsage = verdict.usage

      if (verdict.onlySupersededFallback) {
        onlySuperseded = true
        plan = planOptimalSuffixCut({
          session,
          measurement,
          candidates,
          govState,
          config,
          contextWindow,
          trigger,
          onlySuperseded: true,
        })
      } else if (verdict.keepRefs.length > 0) {
        const keepSet = new Set(verdict.keepRefs)
        candidates = candidates.map(c =>
          matchesVerdictRef(c, keepSet)
            ? { ...c, protected: true, reason: 'protected: semantic verdict keepRefs' }
            : c,
        )
        plan = planOptimalSuffixCut({
          session,
          measurement,
          candidates,
          govState,
          config,
          contextWindow,
          trigger,
          onlySuperseded: false,
        })
      }
    }

    if (!plan.shouldAct || plan.startSeq === undefined || plan.endSeq === undefined) {
      return null
    }

    return this._executeTransaction(
      session,
      plan.startSeq,
      plan.endSeq,
      agent,
      {
        owner: trigger === 'manual' ? null : 'current-turn',
        stability: trigger === 'manual' ? 'selected-span' : 'whole-surface',
        candidates,
        onlySuperseded,
        allowUnclassifiedArchive: trigger === 'context-overflow' || trigger === 'manual',
        ...(verdictUsage === undefined ? {} : { verdictUsage }),
        ...(manualOptions?.sourceCommandId === undefined ? {} : { sourceCommandId: manualOptions.sourceCommandId }),
        ...(manualOptions?.flush === undefined ? {} : { flush: manualOptions.flush }),
      },
      signal,
    )
  }

  private async _buildLosslessCheckpoint(
    session: Session,
    prepared: PreparedSpan,
    candidates: readonly CompactionCandidate[],
    onlySuperseded: boolean,
    allowUnclassifiedArchive: boolean,
  ): Promise<{
    readonly rawSummaryBlocks: ContentBlock[]
    readonly framedBlocks: ContentBlock[]
    readonly compactedNodeCount: number
  }> {
    const runtime = this.getRuntime()
    const candidateBySeq = new Map<SessionSeq, CompactionCandidate>()
    for (const c of candidates) {
      candidateBySeq.set(c.seq, c)
    }

    // Identify which seqs in shadowedSeqs are eligible to be folded into [ACI-REF ...] handles.
    const foldableSeqs = new Map<SessionSeq, CompactionCandidate>()
    const compactedToolCallIds = new Set<string>()

    for (const seq of prepared.shadowedSeqs) {
      const cand = candidateBySeq.get(seq)
      if (cand !== undefined) {
        if (cand.protected) continue
        if (onlySuperseded && cand.tier !== 'superseded') continue
        foldableSeqs.set(seq, cand)
      } else if (allowUnclassifiedArchive && !onlySuperseded) {
        // Explicit manual /compact or emergency context-overflow span with non-classified bulky nodes.
        // oxlint-disable-next-line typescript/no-deprecated
        const ev = session.eventAt(seq)
        if (ev !== undefined && isSurfaceEvent(ev) && ev.type !== 'system/message') {
          const text = extractSurfaceEventText(session, ev)
          const estTokens = Math.ceil(text.length / 4)
          const govState = runtime.state.getOrCreate(session.id)
          const isErrorProtected = govState.latestUnresolvedErrorSeq === seq
          const isPinned = [...govState.pinnedRefs].some(
            p => p === String(seq) || p === `seq:${seq}` || (p.length >= 8 && text.includes(p)),
          )
          if (!isErrorProtected && !isPinned && estTokens >= 60) {
            foldableSeqs.set(seq, {
              seq,
              surfaceIndex: session.surface.nodes.indexOf(seq),
              tier: 'superseded',
              stepAge: 0,
              tokens: estTokens,
              heuristicTokens: estTokens,
              eventType: ev.type,
              reason: 'archived in manual/overflow span',
              protected: false,
            })
          }
        }
      }
    }

    for (const seq of foldableSeqs.keys()) {
      // oxlint-disable-next-line typescript/no-deprecated
      const ev = session.eventAt(seq)
      if (ev?.type === 'tool/result') {
        compactedToolCallIds.add(String(ev.data.message.toolCallId))
      }
    }

    const archivedLines: string[] = []
    const preservedLines: string[] = []

    for (const seq of prepared.shadowedSeqs) {
      // oxlint-disable-next-line typescript/no-deprecated
      const ev = session.eventAt(seq)
      if (ev === undefined) continue

      const foldable = foldableSeqs.get(seq)
      if (foldable !== undefined) {
        const rawText = extractSurfaceEventText(session, ev)
        const record = await runtime.store.put({
          sessionId: session.id,
          kind: inferArtifactKind(foldable),
          content: rawText,
          estimatedTokens: foldable.tokens,
          sourceSeqs: [seq],
          ...(foldable.toolName === undefined ? {} : { toolName: foldable.toolName }),
          ...(ev.type === 'tool/result' ? { toolCallId: ev.data.message.toolCallId } : {}),
          ...(foldable.targetKey === undefined ? {} : { filePath: foldable.targetKey }),
        })
        const refUri = record.refId.startsWith('artifact://')
          ? record.refId
          : `artifact://${record.sha256}`
        const label = foldable.toolName
          ? `${foldable.eventType}:${foldable.toolName}${foldable.targetKey ? ` (${foldable.targetKey})` : ''}`
          : foldable.eventType
        const excerpt = singleLineExcerpt(record.content, 96)
        archivedLines.push(
          `- [${label} | ${foldable.tier}] ${excerpt} [ACI-REF ${refUri} | seq ${seq} | call aci_expand to view]`,
        )
      } else {
        const preserved = formatPreservedEvent(session, ev, compactedToolCallIds)
        if (preserved.length > 0) {
          preservedLines.push(preserved)
        }
      }
    }

    const sections: string[] = ['## ACI Lossless Compaction Checkpoint']
    if (archivedLines.length > 0) {
      sections.push('### Reversible Archived Artifacts', ...archivedLines)
    }
    if (preservedLines.length > 0) {
      sections.push('### Preserved Span Context', ...preservedLines)
    }

    const checkpointBody = sections.join('\n')
    const rawSummaryBlocks: ContentBlock[] = [{ type: 'text', text: checkpointBody }]
    const framedBlocks: ContentBlock[] = [
      { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
      ...rawSummaryBlocks,
      { type: 'text', text: SUMMARY_CLOSE_TAG },
    ]

    return {
      rawSummaryBlocks,
      framedBlocks,
      compactedNodeCount: foldableSeqs.size,
    }
  }

  private async _executeTransaction(
    session: Session,
    start: SessionSeq,
    end: SessionSeq,
    agent: CompactionAgentContext,
    options: {
      readonly owner: 'current-turn' | null
      readonly stability: 'whole-surface' | 'selected-span'
      readonly candidates: readonly CompactionCandidate[]
      readonly onlySuperseded: boolean
      readonly allowUnclassifiedArchive: boolean
      readonly verdictUsage?: TokenUsage
      readonly sourceCommandId?: CommandId
      readonly flush?: () => Promise<void>
    },
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    if (options.owner === null) signal?.throwIfAborted()
    const selection = validateSurfaceRegion(session, start, end)
    const entryState = inspectCompactionEntryState(session)
    assertCompactionInactive(
      entryState.unmatchedCompactionStart,
      entryState.latestEndSeedSeq,
      'compaction',
    )

    let owner: number | null
    if (options.owner === null) {
      if (entryState.openTurn !== null) {
        throw new ManualCompactionError('busy', 'manual compaction: the session already has an open turn')
      }
      owner = null
    } else {
      if (entryState.openTurn === null) {
        throw new Error('compactRegion: no open turn — automatic compaction events must be enclosed in a turn')
      }
      owner = entryState.openTurn
    }

    const compactionId = brandString<CompactionId>(randomUUID())
    const lifecycle = {
      compactionId,
      ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
      turn: owner,
    }

    const startEvent = session.append('compaction/start', lifecycle)
    const meter = this.ctx.tokenMeter
    const assertStable = options.stability === 'whole-surface'
      ? assertWholeSurfaceUnchanged
      : assertSelectedSpanStable

    let failure: TransactionFailure | undefined
    let flushFailure: unknown
    let result: CompactionResult | undefined
    let closed = false
    let closing = false
    let stage: TransactionFailure['stage'] = 'summary'

    try {
      signal?.throwIfAborted()
      const prepared = prepareSpan(meter, session, selection)
      const built = await this._buildLosslessCheckpoint(
        session,
        prepared,
        options.candidates,
        options.onlySuperseded,
        options.allowUnclassifiedArchive,
      )

      signal?.throwIfAborted()
      assertStable(meter, session, prepared)

      const checkpointMessage: UserMessage = createUserMessage({
        content: built.framedBlocks,
        source: compactCheckpointSource(compactionId, options.sourceCommandId),
      })

      const checkpointTokenCount = meter.estimateMessage(checkpointMessage)
      if (checkpointTokenCount >= prepared.shadowedRouteTokenCount) {
        throw new Error(
          `ACI checkpoint is not smaller than shadowed span (${checkpointTokenCount} estimated tokens >= ${prepared.shadowedRouteTokenCount})`,
        )
      }

      const route = resolveSessionRoute(agent)
      const summaryProvider = this.resolvedConfig.summarizationProvider || route?.provider || 'aci-deterministic'
      const summaryModel = this.resolvedConfig.summarizationModel || route?.model || 'aci-dto-checkpoint'

      // CRITICAL ADJACENCY INVARIANT: `compaction/summary` -> `user/message` (replace) -> `compaction/end`
      // with zero async yields or intermediate events!
      stage = 'commit'
      const summaryEvent = session.append('compaction/summary', {
        compactionId,
        ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
        summary: built.rawSummaryBlocks,
        shadowedRange: { start, end },
        shadowedSeqs: [...prepared.shadowedSeqs],
        shadowedTokenCount: prepared.shadowedTokenCount,
        provider: summaryProvider,
        model: summaryModel,
        ...(options.verdictUsage === undefined ? {} : { usage: options.verdictUsage }),
      })

      session.append('user/message', checkpointMessage, {
        surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
        sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...prepared.shadowedSeqs],
      })

      closing = true
      const endEvent = session.append('compaction/end', lifecycle)
      closed = true

      // Update session governance ledger after durable commit succeeds.
      const govState = this.getRuntime().state.getOrCreate(session.id)
      govState.lastCompactionStep = govState.stepCount
      govState.ledger.compactionCount += 1
      govState.ledger.compactedNodes += Math.max(1, built.compactedNodeCount)
      govState.ledger.compactedTokensSaved += Math.max(0, prepared.shadowedRouteTokenCount - checkpointTokenCount)

      result = {
        compactionId,
        ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
        startSeq: startEvent.seq,
        summarySeq: summaryEvent.seq,
        endSeq: endEvent.seq,
        summary: built.rawSummaryBlocks,
        shadowedRange: { start, end },
        shadowedSeqs: [...prepared.shadowedSeqs],
        shadowedTokenCount: prepared.shadowedTokenCount,
      }
    } catch (error: unknown) {
      failure = { error, stage: closing ? 'commit' : stage }
      if (!closing) {
        closing = true
        try {
          session.append('compaction/end', { ...lifecycle, error: errorChain(error) })
          closed = true
        } catch (closeError: unknown) {
          failure = { error: closeError, stage: 'commit' }
        }
      }
    }

    if (closed && options.flush !== undefined) {
      try {
        await options.flush()
      } catch (error: unknown) {
        flushFailure = error
      }
    }

    if (options.owner === null) signal?.throwIfAborted()
    if (failure !== undefined) {
      if (options.owner === null) throwManualFailure(failure)
      throw failure.error
    }
    if (flushFailure !== undefined) {
      throw new ManualCompactionError(
        'persistence',
        'manual compaction durability checkpoint failed',
        { cause: flushFailure },
      )
    }
    if (result === undefined) {
      throw new Error('ACI compaction committed without a result')
    }
    return result
  }

  override async compactIfNeeded(
    agent: CompactionAgentContext,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    return this._planAndCompact(agent, trigger, signal)
  }

  override compactNow(
    agent: ManualCompactAgentContext,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    let taskPromise: Promise<CompactionResult | null>
    try {
      taskPromise = agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          return await this._planAndCompact(
            agent,
            'manual',
            operationSignal,
            undefined,
            {
              ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
              flush: async () => {
                await this.ctx.sessions.flush(agent.session)
              },
            },
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
    return taskPromise
  }

  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: CompactionAgentContext,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const runtime = this.getRuntime()
    const measurement = this.ctx.tokenMeter.measure(agent.session)
    const govState = runtime.state.getOrCreate(agent.session.id)
    const candidates = classifyCandidates(agent.session, measurement, govState, runtime.config)

    return this._executeTransaction(
      agent.session,
      start,
      end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        candidates,
        onlySuperseded: false,
        allowUnclassifiedArchive: true,
      },
      signal,
    )
  }
}

export default AciCompactionEngine
