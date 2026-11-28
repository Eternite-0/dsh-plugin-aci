/**
 * Epoch semantic-verdict sidecar (`purpose: 'aci-verdict'`, strictly toolless `tools: []`)
 * with cooperative timeout, call-budget enforcement (`<= 4` per session), and the
 * low-occupancy `< 0.70` `onlySupersededFallback` safety iron law ("无授权不盲删").
 *
 * @module dsh-plugin-aci/semantic-verdict
 */

import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { extractBlocksText, extractSurfaceEventText } from './dp-planner.js'
import type {
  CompactionCandidate,
  ResolvedAciConfig,
  SessionGovernanceState,
} from './types.js'

/** Structured decision returned by {@link evaluateSemanticVerdict}. */
export interface EpochVerdictResult {
  readonly keepRefs: readonly string[]
  readonly compressRefs: readonly string[]
  readonly onlySupersededFallback: boolean
  readonly llmCalled: boolean
  readonly usage?: TokenUsage
  readonly error?: string
}

interface CompactCandidateMetadata {
  readonly id: string
  readonly tier: 'superseded' | 'aged'
  readonly path: string
  readonly tokens: number
  readonly symbolOutline: string
  readonly summary160: string
}

const VERDICT_SYSTEM_PROMPT = [
  'You are the Adaptive Context Intelligence (ACI) epoch semantic-verdict classifier.',
  'Decide which aged surface candidates must stay verbatim ("keepRefs") for the current active task vs which can be folded into reversible [ACI-REF] handles ("compressRefs").',
  'Respond ONLY with strict JSON of the exact shape: {"keepRefs":["..."],"compressRefs":["..."]}.',
  'Do not call tools, do not include prose, and do not wrap in markdown fences.',
].join(' ')

/** Canonical verdict identifier for a {@link CompactionCandidate} (`seq:<n>`). */
export function candidateVerdictId(candidate: CompactionCandidate): string {
  return `seq:${candidate.seq}`
}

/** Check whether a candidate matches any ref string in a verdict `keepRefs` / `compressRefs` set. */
export function matchesVerdictRef(
  candidate: CompactionCandidate,
  refs: ReadonlySet<string>,
): boolean {
  if (refs.size === 0) return false
  const canonical = candidateVerdictId(candidate)
  const rawSeq = String(candidate.seq)
  if (refs.has(canonical) || refs.has(rawSeq) || refs.has(`#${rawSeq}`)) {
    return true
  }
  if (candidate.refId !== undefined && refs.has(candidate.refId)) {
    return true
  }
  return false
}

/**
 * Extract a language-agnostic structural outline (indented headers, top-level declarations,
 * or colon-delimited structural markers) without hardcoded language regexes.
 */
function buildSymbolOutline(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0)

  const structural: string[] = []
  for (const line of lines) {
    if (structural.length >= 4) break
    const firstChar = line[0] ?? ''
    const hasDelimiter = line.includes('(') || line.includes('{') || line.includes(':') || firstChar === '#'
    if (hasDelimiter && line.length <= 96) {
      structural.push(line.slice(0, 48))
    }
  }

  const joined = (structural.length > 0 ? structural : lines.slice(0, 2)).join(' | ')
  return joined.length <= 120 ? joined : `${joined.slice(0, 117)}...`
}

function buildSummary160(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= 160) return collapsed
  return `${collapsed.slice(0, 157)}...`
}

function parseStrictVerdictJson(rawText: string): {
  readonly keepRefs: readonly string[]
  readonly compressRefs: readonly string[]
} {
  let cleaned = rawText.trim()
  if (cleaned.startsWith('```')) {
    cleaned = cleaned
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim()
  }

  const parsed: unknown = JSON.parse(cleaned)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('aci-verdict response is not a JSON object')
  }

  const record = parsed as Record<string, unknown>
  if (!Array.isArray(record.keepRefs) || !Array.isArray(record.compressRefs)) {
    throw new Error('aci-verdict JSON must contain array fields "keepRefs" and "compressRefs"')
  }

  const normalizeEntry = (item: unknown): string | null => {
    if (typeof item === 'string' && item.trim().length > 0) return item.trim()
    if (typeof item === 'number' && Number.isInteger(item) && item >= 0) return `seq:${item}`
    return null
  }

  const keepRefs = record.keepRefs
    .map(normalizeEntry)
    .filter((v): v is string => v !== null)
  const compressRefs = record.compressRefs
    .map(normalizeEntry)
    .filter((v): v is string => v !== null)

  return { keepRefs, compressRefs }
}

/**
 * Evaluate Epoch Semantic Verdict over selected compaction candidates:
 * - Zero LLM calls when all active candidates are `'superseded'`.
 * - Bounded (`< config.maxSemanticVerdictCalls`), toolless (`tools: []`), cooperative-timeout
 *   sidecar JSON call when `'aged'` candidates are present.
 * - Enforces the Safety Iron Law ("无授权不盲删"): whenever verdict is disabled, budget-exhausted,
 *   timed out, or malformed AND `occupancyRatio < config.lowOccupancyFallbackThreshold` (`0.70`),
 *   returns `onlySupersededFallback: true` so zero active `'aged'` items are blindly folded.
 */
export async function evaluateSemanticVerdict(params: {
  ctx: Context
  session: Session
  candidates: readonly CompactionCandidate[]
  govState: SessionGovernanceState
  config: ResolvedAciConfig
  occupancyRatio: number
  provider: string
  model: string
  signal?: AbortSignal
}): Promise<EpochVerdictResult> {
  const {
    ctx,
    session,
    candidates,
    govState,
    config,
    occupancyRatio,
    provider,
    model,
    signal,
  } = params

  const activeCandidates = candidates.filter(c => !c.protected)
  if (activeCandidates.length === 0) {
    return {
      keepRefs: [],
      compressRefs: [],
      onlySupersededFallback: false,
      llmCalled: false,
    }
  }

  const agedCandidates = activeCandidates.filter(c => c.tier === 'aged')
  const supersededCandidates = activeCandidates.filter(c => c.tier === 'superseded')

  // Rule 1: Purely 'superseded' candidates require ZERO LLM calls.
  if (agedCandidates.length === 0) {
    return {
      keepRefs: [],
      compressRefs: activeCandidates.map(candidateVerdictId),
      onlySupersededFallback: false,
      llmCalled: false,
    }
  }

  const fallbackWhenUnverified = (
    llmCalled: boolean,
    errorMsg: string,
    usage?: TokenUsage,
  ): EpochVerdictResult => {
    if (occupancyRatio < config.lowOccupancyFallbackThreshold) {
      return {
        keepRefs: agedCandidates.map(candidateVerdictId),
        compressRefs: supersededCandidates.map(candidateVerdictId),
        onlySupersededFallback: true,
        llmCalled,
        ...(usage === undefined ? {} : { usage }),
        error: errorMsg,
      }
    }
    return {
      keepRefs: [],
      compressRefs: activeCandidates.map(candidateVerdictId),
      onlySupersededFallback: false,
      llmCalled,
      ...(usage === undefined ? {} : { usage }),
      error: errorMsg,
    }
  }

  // Rule 2: Check config gate, per-session call cap (default 4), and route availability.
  if (!config.enableSemanticVerdict) {
    return fallbackWhenUnverified(false, 'semantic verdict disabled by configuration')
  }
  if (govState.semanticVerdictCalls >= config.maxSemanticVerdictCalls) {
    return fallbackWhenUnverified(
      false,
      `semantic verdict budget exhausted (${govState.semanticVerdictCalls}/${config.maxSemanticVerdictCalls})`,
    )
  }

  const llm = ctx.get('llm')
  const targetProvider = config.summarizationProvider.length > 0 ? config.summarizationProvider : provider
  const targetModel = config.summarizationModel.length > 0 ? config.summarizationModel : model
  if (llm === undefined || targetProvider.length === 0 || targetModel.length === 0) {
    return fallbackWhenUnverified(false, 'no LLM route available for semantic verdict')
  }

  // Build compact candidate metadata (never re-sending full multi-KB payloads).
  const compactItems: CompactCandidateMetadata[] = activeCandidates.map((cand) => {
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(cand.seq)
    const rawText = event === undefined ? '' : extractSurfaceEventText(session, event)
    return {
      id: candidateVerdictId(cand),
      tier: cand.tier,
      path: cand.targetKey ?? cand.toolName ?? cand.eventType,
      tokens: cand.tokens,
      symbolOutline: buildSymbolOutline(rawText),
      summary160: buildSummary160(rawText),
    }
  })

  // Extract brief active task tail preview so the classifier knows current task focus.
  const tailSeqs = session.surface.nodes.slice(-3)
  const tailSnippets: string[] = []
  for (const seq of tailSeqs) {
    // oxlint-disable-next-line typescript/no-deprecated
    const ev = session.eventAt(seq)
    if (ev !== undefined && ev.type !== 'system/message') {
      tailSnippets.push(buildSummary160(extractSurfaceEventText(session, ev)))
    }
  }

  const userPayload = JSON.stringify({
    activeTaskTail: tailSnippets,
    unverifiedMutatingFiles: [...govState.unverifiedMutatingFiles],
    candidates: compactItems,
  })

  govState.semanticVerdictCalls += 1
  govState.ledger.semanticVerdictCalls += 1

  const timeoutSignal = AbortSignal.timeout(Math.max(1, config.semanticVerdictTimeoutMs))
  const combinedSignal = signal === undefined
    ? timeoutSignal
    : AbortSignal.any([signal, timeoutSignal])

  let capturedUsage: TokenUsage | undefined
  try {
    combinedSignal.throwIfAborted()
    const assembler = new BlockAssembler()
    for await (const chunk of llm.stream({
      provider: targetProvider,
      model: targetModel,
      system: VERDICT_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: userPayload }],
        },
      ],
      tools: [],
      temperature: 0,
      maxTokens: Math.min(config.summaryMaxTokens, 1024),
      sessionId: session.id,
      purpose: 'aci-verdict',
      signal: combinedSignal,
    })) {
      assembler.push(chunk)
    }

    capturedUsage = assembler.usage
    if (assembler.finish.kind === 'error' || assembler.finish.kind === 'aborted') {
      throw LlmError.fromFailure(assembler.finish.failure)
    }
    if (assembler.finish.kind === 'max-tokens') {
      throw new Error('aci-verdict output truncated at maxTokens')
    }

    const rawText = extractBlocksText(assembler.blocks(), { trim: true })
    const parsed = parseStrictVerdictJson(rawText)
    const rawKeepSet = new Set(parsed.keepRefs)
    const rawCompressSet = new Set(parsed.compressRefs)

    const resolvedKeep: string[] = []
    const resolvedCompress: string[] = []

    for (const cand of activeCandidates) {
      const id = candidateVerdictId(cand)
      if (matchesVerdictRef(cand, rawKeepSet)) {
        resolvedKeep.push(id)
      } else if (cand.tier === 'superseded' || matchesVerdictRef(cand, rawCompressSet)) {
        resolvedCompress.push(id)
      } else if (occupancyRatio < config.lowOccupancyFallbackThreshold) {
        // Safety iron law: an 'aged' candidate not explicitly authorized in compressRefs stays protected below 0.70!
        resolvedKeep.push(id)
      } else {
        resolvedCompress.push(id)
      }
    }

    return {
      keepRefs: resolvedKeep,
      compressRefs: resolvedCompress,
      onlySupersededFallback: false,
      llmCalled: true,
      ...(capturedUsage === undefined ? {} : { usage: capturedUsage }),
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return fallbackWhenUnverified(true, message, capturedUsage)
  }
}
