/**
 * Per-session governance state, disjoint KV-cache hit-rate (`rho`) telemetry,
 * online step-horizon estimator (`H in 2..12`), and Cordis lifecycle observers.
 *
 * @module dsh-plugin-aci/state
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import type { FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import { lastAssistantStreamChunk, type TokenUsage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'

import { parseArtifactHexRef } from './store.js'
import type {
  AciHostRuntime,
  ActiveDedupEntry,
  CommandRunObservation,
  ISessionStateManager,
  ResolvedAciConfig,
  SessionGovernanceState,
  SessionLedgerStats,
  ToolReadObservation,
} from './types.js'

const EMA_PREV_WEIGHT = 0.3
const EMA_SAMPLE_WEIGHT = 0.7
const SHELL_TOOL_NAMES = new Set([
  'bash',
  'pwsh',
  'powershell',
  'sh',
  'zsh',
  'cmd',
  'shell',
  'exec',
  'terminal',
  'run_command',
])

/**
 * Normalize a file path key for cross-step mutation and read-history tracking.
 */
export function normalizePathKey(filePath: string): string {
  const trimmed = filePath.trim().replace(/\\/g, '/')
  if (trimmed.length > 1 && trimmed.endsWith('/')) {
    return trimmed.slice(0, -1)
  }
  return trimmed
}

function normalizePinnedRef(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const hex = parseArtifactHexRef(trimmed)
  if (hex) {
    return `artifact://${hex}`
  }
  if (/^#\d+$/.test(trimmed)) {
    return `seq:${trimmed.slice(1)}`
  }
  return trimmed
}

function createInitialLedger(): SessionLedgerStats {
  return {
    dedupHits: 0,
    dedupTokensSaved: 0,
    prunedNodes: 0,
    prunedTokensSaved: 0,
    compactionCount: 0,
    compactedNodes: 0,
    compactedTokensSaved: 0,
    expandCalls: 0,
    expandHits: 0,
    semanticVerdictCalls: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    totalOutputTokens: 0,
  }
}

function isRangeCoveredBy(
  older: ToolReadObservation,
  newer: ToolReadObservation,
): boolean {
  if (newer.offset === undefined && newer.limit === undefined) {
    return true
  }
  if (older.offset !== undefined && older.limit !== undefined && newer.offset !== undefined && newer.limit !== undefined) {
    const olderEnd = older.offset + older.limit
    const newerEnd = newer.offset + newer.limit
    return newer.offset <= older.offset && newerEnd >= olderEnd
  }
  return older.offset === newer.offset && older.limit === newer.limit
}

/**
 * Isolated per-session governance state manager and KV-cache horizon estimator.
 */
export class SessionStateManager implements ISessionStateManager {
  private readonly states = new Map<SessionId, SessionGovernanceState>()
  private readonly hasUsageSample = new Set<SessionId>()
  private readonly seenTurnSteps = new Map<SessionId, Set<string>>()
  private readonly pendingDedupCalls = new Map<string, string>()

  constructor(readonly config?: Partial<ResolvedAciConfig>) {}

  getOrCreate(sessionId: SessionId): SessionGovernanceState {
    let state = this.states.get(sessionId)
    if (!state) {
      state = {
        sessionId,
        stepCount: 0,
        currentTurn: 0,
        observedCacheHitRate: 0,
        contextWindow: this.config?.defaultContextWindow,
        lastPressureTokens: undefined,
        unverifiedMutatingFiles: new Set<string>(),
        recentModifiedFiles: new Map<string, number>(),
        latestUnresolvedErrorSeq: null,
        pinnedRefs: new Set<string>(),
        activeDedupMap: new Map<string, ActiveDedupEntry>(),
        fileReadHistory: new Map<string, ToolReadObservation[]>(),
        commandRunHistory: [],
        lastCompactionStep: -Infinity,
        semanticVerdictCalls: 0,
        ledger: createInitialLedger(),
      }
      this.states.set(sessionId, state)
    }
    return state
  }

  get(sessionId: SessionId): SessionGovernanceState | undefined {
    return this.states.get(sessionId)
  }

  delete(sessionId: SessionId): boolean {
    this.hasUsageSample.delete(sessionId)
    this.seenTurnSteps.delete(sessionId)
    const prefix = `${sessionId}:`
    for (const key of this.pendingDedupCalls.keys()) {
      if (key.startsWith(prefix)) {
        this.pendingDedupCalls.delete(key)
      }
    }
    return this.states.delete(sessionId)
  }

  estimateHorizon(sessionId: SessionId): number {
    const state = this.states.get(sessionId)
    if (!state) {
      return 4
    }

    let base: number
    if (state.stepCount <= 1) {
      base = 4
    } else if (state.stepCount <= 4) {
      base = 5
    } else if (state.stepCount <= 10) {
      base = 6
    } else if (state.stepCount <= 20) {
      base = 7
    } else {
      base = 8
    }

    const mutationBoost = state.unverifiedMutatingFiles.size > 0
      ? Math.min(3, 1 + state.unverifiedMutatingFiles.size)
      : 0
    const errorBoost = state.latestUnresolvedErrorSeq !== null ? 2 : 0

    return Math.min(12, Math.max(2, Math.round(base + mutationBoost + errorBoost)))
  }

  pinRefs(sessionId: SessionId, refs: Iterable<string>): string[] {
    const state = this.getOrCreate(sessionId)
    for (const raw of refs) {
      if (typeof raw !== 'string') continue
      const normalized = normalizePinnedRef(raw)
      if (normalized.length > 0) {
        state.pinnedRefs.add(normalized)
      }
    }
    return Array.from(state.pinnedRefs).sort()
  }

  recordUsage(sessionId: SessionId, usage: TokenUsage, contextWindow?: number): void {
    const state = this.getOrCreate(sessionId)
    if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
      state.contextWindow = Math.floor(contextWindow)
    }

    const raw = usage as unknown as Record<string, unknown>
    const hasStandardCache =
      typeof usage.cacheReadTokens === 'number' ||
      typeof usage.cacheWriteTokens === 'number'

    const rawCacheHit =
      typeof raw.prompt_cache_hit_tokens === 'number' && Number.isFinite(raw.prompt_cache_hit_tokens)
        ? Math.max(0, raw.prompt_cache_hit_tokens)
        : undefined
    const rawPromptTotal =
      typeof raw.prompt_tokens === 'number' && Number.isFinite(raw.prompt_tokens)
        ? Math.max(0, raw.prompt_tokens)
        : undefined
    const rawCacheMiss =
      typeof raw.prompt_cache_miss_tokens === 'number' && Number.isFinite(raw.prompt_cache_miss_tokens)
        ? Math.max(0, raw.prompt_cache_miss_tokens)
        : undefined

    const cacheRead =
      typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens)
        ? Math.max(0, usage.cacheReadTokens)
        : (rawCacheHit ?? 0)
    const cacheWrite =
      typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens)
        ? Math.max(0, usage.cacheWriteTokens)
        : 0

    let disjointInput: number
    let totalPromptTokens: number

    if (!hasStandardCache && rawPromptTotal !== undefined && rawCacheHit !== undefined) {
      totalPromptTokens = Math.max(rawPromptTotal, cacheRead + cacheWrite + (rawCacheMiss ?? 0))
      disjointInput = Math.max(0, totalPromptTokens - cacheRead - cacheWrite)
    } else {
      disjointInput =
        typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)
          ? Math.max(0, usage.inputTokens)
          : (rawCacheMiss ?? 0)
      totalPromptTokens = disjointInput + cacheRead + cacheWrite
    }

    const outputTokens =
      typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)
        ? Math.max(0, usage.outputTokens)
        : 0

    state.ledger.totalInputTokens += disjointInput
    state.ledger.totalCacheReadTokens += cacheRead
    state.ledger.totalCacheWriteTokens += cacheWrite
    state.ledger.totalOutputTokens += outputTokens

    if (totalPromptTokens > 0) {
      const sample = Math.min(1, Math.max(0, cacheRead / totalPromptTokens))
      if (!this.hasUsageSample.has(sessionId)) {
        state.observedCacheHitRate = sample
        this.hasUsageSample.add(sessionId)
      } else {
        state.observedCacheHitRate = Math.min(
          1,
          Math.max(0, EMA_PREV_WEIGHT * state.observedCacheHitRate + EMA_SAMPLE_WEIGHT * sample),
        )
      }
      state.lastPressureTokens = totalPromptTokens + outputTokens
    }
  }

  recordStepStart(sessionId: SessionId, turn: number, step: number): SessionGovernanceState {
    const state = this.getOrCreate(sessionId)
    if (Number.isFinite(turn) && turn > state.currentTurn) {
      state.currentTurn = turn
    }

    if (step > 0) {
      let seen = this.seenTurnSteps.get(sessionId)
      if (!seen) {
        seen = new Set<string>()
        this.seenTurnSteps.set(sessionId, seen)
      }
      const key = `${turn}:${step}`
      if (!seen.has(key)) {
        seen.add(key)
        state.stepCount += 1
      }
    }

    return state
  }

  recordFileMutation(sessionId: SessionId, filePath: string, step?: number): void {
    const norm = normalizePathKey(filePath)
    if (!norm) return
    const state = this.getOrCreate(sessionId)
    const effectiveStep = step ?? state.stepCount
    state.unverifiedMutatingFiles.add(norm)
    state.recentModifiedFiles.set(norm, effectiveStep)

    for (const [key, entry] of state.activeDedupMap.entries()) {
      if (entry.targetKey && normalizePathKey(entry.targetKey) === norm) {
        state.activeDedupMap.delete(key)
      }
    }
  }

  markFilesVerified(sessionId: SessionId, filePaths?: Iterable<string>): void {
    const state = this.states.get(sessionId)
    if (!state) return
    if (filePaths === undefined) {
      state.unverifiedMutatingFiles.clear()
      return
    }
    for (const raw of filePaths) {
      const norm = normalizePathKey(raw)
      if (norm) {
        state.unverifiedMutatingFiles.delete(norm)
      }
    }
  }

  recordFileRead(sessionId: SessionId, observation: ToolReadObservation): ToolReadObservation[] {
    const state = this.getOrCreate(sessionId)
    const normKey = normalizePathKey(observation.targetKey)
    const normalizedObs: ToolReadObservation = {
      ...observation,
      targetKey: normKey,
    }

    const existing = state.fileReadHistory.get(normKey) ?? []
    const lastModifiedStep = state.recentModifiedFiles.get(normKey)
    const superseded: ToolReadObservation[] = []

    for (const prev of existing) {
      const staleAcrossEdit =
        lastModifiedStep !== undefined &&
        prev.step <= lastModifiedStep &&
        normalizedObs.step >= lastModifiedStep
      if (staleAcrossEdit || isRangeCoveredBy(prev, normalizedObs)) {
        superseded.push(prev)
      }
    }

    existing.push(normalizedObs)
    state.fileReadHistory.set(normKey, existing)

    if (normKey && normalizedObs.contentHash) {
      state.unverifiedMutatingFiles.delete(normKey)
    }

    return superseded
  }

  recordCommandRun(sessionId: SessionId, observation: CommandRunObservation): void {
    const state = this.getOrCreate(sessionId)
    state.commandRunHistory.push({ ...observation })
  }

  recordErrorSeq(sessionId: SessionId, seq: SessionSeq | null): void {
    const state = this.getOrCreate(sessionId)
    state.latestUnresolvedErrorSeq = seq
  }

  /**
   * Associate a tool `callId` with an `activeDedupMap` key so `session/event` (`tool/result`)
   * can stamp `firstSeenSeq` once the tool result enters the session log.
   */
  registerDedupCall(sessionId: SessionId, callId: ToolCallId | string, dedupKey: string): void {
    this.pendingDedupCalls.set(`${sessionId}:${String(callId)}`, dedupKey)
  }

  /**
   * Stamp committed `SessionSeq` onto pending read, command, and deduplication records matching `callId`.
   */
  bindToolResultSeq(sessionId: SessionId, callId: ToolCallId | string, seq: SessionSeq): void {
    const state = this.states.get(sessionId)
    if (!state) return

    const callKey = `${sessionId}:${String(callId)}`
    const dedupKey = this.pendingDedupCalls.get(callKey)
    if (dedupKey !== undefined) {
      this.pendingDedupCalls.delete(callKey)
      const existing = state.activeDedupMap.get(dedupKey)
      if (existing && existing.firstSeenSeq === undefined) {
        state.activeDedupMap.set(dedupKey, {
          ...existing,
          firstSeenSeq: seq,
        })
      }
    }

    const callIdStr = String(callId)
    for (const [pathKey, list] of state.fileReadHistory.entries()) {
      let updated = false
      const nextList = list.map((item) => {
        if (item.seq === undefined && item.callId !== undefined && String(item.callId) === callIdStr) {
          updated = true
          return { ...item, seq }
        }
        return item
      })
      if (updated) {
        state.fileReadHistory.set(pathKey, nextList)
      }
    }

    for (let i = state.commandRunHistory.length - 1; i >= 0; i -= 1) {
      const cmd = state.commandRunHistory[i]
      if (cmd && cmd.seq === undefined && cmd.callId !== undefined && String(cmd.callId) === callIdStr) {
        state.commandRunHistory[i] = { ...cmd, seq }
        break
      }
    }
  }
}

/**
 * Register HMR-safe session, agent, and passive filesystem lifecycle observers via `ctx.effect(...)`.
 */
export function registerSessionLifecycleHooks(ctx: Context, runtime: AciHostRuntime): () => void {
  const pendingCalls = new Map<string, { readonly name: string; readonly arguments: string }>()

  const clearPendingForSession = (sessionId: SessionId): void => {
    const prefix = `${sessionId}:`
    for (const key of pendingCalls.keys()) {
      if (key.startsWith(prefix)) {
        pendingCalls.delete(key)
      }
    }
  }

  const disposeEffect = ctx.effect(function* () {
    yield ctx.on('session/event', (session: Session, event: SessionEvent) => {
      try {
        switch (event.type) {
          case 'turn/start': {
            runtime.state.recordStepStart(session.id, event.data.turn, 0)
            break
          }
          case 'step/start': {
            runtime.state.recordStepStart(session.id, event.data.turn, event.data.step)
            break
          }
          case 'request/context': {
            if (typeof event.data.contextWindow === 'number' && event.data.contextWindow > 0) {
              runtime.state.getOrCreate(session.id).contextWindow = event.data.contextWindow
            }
            break
          }
          case 'assistant/message': {
            if (event.data.usage) {
              runtime.state.recordUsage(
                session.id,
                event.data.usage,
                session.requestContext()?.contextWindow,
              )
            }
            break
          }
          case 'assistant/attempt': {
            const usageChunk = lastAssistantStreamChunk(event.data.stream, 'usage')
            if (usageChunk?.usage) {
              runtime.state.recordUsage(
                session.id,
                usageChunk.usage,
                session.requestContext()?.contextWindow,
              )
            }
            break
          }
          case 'compaction/summary': {
            if (event.data.usage) {
              runtime.state.recordUsage(
                session.id,
                event.data.usage,
                session.requestContext()?.contextWindow,
              )
            }
            break
          }
          case 'tool/call': {
            pendingCalls.set(`${session.id}:${String(event.data.callId)}`, {
              name: event.data.name,
              arguments: event.data.arguments,
            })
            break
          }
          case 'tool/result': {
            const callId = event.data.message.toolCallId
            const callKey = `${session.id}:${String(callId)}`
            const callInfo = pendingCalls.get(callKey)
            pendingCalls.delete(callKey)

            if (runtime.state instanceof SessionStateManager) {
              runtime.state.bindToolResultSeq(session.id, callId, event.seq)
            }

            if (event.data.message.isError) {
              runtime.state.recordErrorSeq(session.id, event.seq)
            } else if (callInfo && SHELL_TOOL_NAMES.has(callInfo.name.toLowerCase())) {
              runtime.state.recordErrorSeq(session.id, null)
              runtime.state.markFilesVerified(session.id)
            }
            break
          }
          default:
            break
        }
      } catch {
        // Never disrupt post-commit Session event notifications.
      }
    })

    yield ctx.on('session/flush', async (session: Session) => {
      await runtime.store.flushSession(session.id)
    })

    yield ctx.on('session/disposed', (session: Session) => {
      clearPendingForSession(session.id)
      runtime.state.delete(session.id)
      void runtime.store.disposeSession(session.id)
    })

    yield ctx.on('agent/disposed', ({ agent }: { agent: Agent }) => {
      clearPendingForSession(agent.session.id)
      runtime.state.delete(agent.session.id)
      void runtime.store.disposeSession(agent.session.id)
    })

    yield ctx.on('fs/write-intent', async (target: FsTarget, actor: object | undefined, next) => {
      try {
        const session = (actor as { agent?: Agent } | undefined)?.agent?.session
        if (session) {
          runtime.state.recordFileMutation(
            session.id,
            target.displayPath || String(target.targetKey),
          )
        }
      } catch {
        // Passive observer; never block fs waterfall.
      }
      return next()
    })

    yield ctx.on('fs/edit-intent', async (target: FsTarget, actor: object | undefined, next) => {
      try {
        const session = (actor as { agent?: Agent } | undefined)?.agent?.session
        if (session) {
          runtime.state.recordFileMutation(
            session.id,
            target.displayPath || String(target.targetKey),
          )
        }
      } catch {
        // Passive observer; never block fs waterfall.
      }
      return next()
    })

    yield ctx.on('fs/observed', (target: FsTarget, observation: FsObservation, actor: object | undefined) => {
      try {
        const session = (actor as { agent?: Agent } | undefined)?.agent?.session
        if (session && observation.kind === 'present') {
          void target
        }
      } catch {
        // Synchronous recorder; MUST NEVER throw.
      }
    })
  }, 'dsh-plugin-aci:lifecycle-hooks')

  return () => {
    void disposeEffect()
  }
}
