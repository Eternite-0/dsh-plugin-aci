/**
 * Cache-aware dynamic programming suffix-cut planner (`k*`) and two-tier
 * candidate classifier (`superseded` vs `aged`) with working-set shields.
 *
 * @module dsh-plugin-aci/dp-planner
 */

import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  isSurfaceEvent,
  type Session,
  type SessionEvent,
  type SessionSeq,
  type SurfaceEventType,
} from '@deepseek-ai/dsh-session'
import type { TokenMeasurement, TokenSurfaceNode } from '@deepseek-ai/dsh-token-meter'
import type {
  CandidateTier,
  CompactionCandidate,
  DpCutEvaluation,
  ResolvedAciConfig,
  SessionGovernanceState,
  ToolReadObservation,
} from './types.js'

/** Minimum route tokens before a surface node is worth replacing with an `[ACI-REF ...]` stub. */
const MIN_CANDIDATE_TOKENS = 60
/** Estimated fixed framing overhead (`<compacted-summary>` wrapper) in tokens. */
const CHECKPOINT_FRAME_OVERHEAD_TOKENS = 72
/** Estimated per-compacted-candidate `[ACI-REF artifact://<sha256> | seq <n> ...]` line cost in tokens. */
const PER_CANDIDATE_REF_TOKENS = 42
/** Estimated per-preserved-node header overhead inside a mixed checkpoint span. */
const PER_PRESERVED_NODE_OVERHEAD_TOKENS = 8

const FILE_READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'cat',
  'open_file',
  'fs_read',
  'get_file',
])

const FILE_MUTATING_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'create_file',
  'edit',
  'edit_file',
  'multi_edit',
  'str_replace',
  'replace',
  'apply_patch',
  'patch',
  'delete',
  'delete_file',
  'remove_file',
  'rename_file',
  'move_file',
  'fs_write',
  'fs_edit',
  'fs_delete',
])

const COMMAND_TOOL_NAMES = new Set([
  'bash',
  'pwsh',
  'powershell',
  'sh',
  'zsh',
  'shell',
  'exec',
  'run_command',
  'terminal',
  'cmd',
  'test',
])

interface ParsedToolCallMeta {
  readonly callId: string
  readonly toolName: string
  readonly args: Readonly<Record<string, unknown>>
  readonly filePath?: string
  readonly command?: string
  readonly offset?: number
  readonly limit?: number
  readonly endLine?: number
}

interface SurfaceNodeDescriptor {
  readonly seq: SessionSeq
  readonly surfaceIndex: number
  readonly nonSystemOrdinal: number | null
  readonly event: SessionEvent
  readonly eventType: SurfaceEventType
  readonly tokens: number
  readonly heuristicTokens: number
  readonly stepAge: number
  readonly text: string
  readonly alreadyCompactedRef: boolean
  readonly refId?: string
  readonly toolName?: string
  readonly callId?: string
  readonly filePath?: string
  readonly normalizedPath?: string
  readonly command?: string
  readonly isFileRead: boolean
  readonly isFileMutation: boolean
  readonly isCommandRun: boolean
  readonly isMutatingTool: boolean
  readonly isErrorResult: boolean
  readonly readStartLine?: number
  readonly readEndLine?: number
  readonly touchedNormalizedPaths: readonly string[]
}

/** Normalize a file path for cross-platform key comparison without filesystem I/O. */
export function normalizePathKey(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, '/')
  const collapsed = trimmed.replace(/\/+/g, '/')
  return collapsed.length > 1 && collapsed.endsWith('/')
    ? collapsed.slice(0, -1)
    : collapsed
}

function safeParseJsonObject(raw: string): Readonly<Record<string, unknown>> {
  if (!raw || raw.trim().length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Readonly<Record<string, unknown>>
    }
  } catch {
    // Ignore malformed tool-call JSON arguments.
  }
  return {}
}

function pickStringField(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return undefined
}

function pickNumberField(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val
    }
  }
  return undefined
}

function extractFilePathFromArgs(args: Readonly<Record<string, unknown>>): string | undefined {
  return pickStringField(args, [
    'path',
    'filePath',
    'file_path',
    'file',
    'target',
    'targetFile',
    'target_file',
    'filename',
  ])
}

function extractCommandFromArgs(args: Readonly<Record<string, unknown>>): string | undefined {
  return pickStringField(args, ['command', 'cmd', 'commandLine', 'script'])
}

function isFileMutatingTool(toolName: string): boolean {
  const lower = toolName.toLowerCase()
  if (FILE_MUTATING_TOOL_NAMES.has(lower)) return true
  return lower.includes('write')
    || lower.includes('edit')
    || lower.includes('patch')
    || lower.includes('delete')
    || lower.includes('replace')
}

function isCommandTool(toolName: string, commandArg?: string): boolean {
  const lower = toolName.toLowerCase()
  if (COMMAND_TOOL_NAMES.has(lower)) return true
  return commandArg !== undefined
}

function isFileReadTool(toolName: string, filePath?: string): boolean {
  const lower = toolName.toLowerCase()
  if (isFileMutatingTool(lower) || COMMAND_TOOL_NAMES.has(lower)) return false
  if (FILE_READ_TOOL_NAMES.has(lower)) return true
  return filePath !== undefined && (lower.includes('read') || lower.includes('view') || lower.includes('cat'))
}

/** Extract and join text blocks from `ContentBlock[]` without subpath dependencies. */
export function extractBlocksText(
  content: readonly ContentBlock[],
  options?: { readonly separator?: string; readonly trim?: boolean },
): string {
  let parts = content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map(b => b.text)
  if (options?.trim === true) parts = parts.map(t => t.trim()).filter(Boolean)
  return parts.join(options?.separator ?? '')
}

/** Extract plain text from any surface event for inspection, ref detection, and checkpointing. */
export function extractSurfaceEventText(session: Session, event: SessionEvent): string {
  const derived = session.deriveEventMessage(event)
  if (derived !== null) {
    const textPart = extractBlocksText(derived.content, { separator: '\n' })
    const toolCalls = derived.content
      .filter(b => b.type === 'tool-call')
      .map(b => `[tool-call ${b.name} ${b.arguments}]`)
      .join('\n')
    if (textPart.length > 0 && toolCalls.length > 0) return `${textPart}\n${toolCalls}`
    return textPart.length > 0 ? textPart : toolCalls
  }
  switch (event.type) {
    case 'user/message':
      return extractBlocksText(event.data.content, { separator: '\n' })
    case 'assistant/message':
    case 'system/message':
    case 'developer/message':
    case 'tool/result':
      return extractBlocksText(event.data.message.content, { separator: '\n' })
    default:
      return ''
  }
}

/** Do not flatten a DSH control message, checkpoint, or opaque content into user text. */
export function isAciSurfaceBarrier(session: Session, event: SessionEvent): boolean {
  if (event.type === 'system/message' || event.type === 'developer/message'
    || event.type === 'user/message') return true
  const message = session.deriveEventMessage(event)
  if (message === null) return true
  if (message.role === 'tool' && (message.isError
    || isAlreadyAciStub(extractBlocksText(message.content)))) return true
  if (message.role === 'assistant' && !message.content.some(block => block.type === 'tool-call')) return true
  return message.content.some(block => block.type !== 'text'
    && !(message.role === 'assistant' && (block.type === 'tool-call' || block.type === 'reasoning')))
}

function extractEmbeddedArtifactRef(text: string): string | undefined {
  const match = /artifact:\/\/([0-9a-f]{8,64})/i.exec(text)
  return match ? `artifact://${match[1]!.toLowerCase()}` : undefined
}

function isAlreadyAciStub(text: string): boolean {
  return /\[ACI-REF artifact:\/\//i.test(text)
}

/**
 * Estimate expected remaining active horizon `H` in `[2, 12]` directly from
 * `SessionGovernanceState` (aligned with `SessionStateManager.estimateHorizon`).
 */
export function estimateHorizonFromGovernance(govState: SessionGovernanceState): number {
  const momentumBase = govState.stepCount <= 2
    ? 4
    : Math.min(8, 4 + Math.floor(govState.stepCount / 4))
  const mutationBoost = govState.unverifiedMutatingFiles.size > 0 ? 2 : 0
  const errorBoost = govState.latestUnresolvedErrorSeq !== null ? 2 : 0
  const recentEditBoost = govState.recentModifiedFiles.size > 0 ? 1 : 0
  const raw = momentumBase + mutationBoost + errorBoost + recentEditBoost
  return Math.max(2, Math.min(12, Math.round(raw)))
}

/**
 * Build a map from event `seq` to session-wide step index, plus tool-call metadata
 * indexed by `ToolCallId` string, in a single pass over the resident V4 log.
 */
function indexSessionLog(
  session: Session,
  govState: SessionGovernanceState,
): {
  readonly stepBySeq: ReadonlyMap<SessionSeq, number>
  readonly effectiveCurrentStep: number
  readonly toolCallsById: ReadonlyMap<string, ParsedToolCallMeta>
  readonly readObsBySeq: ReadonlyMap<SessionSeq, ToolReadObservation>
  readonly readObsByCallId: ReadonlyMap<string, ToolReadObservation>
} {
  const allEvents = session.snapshotEvents()
  const toolCallsById = new Map<string, ParsedToolCallMeta>()
  const stepBySeq = new Map<SessionSeq, number>()

  let stepStartCount = 0
  let maxTurnSeen = 0
  let maxExplicitStep = 0
  for (const ev of allEvents) {
    if (ev.type === 'step/start') stepStartCount += 1
    if ('turn' in ev.data && typeof ev.data.turn === 'number') {
      maxTurnSeen = Math.max(maxTurnSeen, ev.data.turn)
    }
    if ('step' in ev.data && typeof ev.data.step === 'number') {
      maxExplicitStep = Math.max(maxExplicitStep, ev.data.step)
    }
  }

  const useDirectStepField = stepStartCount === 0 && maxTurnSeen <= 1 && maxExplicitStep > 0
  let runningStep = 0
  let lastTurnStepKey = ''

  for (const ev of allEvents) {
    if (ev.type === 'step/start') {
      runningStep += 1
      lastTurnStepKey = `${ev.data.turn}:${ev.data.step}`
    } else if (!useDirectStepField && stepStartCount === 0 && 'turn' in ev.data && 'step' in ev.data) {
      const turnVal = (ev.data as { turn?: unknown }).turn
      const stepVal = (ev.data as { step?: unknown }).step
      if (typeof turnVal === 'number' && typeof stepVal === 'number') {
        const key = `${turnVal}:${stepVal}`
        if (key !== lastTurnStepKey) {
          runningStep += 1
          lastTurnStepKey = key
        }
      }
    }

    if (useDirectStepField && 'step' in ev.data && typeof (ev.data as { step?: unknown }).step === 'number') {
      const explicit = (ev.data as { step: number }).step
      runningStep = Math.max(runningStep, explicit)
      stepBySeq.set(ev.seq, explicit)
    } else {
      stepBySeq.set(ev.seq, runningStep)
    }

    if (ev.type === 'assistant/message') {
      for (const block of ev.data.message.content) {
        if (block.type === 'tool-call') {
          const args = safeParseJsonObject(block.arguments)
          const filePath = extractFilePathFromArgs(args)
          const command = extractCommandFromArgs(args)
          const offset = pickNumberField(args, ['offset', 'startLine', 'start_line'])
          const limit = pickNumberField(args, ['limit', 'maxLines', 'max_lines'])
          const endLine = pickNumberField(args, ['endLine', 'end_line'])
          toolCallsById.set(String(block.id), {
            callId: String(block.id),
            toolName: block.name,
            args,
            ...(filePath === undefined ? {} : { filePath }),
            ...(command === undefined ? {} : { command }),
            ...(offset === undefined ? {} : { offset }),
            ...(limit === undefined ? {} : { limit }),
            ...(endLine === undefined ? {} : { endLine }),
          })
        }
      }
    } else if (ev.type === 'tool/call') {
      const callKey = String(ev.data.callId)
      if (!toolCallsById.has(callKey)) {
        const args = safeParseJsonObject(ev.data.arguments)
        const filePath = extractFilePathFromArgs(args)
        const command = extractCommandFromArgs(args)
        const offset = pickNumberField(args, ['offset', 'startLine', 'start_line'])
        const limit = pickNumberField(args, ['limit', 'maxLines', 'max_lines'])
        const endLine = pickNumberField(args, ['endLine', 'end_line'])
        toolCallsById.set(callKey, {
          callId: callKey,
          toolName: ev.data.name,
          args,
          ...(filePath === undefined ? {} : { filePath }),
          ...(command === undefined ? {} : { command }),
          ...(offset === undefined ? {} : { offset }),
          ...(limit === undefined ? {} : { limit }),
          ...(endLine === undefined ? {} : { endLine }),
        })
      }
    }
  }

  const readObsBySeq = new Map<SessionSeq, ToolReadObservation>()
  const readObsByCallId = new Map<string, ToolReadObservation>()
  for (const list of govState.fileReadHistory.values()) {
    for (const obs of list) {
      if (obs.seq !== undefined) readObsBySeq.set(obs.seq, obs)
      if (obs.callId !== undefined) readObsByCallId.set(String(obs.callId), obs)
    }
  }
  for (const cmdObs of govState.commandRunHistory) {
    if (cmdObs.seq !== undefined && !stepBySeq.has(cmdObs.seq)) {
      stepBySeq.set(cmdObs.seq, cmdObs.step)
    }
  }

  const effectiveCurrentStep = Math.max(govState.stepCount, runningStep)
  return {
    stepBySeq,
    effectiveCurrentStep,
    toolCallsById,
    readObsBySeq,
    readObsByCallId,
  }
}

function buildSurfaceDescriptors(
  session: Session,
  measurement: TokenMeasurement,
  govState: SessionGovernanceState,
): SurfaceNodeDescriptor[] {
  const surfaceNodes = session.surface.nodes
  const priceBySeq = new Map<SessionSeq, TokenSurfaceNode>()
  for (const priced of measurement.nodes) {
    priceBySeq.set(priced.seq, priced)
  }

  const {
    stepBySeq,
    effectiveCurrentStep,
    toolCallsById,
    readObsBySeq,
    readObsByCallId,
  } = indexSessionLog(session, govState)

  const cmdObsBySeq = new Map(
    govState.commandRunHistory
      .filter(c => c.seq !== undefined)
      .map(c => [c.seq!, c]),
  )
  const cmdObsByCallId = new Map(
    govState.commandRunHistory
      .filter(c => c.callId !== undefined)
      .map(c => [String(c.callId), c]),
  )

  const descriptors: SurfaceNodeDescriptor[] = []
  let nonSystemCounter = 0

  for (let i = 0; i < surfaceNodes.length; i += 1) {
    const seq = surfaceNodes[i]!
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(seq)
    if (event === undefined || !isSurfaceEvent(event)) continue

    const alignedNode = measurement.nodes[i]?.seq === seq
      ? measurement.nodes[i]!
      : priceBySeq.get(seq)
    const text = extractSurfaceEventText(session, event)
    const fallbackTokens = Math.max(1, Math.ceil(text.length / 4))
    const tokens = alignedNode?.tokens ?? fallbackTokens
    const heuristicTokens = alignedNode?.heuristicTokens ?? fallbackTokens

    const nonSystemOrdinal = event.type === 'system/message' ? null : nonSystemCounter++

    let toolName: string | undefined
    let callId: string | undefined
    let filePath: string | undefined
    let command: string | undefined
    let readStartLine: number | undefined
    let readEndLine: number | undefined
    let isFileRead = false
    let isFileMutation = false
    let isCommandRun = false
    let isMutatingTool = false
    let isErrorResult = false
    let refId = extractEmbeddedArtifactRef(text)
    let explicitObsStep: number | undefined
    const touchedPaths = new Set<string>()

    if (event.type === 'tool/result') {
      const msgCallId: ToolCallId = event.data.message.toolCallId
      callId = String(msgCallId)
      const callMeta = toolCallsById.get(callId)
      const readObs = readObsBySeq.get(seq) ?? readObsByCallId.get(callId)
      const cmdObs = cmdObsBySeq.get(seq) ?? cmdObsByCallId.get(callId)

      toolName = callMeta?.toolName ?? readObs?.toolName ?? cmdObs?.toolName
      filePath = readObs?.targetKey ?? callMeta?.filePath
      command = cmdObs?.command ?? callMeta?.command
      if (readObs?.refId !== undefined) refId = readObs.refId
      else if (cmdObs?.refId !== undefined) refId = cmdObs.refId

      if (readObs !== undefined) explicitObsStep = readObs.step
      else if (cmdObs !== undefined) explicitObsStep = cmdObs.step

      const effectiveTool = toolName ?? ''
      isMutatingTool = effectiveTool.length > 0 && isFileMutatingTool(effectiveTool)
      isFileMutation = isMutatingTool && filePath !== undefined
      isCommandRun = cmdObs !== undefined || (effectiveTool.length > 0 && isCommandTool(effectiveTool, command))
      isFileRead = readObs !== undefined || (effectiveTool.length > 0 && isFileReadTool(effectiveTool, filePath))

      const startOffset = readObs?.offset ?? callMeta?.offset
      const lineLimit = readObs?.limit ?? callMeta?.limit
      const explicitEnd = callMeta?.endLine
      if (startOffset !== undefined) {
        readStartLine = Math.max(1, startOffset)
        if (explicitEnd !== undefined) {
          readEndLine = Math.max(readStartLine, explicitEnd)
        } else if (lineLimit !== undefined && lineLimit > 0) {
          readEndLine = readStartLine + lineLimit - 1
        }
      }

      isErrorResult = Boolean(event.data.message.isError)
        || event.data.error !== undefined
        || Boolean(cmdObs?.isError)
        || (cmdObs?.exitCode !== undefined && cmdObs.exitCode !== 0)

      if (filePath !== undefined) {
        touchedPaths.add(normalizePathKey(filePath))
      }
    } else if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call') {
          const meta = toolCallsById.get(String(block.id))
          if (meta?.filePath !== undefined) {
            touchedPaths.add(normalizePathKey(meta.filePath))
            filePath ??= meta.filePath
          }
          if (meta !== undefined && isFileMutatingTool(meta.toolName)) {
            isMutatingTool = true
            if (meta.filePath !== undefined) isFileMutation = true
          }
        }
      }
    }

    const eventStep = explicitObsStep ?? stepBySeq.get(seq) ?? 0
    const stepAge = Math.max(0, effectiveCurrentStep - eventStep)
    const normalizedPath = filePath === undefined ? undefined : normalizePathKey(filePath)

    descriptors.push({
      seq,
      surfaceIndex: i,
      nonSystemOrdinal,
      event,
      eventType: event.type,
      tokens,
      heuristicTokens,
      stepAge,
      text,
      alreadyCompactedRef: isAlreadyAciStub(text),
      ...(refId === undefined ? {} : { refId }),
      ...(toolName === undefined ? {} : { toolName }),
      ...(callId === undefined ? {} : { callId }),
      ...(filePath === undefined ? {} : { filePath }),
      ...(normalizedPath === undefined ? {} : { normalizedPath }),
      ...(command === undefined ? {} : { command }),
      isFileRead,
      isFileMutation,
      isCommandRun,
      isMutatingTool,
      isErrorResult,
      ...(readStartLine === undefined ? {} : { readStartLine }),
      ...(readEndLine === undefined ? {} : { readEndLine }),
      touchedNormalizedPaths: [...touchedPaths],
    })
  }

  return descriptors
}

function laterReadCoversEarlier(
  earlier: SurfaceNodeDescriptor,
  later: SurfaceNodeDescriptor,
): boolean {
  // A full-file read (no bounded slice endLine) covers any partial or full read.
  if (later.readEndLine === undefined) return true
  if (earlier.readStartLine !== undefined && earlier.readEndLine !== undefined) {
    const laterStart = later.readStartLine ?? 1
    return laterStart <= earlier.readStartLine && later.readEndLine >= earlier.readEndLine
  }
  // Earlier was a full read while later was only a small partial slice -> not covered!
  return false
}

function matchesPinnedRefs(
  desc: SurfaceNodeDescriptor,
  pinnedRefs: ReadonlySet<string>,
): string | undefined {
  if (pinnedRefs.size === 0) return undefined
  const seqStr = String(desc.seq)
  for (const rawPin of pinnedRefs) {
    const pin = rawPin.trim()
    if (pin.length === 0) continue
    if (pin === seqStr || pin === `seq:${seqStr}` || pin === `#${seqStr}`) {
      return pin
    }
    if (desc.refId !== undefined) {
      const cleanRef = desc.refId.replace(/^artifact:\/\//i, '').toLowerCase()
      const cleanPin = pin.replace(/^artifact:\/\//i, '').toLowerCase()
      if (cleanPin.length >= 8 && (cleanRef === cleanPin || cleanRef.startsWith(cleanPin))) {
        return pin
      }
    }
    if (desc.text.includes(pin)) {
      return pin
    }
    if (pin.toLowerCase().startsWith('artifact://')) {
      const hashPart = pin.slice('artifact://'.length).toLowerCase()
      if (hashPart.length >= 8 && desc.text.toLowerCase().includes(hashPart)) {
        return pin
      }
    }
  }
  return undefined
}

function evaluateShieldReason(
  desc: SurfaceNodeDescriptor,
  allDescriptors: readonly SurfaceNodeDescriptor[],
  govState: SessionGovernanceState,
  config: ResolvedAciConfig,
  supersededByLaterFileOp: boolean,
): string | undefined {
  if (desc.surfaceIndex === 0 && desc.eventType === 'system/message') {
    return 'protected: surface index 0 system/message'
  }
  if (desc.nonSystemOrdinal !== null && desc.nonSystemOrdinal < 3) {
    return 'protected: session head context shield (first 3 non-system messages)'
  }
  if (govState.latestUnresolvedErrorSeq !== null && desc.seq === govState.latestUnresolvedErrorSeq) {
    return 'protected: latest unresolved error seq'
  }
  // Also shield the assistant tool-call message that directly owns latestUnresolvedErrorSeq.
  if (govState.latestUnresolvedErrorSeq !== null && desc.eventType === 'assistant/message') {
    const errDesc = allDescriptors.find(d => d.seq === govState.latestUnresolvedErrorSeq)
    if (errDesc?.callId !== undefined && desc.event.type === 'assistant/message') {
      const ownsErrorCall = desc.event.data.message.content.some(
        b => b.type === 'tool-call' && String(b.id) === errDesc.callId,
      )
      if (ownsErrorCall) return 'protected: assistant tool-call for latest unresolved error'
    }
  }

  const matchedPin = matchesPinnedRefs(desc, govState.pinnedRefs)
  if (matchedPin !== undefined) {
    return `protected: pinned ref (${matchedPin})`
  }

  if (desc.touchedNormalizedPaths.length > 0 && !supersededByLaterFileOp) {
    const normalizedUnverified = new Set(
      [...govState.unverifiedMutatingFiles].map(normalizePathKey),
    )
    const normalizedRecent = new Map<string, number>()
    for (const [p, step] of govState.recentModifiedFiles.entries()) {
      const norm = normalizePathKey(p)
      const prev = normalizedRecent.get(norm)
      if (prev === undefined || step > prev) normalizedRecent.set(norm, step)
    }

    const recentStepWindow = Math.max(3, Math.min(6, config.agedMinStepAge - 1))
    for (const normPath of desc.touchedNormalizedPaths) {
      const hasNewerFileTouch = allDescriptors.some(
        later =>
          later.surfaceIndex > desc.surfaceIndex
          && later.touchedNormalizedPaths.includes(normPath)
          && (later.isFileMutation || (later.isFileRead && (!desc.isFileRead || laterReadCoversEarlier(desc, later)))),
      )
      if (hasNewerFileTouch) continue

      if (normalizedUnverified.has(normPath)) {
        return `protected: unverified mutating file (${desc.filePath ?? normPath})`
      }
      const modStep = normalizedRecent.get(normPath)
      if (modStep !== undefined && Math.max(0, govState.stepCount - modStep) <= recentStepWindow) {
        return `protected: recently modified file (${desc.filePath ?? normPath})`
      }
    }
  }

  return undefined
}

/**
 * Classify surface nodes into Tier-1 (`'superseded'`) and Tier-2 (`'aged'`)
 * compaction candidates while marking Working-Set Shield invariants via `protected: true`.
 */
export function classifyCandidates(
  session: Session,
  measurement: TokenMeasurement,
  govState: SessionGovernanceState,
  config: ResolvedAciConfig,
): CompactionCandidate[] {
  const descriptors = buildSurfaceDescriptors(session, measurement, govState)
  const candidates: CompactionCandidate[] = []

  // Build normalized lookup for mutations recorded in govState after a file read's step.
  const latestMutationStepByPath = new Map<string, number>()
  for (const [rawPath, modStep] of govState.recentModifiedFiles.entries()) {
    const norm = normalizePathKey(rawPath)
    const existing = latestMutationStepByPath.get(norm)
    if (existing === undefined || modStep > existing) {
      latestMutationStepByPath.set(norm, modStep)
    }
  }

  for (let idx = 0; idx < descriptors.length; idx += 1) {
    const desc = descriptors[idx]!
    if (desc.eventType !== 'tool/result' || desc.isErrorResult) continue
    if (desc.alreadyCompactedRef || isAciSurfaceBarrier(session, desc.event)) continue

    let tier: CandidateTier | undefined
    let classificationReason = ''
    let supersededByLaterFileOp = false

    // --- Tier-1 ('superseded', stepAge >= 0, 100% deterministic) ---
    if (desc.eventType === 'tool/result' && desc.tokens >= MIN_CANDIDATE_TOKENS) {
      // 1a. Earlier file read of path X when path X was later edited/written OR read again more completely.
      if (desc.isFileRead && desc.normalizedPath !== undefined) {
        const laterSurfaceOp = descriptors.find(
          later =>
            later.surfaceIndex > desc.surfaceIndex
            && !later.isErrorResult
            && (
              (later.touchedNormalizedPaths.includes(desc.normalizedPath!) && later.isFileMutation)
              || (later.normalizedPath === desc.normalizedPath && later.isFileRead && laterReadCoversEarlier(desc, later))
            ),
        )
        const recordedModStep = latestMutationStepByPath.get(desc.normalizedPath)
        const eventApproxStep = Math.max(0, govState.stepCount - desc.stepAge)
        const mutatedLaterInState = recordedModStep !== undefined && recordedModStep > eventApproxStep

        if (laterSurfaceOp !== undefined || mutatedLaterInState) {
          tier = 'superseded'
          supersededByLaterFileOp = true
          classificationReason = laterSurfaceOp?.isFileMutation || mutatedLaterInState
            ? `superseded: pre-edit file read of ${desc.filePath ?? desc.normalizedPath}`
            : `superseded: earlier file read of ${desc.filePath ?? desc.normalizedPath} covered by seq ${laterSurfaceOp!.seq}`
        }
      }

      // 1b. Identical verbatim read-only output repeated on the current surface.
      if (tier === undefined && !desc.isMutatingTool && !desc.isErrorResult && desc.text.length >= config.duplicateMinChars) {
        const identicalLater = descriptors.find(
          later =>
            later.surfaceIndex > desc.surfaceIndex
            && later.eventType === 'tool/result'
            && !later.isMutatingTool
            && !later.isErrorResult
            && later.toolName === desc.toolName
            && later.text === desc.text,
        )
        if (identicalLater !== undefined) {
          tier = 'superseded'
          supersededByLaterFileOp = desc.isFileRead
          classificationReason = `superseded: duplicate output repeated at seq ${identicalLater.seq}`
        }
      }
    }

    // --- Tier-2 ('aged', stepAge >= config.agedMinStepAge default 7) ---
    if (tier === undefined && desc.stepAge >= config.agedMinStepAge) {
      if (desc.eventType === 'tool/result' && !desc.isMutatingTool && desc.tokens >= MIN_CANDIDATE_TOKENS) {
        tier = 'aged'
        classificationReason = `aged: read-only tool result (${desc.stepAge} steps old >= ${config.agedMinStepAge})`

      }
    }

    if (tier === undefined) continue

    const shieldReason = evaluateShieldReason(desc, descriptors, govState, config, supersededByLaterFileOp)
    const isProtected = shieldReason !== undefined
    const targetKey = desc.filePath ?? desc.command

    candidates.push({
      seq: desc.seq,
      surfaceIndex: desc.surfaceIndex,
      tier,
      stepAge: desc.stepAge,
      tokens: desc.tokens,
      heuristicTokens: desc.heuristicTokens,
      eventType: desc.eventType,
      ...(desc.toolName === undefined ? {} : { toolName: desc.toolName }),
      ...(targetKey === undefined ? {} : { targetKey }),
      ...(desc.refId === undefined ? {} : { refId: desc.refId }),
      reason: shieldReason ?? classificationReason,
      protected: isProtected,
    })
  }

  return candidates
}

/**
 * Synthesize fallback compressible candidates solely for explicit `'manual'` (`/compact`)
 * or `'context-overflow'` triggers when no standard Tier-1/Tier-2 candidate qualified
 * (for example, a short session `< 7` steps old with oversized prompts/outputs).
 * Never invoked when `onlySuperseded === true` or `trigger === 'pressure'`.
 */
export function protectedAciSurfaceSeqs(
  session: Session, measurement: TokenMeasurement, govState: SessionGovernanceState,
  config: ResolvedAciConfig, candidates: readonly CompactionCandidate[],
): ReadonlySet<SessionSeq> {
  const classified = new Map(candidates.map(c => [c.seq, c]))
  const protectedSeqs = new Set(candidates.filter(c => c.protected).map(c => c.seq))
  const descriptors = buildSurfaceDescriptors(session, measurement, govState)
  for (const desc of descriptors) {
    if (desc.isErrorResult || (evaluateShieldReason(desc, descriptors, govState, config, false) !== undefined
      && !classified.has(desc.seq))) protectedSeqs.add(desc.seq)
  }
  return protectedSeqs
}

export function buildEmergencyCandidates(
  session: Session,
  measurement: TokenMeasurement,
  govState: SessionGovernanceState,
  config: ResolvedAciConfig,
  explicit = false,
): CompactionCandidate[] {
  const nodes = session.surface.nodes
  if (nodes.length < 2) return []

  // oxlint-disable-next-line typescript/no-deprecated
  const hasSystemHead = session.eventAt(nodes[0]!)?.type === 'system/message'
  const minIdx = hasSystemHead ? 1 : 0
  if (nodes.length - minIdx < 2) return []

  // Preserve at least the final balanced step/message at the tail when possible.
  let maxEndIdx = nodes.length - (explicit ? 1 : 2)
  while (maxEndIdx >= minIdx && !toolPairingBalancedAfter(session, nodes[maxEndIdx]!)) {
    maxEndIdx -= 1
  }
  if (maxEndIdx < minIdx) return []

  const descriptors = buildSurfaceDescriptors(session, measurement, govState)
  const fallback: CompactionCandidate[] = []

  for (const desc of descriptors) {
    if (desc.surfaceIndex < minIdx || desc.surfaceIndex > maxEndIdx) continue
    if (desc.eventType !== 'tool/result' || desc.isErrorResult || desc.isMutatingTool
      || desc.alreadyCompactedRef || isAciSurfaceBarrier(session, desc.event)) continue
    if (evaluateShieldReason(desc, descriptors, govState, config, false) !== undefined) continue
    if (desc.tokens < MIN_CANDIDATE_TOKENS) continue

    fallback.push({
      seq: desc.seq,
      surfaceIndex: desc.surfaceIndex,
      tier: 'superseded',
      stepAge: desc.stepAge,
      tokens: desc.tokens,
      heuristicTokens: desc.heuristicTokens,
      eventType: desc.eventType,
      ...(desc.toolName === undefined ? {} : { toolName: desc.toolName }),
      ...(desc.filePath !== undefined
        ? { targetKey: desc.filePath }
        : desc.command !== undefined
          ? { targetKey: desc.command }
          : {}),
      ...(desc.refId === undefined ? {} : { refId: desc.refId }),
      reason: 'emergency overflow/manual history candidate',
      protected: false,
    })
  }

  return fallback
}

/**
 * Solve the cache-aware DP optimal suffix cut `k*` maximizing amortized token
 * savings minus warm prefix KV-cache invalidation penalty:
 *
 * `score(k) = S(k) * (1 + Math.max(1, estHorizon - 1) * (1 - 0.9 * rho)) - (0.9 * rho) * I(k)`
 *
 * Keeps `[0 .. k*-1]` 100% untouched on the surface to preserve DeepSeek's 64-token
 * disk prefix KV cache.
 */
export function planOptimalSuffixCut(params: {
  session: Session
  measurement: TokenMeasurement
  candidates: readonly CompactionCandidate[]
  govState: SessionGovernanceState
  config: ResolvedAciConfig
  contextWindow: number
  trigger: 'pressure' | 'context-overflow' | 'manual'
  onlySuperseded?: boolean
}): DpCutEvaluation {
  const {
    session,
    measurement,
    candidates,
    govState,
    config,
    contextWindow,
    trigger,
    onlySuperseded = false,
  } = params

  const rho = Math.max(0, Math.min(1, govState.observedCacheHitRate))
  const estHorizon = estimateHorizonFromGovernance(govState)
  const effectiveWindow = contextWindow > 0 ? contextWindow : config.defaultContextWindow
  const pressureTokens = measurement.totalTokens > 0 ? measurement.totalTokens : measurement.surfaceTokens
  const occupancyRatio = effectiveWindow > 0 ? pressureTokens / effectiveWindow : 0

  const noOp = (rationale: string, netBenefit = 0): DpCutEvaluation => ({
    shouldAct: false,
    action: 'none',
    shadowedSeqs: [],
    pruneCandidates: [],
    archiveCandidates: [],
    tokensFreed: 0,
    heuristicTokensFreed: 0,
    cacheBustTokens: 0,
    netTokenBenefit: netBenefit,
    estimatedHorizon: estHorizon,
    observedCacheHitRate: rho,
    occupancyRatio,
    requiresSemanticVerdict: false,
    rationale,
  })

  // 1. Cooldown check on automatic 'pressure' trigger (bypassed on 'context-overflow' and 'manual').
  if (trigger === 'pressure') {
    const stepsSinceLast = govState.stepCount - govState.lastCompactionStep
    if (stepsSinceLast < config.cooldownSteps) {
      return noOp(
        `cooldown active (${stepsSinceLast} steps since last compaction < ${config.cooldownSteps})`,
      )
    }
  }

  const surfaceNodes = session.surface.nodes
  if (surfaceNodes.length === 0 || measurement.nodes.length === 0) {
    return noOp('surface is empty')
  }

  // Align per-index token prices with session.surface.nodes.
  const priceBySeq = new Map<SessionSeq, TokenSurfaceNode>()
  for (const n of measurement.nodes) priceBySeq.set(n.seq, n)

  const routeTokensAt: number[] = []
  const heuristicTokensAt: number[] = []
  for (let i = 0; i < surfaceNodes.length; i += 1) {
    const seq = surfaceNodes[i]!
    const aligned = measurement.nodes[i]?.seq === seq ? measurement.nodes[i]! : priceBySeq.get(seq)
    routeTokensAt.push(aligned?.tokens ?? 0)
    heuristicTokensAt.push(aligned?.heuristicTokens ?? 0)
  }

  // Suffix cumulative token arrays for O(1) range queries.
  const suffixRouteSum = new Array<number>(surfaceNodes.length + 1).fill(0)
  const suffixHeuristicSum = new Array<number>(surfaceNodes.length + 1).fill(0)
  for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
    suffixRouteSum[i] = (suffixRouteSum[i + 1] ?? 0) + (routeTokensAt[i] ?? 0)
    suffixHeuristicSum[i] = (suffixHeuristicSum[i + 1] ?? 0) + (heuristicTokensAt[i] ?? 0)
  }

  // Surface node 0 is strictly off-limits when it is a system/message.
  // oxlint-disable-next-line typescript/no-deprecated
  const minStartIdx = session.eventAt(surfaceNodes[0]!)?.type === 'system/message' ? 1 : 0
  if (minStartIdx >= surfaceNodes.length) {
    return noOp('surface contains only protected system/message head')
  }

  // Precompute valid tool-pairing balanced boundaries across [minStartIdx .. N-1].
  const balancedBefore = new Array<boolean>(surfaceNodes.length).fill(false)
  const balancedAfter = new Array<boolean>(surfaceNodes.length).fill(false)
  for (let i = minStartIdx; i < surfaceNodes.length; i += 1) {
    balancedBefore[i] = toolPairingBalancedBefore(session, surfaceNodes[i]!)
    balancedAfter[i] = toolPairingBalancedAfter(session, surfaceNodes[i]!)
  }

  // Each protected node is an actual boundary, not merely ineligible for a ref.
  // Otherwise the planner can still swallow it as flattened checkpoint prose.
  const protectedSeqs = protectedAciSurfaceSeqs(session, measurement, govState, config, candidates)
  const barrierPrefix = [0]
  for (const seq of surfaceNodes) {
    const event = session.eventAt(seq)
    barrierPrefix.push(barrierPrefix.at(-1)! + Number(
      protectedSeqs.has(seq) || event === undefined || isAciSurfaceBarrier(session, event),
    ))
  }

  const minNetSavings = Math.floor(Math.max(pressureTokens, effectiveWindow * 0.12) * 0.14)
  const savingsMultiplier = 1 + Math.max(1, estHorizon - 1) * (1 - 0.9 * rho)
  const cacheBustWeight = 0.9 * rho

  const evaluateCandidatePool = (
    pool: readonly CompactionCandidate[],
    isEmergencyFallback: boolean,
  ): DpCutEvaluation | null => {
    // Filter eligible candidates in current surface positions.
    const indexBySeq = new Map<SessionSeq, number>()
    surfaceNodes.forEach((seq, idx) => indexBySeq.set(seq, idx))

    const activeByIndex = new Map<number, CompactionCandidate>()
    for (const cand of pool) {
      if (cand.protected || cand.eventType !== 'tool/result') continue
      if (onlySuperseded && cand.tier !== 'superseded') continue
      const currentIdx = indexBySeq.get(cand.seq)
      if (currentIdx === undefined || currentIdx < minStartIdx) continue
      if (cand.tokens < MIN_CANDIDATE_TOKENS) continue
      activeByIndex.set(currentIdx, {
        ...cand,
        surfaceIndex: currentIdx,
      })
    }

    if (activeByIndex.size === 0) return null

    // Determine candidate endIdx values: pick the tightest balanced cut covering the rightmost
    // eligible candidate (preserving the active recent working tail), and also consider any
    // earlier tight balanced cut right after an eligible candidate cluster in case a trailing
    // small candidate sits behind a massive uncompressible tail.
    const sortedCandIndices = [...activeByIndex.keys()].sort((a, b) => a - b)
    const candidateEndIndices = new Set<number>()
    for (const cIdx of sortedCandIndices) {
      let e = cIdx
      while (e < surfaceNodes.length && !balancedAfter[e]) {
        e += 1
      }
      if (e < surfaceNodes.length) {
        candidateEndIndices.add(e)
      }
    }

    if (candidateEndIndices.size === 0) return null
    const sortedEndIndices = [...candidateEndIndices].sort((a, b) => b - a)

    let bestStartIdx = -1
    let bestEndIdx = -1
    let bestS = 0
    let bestI = 0
    let bestScore = Number.NEGATIVE_INFINITY
    let bestActiveInSpan: CompactionCandidate[] = []

    // Evaluate balanced endIdx (starting with the canonical rightmost candidate-covering endIdx,
    // traversing k from right to left: endIdx down to minStartIdx).
    for (const endIdx of sortedEndIndices) {
      for (let k = endIdx; k >= minStartIdx; k -= 1) {
        if (barrierPrefix[endIdx + 1]! > barrierPrefix[k]!) break
        if (!balancedBefore[k]) continue

        const activeInSpan: CompactionCandidate[] = []
        let rawCandidateRouteTokens = 0
        for (const cIdx of sortedCandIndices) {
          if (cIdx < k) continue
          if (cIdx > endIdx) break
          const cand = activeByIndex.get(cIdx)!
          activeInSpan.push(cand)
          rawCandidateRouteTokens += cand.tokens
        }

        if (activeInSpan.length === 0) continue

        const spanNodeCount = endIdx - k + 1
        const preservedNodesCount = Math.max(0, spanNodeCount - activeInSpan.length)
        const estimatedCheckpointAddition = CHECKPOINT_FRAME_OVERHEAD_TOKENS
          + activeInSpan.length * PER_CANDIDATE_REF_TOKENS
          + preservedNodesCount * PER_PRESERVED_NODE_OVERHEAD_TOKENS

        const spanRouteTokens = (suffixRouteSum[k] ?? 0) - (suffixRouteSum[endIdx + 1] ?? 0)
        // Net savable route tokens S(k) in [k .. endIdx], bounded strictly below spanRouteTokens.
        const maxPossibleShrink = Math.max(0, spanRouteTokens - CHECKPOINT_FRAME_OVERHEAD_TOKENS - 1)
        const netSavable = Math.min(
          maxPossibleShrink,
          Math.max(0, rawCandidateRouteTokens - estimatedCheckpointAddition),
        )
        if (netSavable <= 0) continue

        const suffixTotalFromK = suffixRouteSum[k] ?? 0
        const retainedSuffixBust = Math.max(0, suffixTotalFromK - netSavable)
        const score = netSavable * savingsMultiplier - cacheBustWeight * retainedSuffixBust

        // Strict `>` while traversing right-to-left ensures ties keep k* as far right as possible,
        // never gratuitously swallowing earlier non-candidate or protected prefix messages!
        if (score > bestScore + 1e-9) {
          bestScore = score
          bestStartIdx = k
          bestEndIdx = endIdx
          bestS = netSavable
          bestI = retainedSuffixBust
          bestActiveInSpan = activeInSpan
        }
      }
    }

    if (bestStartIdx === -1 || bestEndIdx === -1 || bestS <= 0) {
      return null
    }

    if (trigger === 'pressure') {
      if (bestS < minNetSavings || bestScore <= 0) {
        return noOp(
          `best cut [${bestStartIdx}..${bestEndIdx}] below pressure gate (S=${bestS} < minNetSavings=${minNetSavings} or score=${bestScore.toFixed(1)} <= 0)`,
          bestScore,
        )
      }
    }

    const shadowedSeqs = surfaceNodes.slice(bestStartIdx, bestEndIdx + 1)
    const heuristicTokensFreed = (suffixHeuristicSum[bestStartIdx] ?? 0) - (suffixHeuristicSum[bestEndIdx + 1] ?? 0)
    const pruneCandidates = bestActiveInSpan.filter(
      c => c.tier === 'superseded' && c.eventType === 'tool/result',
    )
    const requiresSemanticVerdict = !onlySuperseded
      && !isEmergencyFallback
      && bestActiveInSpan.some(c => c.tier === 'aged')

    return {
      shouldAct: true,
      action: 'compact-span',
      startSeq: surfaceNodes[bestStartIdx]!,
      endSeq: surfaceNodes[bestEndIdx]!,
      startIdx: bestStartIdx,
      endIdx: bestEndIdx,
      shadowedSeqs,
      pruneCandidates,
      archiveCandidates: bestActiveInSpan,
      tokensFreed: bestS,
      heuristicTokensFreed,
      cacheBustTokens: bestI,
      netTokenBenefit: bestScore,
      estimatedHorizon: estHorizon,
      observedCacheHitRate: rho,
      occupancyRatio,
      requiresSemanticVerdict,
      rationale: `k*=${bestStartIdx}..${bestEndIdx} (seqs ${surfaceNodes[bestStartIdx]}..${surfaceNodes[bestEndIdx]}), S=${bestS}, I=${bestI}, rho=${rho.toFixed(2)}, H=${estHorizon}, score=${bestScore.toFixed(1)}, trigger=${trigger}${onlySuperseded ? ', onlySuperseded=true' : ''}`,
    }
  }

  const primaryDecision = evaluateCandidatePool(candidates, false)
  if (primaryDecision !== null && (primaryDecision.shouldAct || trigger === 'pressure')) {
    return primaryDecision
  }

  // Emergency / explicit manual fallback when trigger is 'context-overflow' or 'manual'
  // and `onlySuperseded` is NOT active.
  if (!onlySuperseded && (trigger === 'context-overflow' || trigger === 'manual')) {
    const emergencyCandidates = buildEmergencyCandidates(session, measurement, govState, config)
    const fallbackDecision = evaluateCandidatePool(emergencyCandidates, true)
    if (fallbackDecision !== null) {
      return fallbackDecision
    }
  }

  return primaryDecision ?? noOp(
    onlySuperseded
      ? 'no eligible superseded candidates produced positive shrink'
      : 'no balanced suffix cut yielded net token savings',
  )
}
