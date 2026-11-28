/**
 * Model-facing recall & telemetry tools (`aci_expand`, `aci_status`) and
 * KV-cache-safe static system prompt guidance (`dsh-plugin-aci:guidance`).
 *
 * - Compatible with Native tool execution (`standard` / `standard-aci`), CLI/ACP,
 *   and Programmatic Tool Calling (`run_code` in `ptc` / `code-aci`).
 * - `presentCall` and `presentResult` are 100% pure synchronous functions with zero I/O.
 * - `ACI_SYSTEM_PROMPT_TEXT` is strictly <= 120 tokens and 100% byte-constant across turns.
 *
 * @module dsh-plugin-aci/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-token-meter'
import * as dshTools from '@deepseek-ai/dsh-tools'
import type {
  ReadFileLine,
  ToolCallView,
  ToolDefinition,
  ToolResult,
  ToolResultView,
} from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

const { defineTool } = dshTools

/**
 * `ToolContextUnavailableError` first ships in `@deepseek-ai/dsh-tools` 0.2.2.
 * A 0.2.1 profile resolves an older copy of that package, where a static named
 * import makes the whole module fail to link
 * (`does not provide an export named 'ToolContextUnavailableError'`) and the
 * plugin never activates. Resolve it at runtime instead, falling back to a
 * local class with the same shape, so one build spans the supported range.
 */
const ToolContextUnavailableError: new (message: string) => Error =
  (dshTools as { ToolContextUnavailableError?: new (message: string) => Error })
    .ToolContextUnavailableError ??
  class ToolContextUnavailableError extends Error {}

import type { AciHostRuntime, ArtifactKind, ExpandResult } from './types.js'

const DEFAULT_SEQ_WINDOW_LINES = 120
const MAX_SEQ_WINDOW_LINES = 400
const MAX_SEQ_WINDOW_CHARS = 64_000
const SEQ_QUERY_CONTEXT_LINES = 2

const ARTIFACT_URI_EMBED_RE = /artifact:\/\/([0-9a-fA-F]{6,64})/i
const ACI_SHORT_HANDLE_RE = /^aci_[0-9a-fA-F]{6,64}$/i
const SEQ_EXPLICIT_RE = /^(?:seq:|#)(\d+)$/i
const SEQ_BRACKET_RE = /^\[?\s*seq\s+(\d+)(?:\s*\|[^\]]*)?\]?$/i
const DIGITS_ONLY_RE = /^\d+$/
const BARE_HEX_RE = /^[0-9a-fA-F]{6,64}$/

const VALID_ARTIFACT_KINDS = new Set<ArtifactKind>([
  'tool-result',
  'file-read',
  'command-output',
  'compaction-span',
  'message',
])

/**
 * Byte-constant static guidance injected at `order: 2350` (`interpolate: false`).
 * Kept strictly <= 120 tokens with zero dynamic session state to preserve KV-cache hits.
 */
export const ACI_SYSTEM_PROMPT_TEXT = [
  '## Adaptive Context Intelligence (ACI)',
  'Folded outputs and spans cite `[ACI-REF artifact://<sha256>]` or `[seq <N>]`.',
  '- Call `aci_expand({ ref, startLine, endLine, query })` for verbatim lines; never guess.',
  '- Call `aci_status({ pinRefs })` for KV-cache telemetry or ref pinning.',
].join('\n')

/** Parsed reference target resolved from user/model `ref` input. */
export type ParsedAciRef =
  | { readonly kind: 'artifact'; readonly refId: string }
  | { readonly kind: 'seq'; readonly seq: number; readonly refId: string }

/**
 * Parse a model-supplied ACI reference into either a content-addressed store ref
 * (`artifact://<sha256>`) or a session log sequence ref (`seq:<n>`).
 */
export function parseAciRef(rawRef: string): ParsedAciRef {
  const trimmed = rawRef.trim()
  if (!trimmed) {
    return { kind: 'artifact', refId: '' }
  }

  const embeddedArtifact = ARTIFACT_URI_EMBED_RE.exec(trimmed)
  if (embeddedArtifact) {
    return {
      kind: 'artifact',
      refId: `artifact://${embeddedArtifact[1].toLowerCase()}`,
    }
  }

  const explicitSeq = SEQ_EXPLICIT_RE.exec(trimmed) ?? SEQ_BRACKET_RE.exec(trimmed)
  if (explicitSeq) {
    const parsed = Number(explicitSeq[1])
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return { kind: 'seq', seq: parsed, refId: `seq:${parsed}` }
    }
  }

  if (ACI_SHORT_HANDLE_RE.test(trimmed)) {
    return { kind: 'artifact', refId: trimmed.toLowerCase() }
  }

  if (DIGITS_ONLY_RE.test(trimmed)) {
    if (trimmed.length === 64) {
      return { kind: 'artifact', refId: `artifact://${trimmed}` }
    }
    const parsed = Number(trimmed)
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return { kind: 'seq', seq: parsed, refId: `seq:${parsed}` }
    }
  }

  if (BARE_HEX_RE.test(trimmed)) {
    return { kind: 'artifact', refId: `artifact://${trimmed.toLowerCase()}` }
  }

  return { kind: 'artifact', refId: trimmed }
}

function extractBlocksText(blocks: readonly unknown[] | undefined): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return ''
  const parts: string[] = []
  for (const rawBlock of blocks) {
    if (!rawBlock || typeof rawBlock !== 'object') continue
    const block = rawBlock as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      parts.push(block.thinking)
    } else if (block.type === 'tool-call' && typeof block.name === 'string') {
      const argsText = typeof block.arguments === 'string'
        ? block.arguments
        : JSON.stringify(block.arguments ?? {})
      parts.push(`[tool-call ${block.name}] ${argsText}`)
    } else if (typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function extractSessionEventContent(session: Session, event: SessionEvent): {
  text: string
  toolName?: string
} {
  const derived = session.deriveEventMessage(event)
  if (derived && 'content' in derived && Array.isArray(derived.content)) {
    const derivedText = extractBlocksText(derived.content)
    if (derivedText.length > 0) {
      return { text: derivedText }
    }
  }

  const data = event.data as Record<string, unknown> | undefined
  if (!data || typeof data !== 'object') {
    return { text: '' }
  }

  if ('content' in data && Array.isArray(data.content)) {
    return { text: extractBlocksText(data.content) }
  }

  if ('message' in data && data.message && typeof data.message === 'object') {
    const msg = data.message as Record<string, unknown>
    const msgText = Array.isArray(msg.content) ? extractBlocksText(msg.content) : ''
    if (msgText.length > 0) {
      return { text: msgText }
    }
  }

  if (event.type === 'tool/call') {
    const name = typeof data.name === 'string' ? data.name : 'unknown'
    const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {})
    return {
      text: `[tool/call ${name}]\n${args}`,
      toolName: name,
    }
  }

  return { text: JSON.stringify(data, null, 2) }
}

function sliceLinesAndQuery(
  fullText: string,
  options: {
    refId: string
    startLine?: number
    endLine?: number
    query?: string
    sourceSeqs?: readonly number[]
    toolName?: string
  },
): CanonicalExpandValue {
  const normalized = fullText.replace(/\r\n/g, '\n')
  const lines = normalized.length === 0 ? [] : normalized.split('\n')
  const totalLines = lines.length
  const totalChars = normalized.length

  const query = options.query?.trim()
  if (query && query.length > 0) {
    const needle = query.toLowerCase()
    const rangeStart = Math.max(1, Math.floor(options.startLine ?? 1))
    const rangeEnd = options.endLine !== undefined
      ? Math.min(totalLines, Math.max(rangeStart, Math.floor(options.endLine)))
      : totalLines

    const matchedLines: Array<{ lineNumber: number; text: string }> = []
    const includeLineSet = new Set<number>()

    for (let lineNo = rangeStart; lineNo <= rangeEnd; lineNo++) {
      const lineText = lines[lineNo - 1] ?? ''
      if (lineText.toLowerCase().includes(needle)) {
        matchedLines.push({ lineNumber: lineNo, text: lineText })
        const ctxStart = Math.max(rangeStart, lineNo - SEQ_QUERY_CONTEXT_LINES)
        const ctxEnd = Math.min(rangeEnd, lineNo + SEQ_QUERY_CONTEXT_LINES)
        for (let c = ctxStart; c <= ctxEnd; c++) {
          includeLineSet.add(c)
        }
      }
    }

    const orderedLineNos = Array.from(includeLineSet).sort((a, b) => a - b)
    const renderedParts: string[] = []
    let charBudget = 0
    let truncated = false
    let prevLine = 0

    for (const lineNo of orderedLineNos) {
      if (prevLine > 0 && lineNo > prevLine + 1) {
        renderedParts.push('...')
      }
      const formatted = `${lineNo}: ${lines[lineNo - 1] ?? ''}`
      if (charBudget + formatted.length > MAX_SEQ_WINDOW_CHARS && renderedParts.length > 0) {
        truncated = true
        break
      }
      renderedParts.push(formatted)
      charBudget += formatted.length + 1
      prevLine = lineNo
    }

    const effectiveStart = orderedLineNos[0] ?? (totalLines > 0 ? rangeStart : 0)
    const effectiveEnd = orderedLineNos[orderedLineNos.length - 1] ?? effectiveStart

    return {
      found: true,
      refId: options.refId,
      sourceKind: 'session-seq',
      integrityValid: true,
      totalLines,
      totalChars,
      startLine: effectiveStart,
      endLine: effectiveEnd,
      truncated,
      content: renderedParts.join('\n'),
      matchedLines,
      ...(options.sourceSeqs ? { sourceSeqs: [...options.sourceSeqs] } : {}),
      ...(options.toolName ? { toolName: options.toolName } : {}),
    }
  }

  if (totalLines === 0) {
    return {
      found: true,
      refId: options.refId,
      sourceKind: 'session-seq',
      integrityValid: true,
      totalLines: 0,
      totalChars: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
      content: '',
      ...(options.sourceSeqs ? { sourceSeqs: [...options.sourceSeqs] } : {}),
      ...(options.toolName ? { toolName: options.toolName } : {}),
    }
  }

  const reqStart = Math.max(1, Math.min(totalLines, Math.floor(options.startLine ?? 1)))
  const defaultEnd = reqStart + DEFAULT_SEQ_WINDOW_LINES - 1
  const rawEnd = options.endLine !== undefined
    ? Math.max(reqStart, Math.floor(options.endLine))
    : defaultEnd
  const cappedEnd = Math.min(totalLines, reqStart + MAX_SEQ_WINDOW_LINES - 1, rawEnd)

  const selectedLines: string[] = []
  let charCount = 0
  let actualEnd = reqStart - 1
  for (let lineNo = reqStart; lineNo <= cappedEnd; lineNo++) {
    const line = lines[lineNo - 1] ?? ''
    if (charCount + line.length > MAX_SEQ_WINDOW_CHARS && selectedLines.length > 0) {
      break
    }
    selectedLines.push(line)
    charCount += line.length + 1
    actualEnd = lineNo
  }

  const truncated = actualEnd < totalLines || reqStart > 1
  return {
    found: true,
    refId: options.refId,
    sourceKind: 'session-seq',
    integrityValid: true,
    totalLines,
    totalChars,
    startLine: reqStart,
    endLine: Math.max(reqStart, actualEnd),
    truncated,
    content: selectedLines.join('\n'),
    ...(options.sourceSeqs ? { sourceSeqs: [...options.sourceSeqs] } : {}),
    ...(options.toolName ? { toolName: options.toolName } : {}),
  }
}

const ACI_EXPAND_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    found: { type: 'boolean', required: true },
    refId: { type: 'string', required: true },
    sourceKind: {
      type: 'string',
      enum: ['artifact', 'session-seq'] as const,
      required: true,
    },
    sha256: { type: 'string' },
    kind: {
      type: 'string',
      enum: ['tool-result', 'file-read', 'command-output', 'compaction-span', 'message'] as const,
    },
    integrityValid: { type: 'boolean', required: true },
    totalLines: { type: 'integer', required: true },
    totalChars: { type: 'integer', required: true },
    startLine: { type: 'integer', required: true },
    endLine: { type: 'integer', required: true },
    truncated: { type: 'boolean', required: true },
    content: { type: 'string', required: true },
    matchedLines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          lineNumber: { type: 'integer', required: true },
          text: { type: 'string', required: true },
        },
      },
    },
    sourceSeqs: {
      type: 'array',
      items: { type: 'integer' },
    },
    filePath: { type: 'string' },
    toolName: { type: 'string' },
    error: { type: 'string' },
  },
} as const

type CanonicalExpandValue = {
  found: boolean
  refId: string
  sourceKind: 'artifact' | 'session-seq'
  sha256?: string
  kind?: ArtifactKind
  integrityValid: boolean
  totalLines: number
  totalChars: number
  startLine: number
  endLine: number
  truncated: boolean
  content: string
  matchedLines?: Array<{ lineNumber: number; text: string }>
  sourceSeqs?: number[]
  filePath?: string
  toolName?: string
  error?: string
}

function normalizeStoreExpandResult(
  result: ExpandResult,
  fallbackRefId: string,
): CanonicalExpandValue {
  const integrityValid = Boolean(result.integrityValid)
  const tamperError = !integrityValid && result.found
    ? (result.error ?? 'SHA-256 integrity verification failed: stored artifact content was modified or corrupted.')
    : result.error

  const normalized: CanonicalExpandValue = {
    found: Boolean(result.found),
    refId: result.refId || fallbackRefId,
    sourceKind: 'artifact',
    integrityValid,
    totalLines: Math.max(0, Math.trunc(result.totalLines ?? 0)),
    totalChars: Math.max(0, Math.trunc(result.totalChars ?? 0)),
    startLine: Math.max(0, Math.trunc(result.startLine ?? 0)),
    endLine: Math.max(0, Math.trunc(result.endLine ?? 0)),
    truncated: Boolean(result.truncated),
    content: integrityValid ? (result.content ?? '') : '',
  }

  if (typeof result.sha256 === 'string' && result.sha256.length > 0) {
    normalized.sha256 = result.sha256
  }
  if (result.kind && VALID_ARTIFACT_KINDS.has(result.kind)) {
    normalized.kind = result.kind
  }
  if (Array.isArray(result.matchedLines)) {
    normalized.matchedLines = result.matchedLines.map(m => ({
      lineNumber: Math.trunc(m.lineNumber),
      text: String(m.text),
    }))
  }
  if (Array.isArray(result.sourceSeqs) && result.sourceSeqs.length > 0) {
    normalized.sourceSeqs = result.sourceSeqs.map(seq => Math.trunc(Number(seq)))
  }
  if (typeof result.filePath === 'string' && result.filePath.length > 0) {
    normalized.filePath = result.filePath
  }
  if (typeof result.toolName === 'string' && result.toolName.length > 0) {
    normalized.toolName = result.toolName
  }
  if (typeof tamperError === 'string' && tamperError.length > 0) {
    normalized.error = tamperError
  }

  return normalized
}

function buildNumberedReadLines(content: string, startLine: number): ReadFileLine[] {
  if (content.length === 0) return []
  const baseLine = Math.max(1, Math.trunc(startLine || 1))
  return content.replace(/\r\n/g, '\n').split('\n').map((text, idx) => ({
    number: baseLine + idx,
    text,
  }))
}

/**
 * Create the `aci_expand` tool definition for bounded recall of content-addressed
 * store artifacts (`artifact://<sha256>`) and shadowed Session events (`seq:<n>`).
 */
export function createAciExpandTool(
  ctx: Context,
  getRuntime: () => AciHostRuntime,
): ToolDefinition {
  return defineTool({
    name: 'aci_expand',
    description:
      'Expand lossless verbatim lines or keyword matches from an ACI reversible store artifact (artifact://<sha256> or [ACI-REF ...]) or a shadowed session event (seq:<n> or #<n>).',
    parameters: {
      ref: {
        type: 'string',
        required: true,
        description:
          'Target reference to expand: artifact://<sha256>, <sha256>, [ACI-REF artifact://...], seq:<n>, #<n>, or integer sequence string.',
      },
      startLine: {
        type: 'integer',
        description: 'Optional 1-based inclusive start line (defaults to 1).',
      },
      endLine: {
        type: 'integer',
        description: 'Optional 1-based inclusive end line (defaults to startLine + 119).',
      },
      query: {
        type: 'string',
        description: 'Optional case-insensitive substring filter returning matching lines with surrounding context.',
      },
    },
    output: {
      schema: ACI_EXPAND_OUTPUT_SCHEMA,
      render(args, value): ContentBlock[] {
        if (!value.integrityValid && value.found) {
          return [{
            type: 'text',
            text: `[ACI-INTEGRITY-ERROR ${value.refId}] ${value.error ?? 'SHA-256 verification failed: artifact content tampered or corrupted.'} Re-run the original read or command instead of relying on this artifact.`,
          }]
        }
        if (!value.found) {
          return [{
            type: 'text',
            text: `[ACI-NOT-FOUND ${value.refId}] ${value.error ?? 'Reference was not found in the ACI store or session log.'}`,
          }]
        }
        if (args.query && args.query.trim().length > 0) {
          const matchCount = value.matchedLines?.length ?? 0
          if (matchCount === 0) {
            return [{
              type: 'text',
              text: `[ACI-EXPAND ${value.refId} | query="${args.query.trim()}" | 0 matches across ${value.totalLines} lines]`,
            }]
          }
          const header = `[ACI-EXPAND ${value.refId} | query="${args.query.trim()}" | ${matchCount} match(es) across ${value.totalLines} lines${value.truncated ? ' (truncated)' : ''}]`
          return [{
            type: 'text',
            text: `${header}\n${value.content}`,
          }]
        }
        const header = `[ACI-EXPAND ${value.refId} | lines ${value.startLine}-${value.endLine} of ${value.totalLines}${value.truncated ? ' (windowed)' : ''}]`
        return [{
          type: 'text',
          text: value.content.length > 0 ? `${header}\n${value.content}` : `${header}\n(empty)`,
        }]
      },
      presentationMeta(args, value): JsonValue {
        const hasQuery = Boolean(args.query && args.query.trim().length > 0)
        if (value.found && value.integrityValid && !hasQuery) {
          const offset = Math.max(1, value.startLine || 1)
          const lines = buildNumberedReadLines(value.content, offset)
          return {
            viewKind: 'read',
            refId: value.refId,
            path: value.filePath ?? value.refId,
            offset,
            totalLines: value.totalLines,
            truncated: value.truncated,
            lines: lines.map(line => ({ number: line.number, text: line.text })),
          }
        }
        return {
          viewKind: 'generic',
          refId: value.refId,
          found: value.found,
          integrityValid: value.integrityValid,
          matchCount: value.matchedLines?.length ?? 0,
          error: value.error ?? null,
        }
      },
    },
    timeoutMs: 15_000,
    isConcurrencySafe: () => true,
    async execute(args, exec): Promise<CanonicalExpandValue> {
      const runtime = getRuntime()
      const session = exec.agent?.session
      const govState = session ? runtime.state.getOrCreate(session.id) : undefined
      if (govState) {
        govState.ledger.expandCalls += 1
      }

      const parsed = parseAciRef(args.ref)
      if (parsed.kind === 'seq') {
        if (!session) {
          throw new ToolContextUnavailableError(
            'aci_expand requires an active agent session to read session sequence references',
          )
        }
        const targetSeq = SessionSeq(parsed.seq)
        let targetEvent: SessionEvent | undefined

        const sessionQuery = ctx.get('sessionQuery')
        if (sessionQuery) {
          try {
            const window = await sessionQuery.readEvent(
              { sessionId: session.id, seq: targetSeq, before: 0, after: 0 },
              exec.signal,
            )
            targetEvent = window.target
          } catch {
            targetEvent = undefined
          }
        }
        if (!targetEvent) {
          targetEvent = session.eventAt(targetSeq)
        }

        if (!targetEvent) {
          return {
            found: false,
            refId: parsed.refId,
            sourceKind: 'session-seq',
            integrityValid: false,
            totalLines: 0,
            totalChars: 0,
            startLine: 0,
            endLine: 0,
            truncated: false,
            content: '',
            error: `Session event ${parsed.refId} does not exist in session ${session.id}.`,
          }
        }

        const extracted = extractSessionEventContent(session, targetEvent)
        if (govState) {
          govState.ledger.expandHits += 1
        }

        return sliceLinesAndQuery(extracted.text, {
          refId: parsed.refId,
          startLine: args.startLine,
          endLine: args.endLine,
          query: args.query,
          sourceSeqs: [parsed.seq],
          toolName: extracted.toolName,
        })
      }

      if (!parsed.refId) {
        return {
          found: false,
          refId: '',
          sourceKind: 'artifact',
          integrityValid: false,
          totalLines: 0,
          totalChars: 0,
          startLine: 0,
          endLine: 0,
          truncated: false,
          content: '',
          error: 'Empty ref supplied to aci_expand.',
        }
      }

      const storeResult = await runtime.store.expand(parsed.refId, {
        sessionId: session?.id,
        startLine: args.startLine,
        endLine: args.endLine,
        query: args.query,
        contextLines: SEQ_QUERY_CONTEXT_LINES,
      })

      const normalized = normalizeStoreExpandResult(storeResult, parsed.refId)
      if (normalized.found && normalized.integrityValid && govState) {
        govState.ledger.expandHits += 1
      }
      return normalized
    },
    presentCall(args): ToolCallView {
      const refLabel = args.ref.trim() || '(empty ref)'
      const hasQuery = Boolean(args.query && args.query.trim().length > 0)
      if (hasQuery) {
        return {
          card: 'generic',
          kind: 'search',
          title: `Search ${refLabel} for "${args.query!.trim()}"`,
        }
      }
      const rangeSuffix = args.startLine !== undefined || args.endLine !== undefined
        ? ` (${args.startLine ?? 1}..${args.endLine ?? ''})`
        : ''
      return {
        card: 'generic',
        kind: 'read',
        title: `Expand ${refLabel}${rangeSuffix}`,
      }
    },
    presentResult(args, result: ToolResult): ToolResultView | undefined {
      if (result.isError) return undefined

      const hasQuery = Boolean(args.query && args.query.trim().length > 0)
      const meta = result.meta && typeof result.meta === 'object' && !Array.isArray(result.meta)
        ? (result.meta as Record<string, JsonValue>)
        : undefined

      if (!hasQuery && meta?.viewKind === 'read' && Array.isArray(meta.lines)) {
        const lines: ReadFileLine[] = []
        for (const item of meta.lines) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, JsonValue>
            if (typeof rec.number === 'number' && typeof rec.text === 'string') {
              lines.push({ number: rec.number, text: rec.text })
            }
          }
        }
        const offset = typeof meta.offset === 'number' ? meta.offset : Math.max(1, args.startLine ?? 1)
        const totalLines = typeof meta.totalLines === 'number' ? meta.totalLines : lines.length
        const pathLabel = typeof meta.path === 'string' ? meta.path : args.ref.trim()
        const refLabel = typeof meta.refId === 'string' ? meta.refId : pathLabel
        const endLine = lines.length > 0 ? lines[lines.length - 1]!.number : offset

        return {
          card: 'read',
          title: `Expanded ${refLabel} (lines ${offset}-${endLine} of ${totalLines})`,
          path: pathLabel,
          offset,
          lines,
          totalLines,
          content: result.content,
        }
      }

      if (!hasQuery && meta === undefined) {
        const firstText = result.content.find(
          (b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text',
        )?.text ?? ''
        if (
          firstText.length > 0 &&
          !firstText.startsWith('[ACI-INTEGRITY-ERROR') &&
          !firstText.startsWith('[ACI-NOT-FOUND')
        ) {
          const offset = Math.max(1, args.startLine ?? 1)
          const bodyText = firstText.startsWith('[ACI-EXPAND ')
            ? firstText.slice(firstText.indexOf('\n') + 1)
            : firstText
          const lines = bodyText === '(empty)' ? [] : buildNumberedReadLines(bodyText, offset)
          const totalLines = Math.max(lines.length, offset + Math.max(0, lines.length - 1))
          const refLabel = args.ref.trim() || 'aci-artifact'
          return {
            card: 'read',
            title: `Expanded ${refLabel}`,
            path: refLabel,
            offset,
            lines,
            totalLines,
            content: result.content,
          }
        }
      }

      if (meta?.integrityValid === false && meta?.found === true) {
        return {
          card: 'generic',
          title: `Integrity warning for ${String(meta.refId ?? args.ref)}`,
          content: result.content,
        }
      }

      if (meta?.found === false) {
        return {
          card: 'generic',
          title: `Reference not found: ${String(meta.refId ?? args.ref)}`,
          content: result.content,
        }
      }

      return {
        card: 'generic',
        title: hasQuery
          ? `Expanded matches in ${args.ref.trim()}`
          : `Expanded ${args.ref.trim()}`,
        content: result.content,
      }
    },
  })
}

const ACI_STATUS_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    stepCount: { type: 'integer', required: true },
    currentTurn: { type: 'integer', required: true },
    observedCacheHitRate: { type: 'number', required: true },
    estimatedHorizon: { type: 'integer', required: true },
    contextWindow: { type: 'integer', required: true },
    pressureTokens: { type: 'integer', required: true },
    occupancyRatio: { type: 'number', required: true },
    dedupHits: { type: 'integer', required: true },
    dedupTokensSaved: { type: 'integer', required: true },
    compactionCount: { type: 'integer', required: true },
    compactedNodes: { type: 'integer', required: true },
    compactedTokensSaved: { type: 'integer', required: true },
    prunedNodes: { type: 'integer', required: true },
    prunedTokensSaved: { type: 'integer', required: true },
    expandCalls: { type: 'integer', required: true },
    expandHits: { type: 'integer', required: true },
    semanticVerdictCalls: { type: 'integer', required: true },
    totalNetTokensSaved: { type: 'integer', required: true },
    unverifiedMutatingFiles: {
      type: 'array',
      items: { type: 'string' },
      required: true,
    },
    pinnedRefs: {
      type: 'array',
      items: { type: 'string' },
      required: true,
    },
  },
} as const

/**
 * Create the `aci_status` tool definition for live KV-cache telemetry (`rho`),
 * token-savings ledger inspection, and explicit `pinRefs` protection.
 */
export function createAciStatusTool(
  ctx: Context,
  getRuntime: () => AciHostRuntime,
): ToolDefinition {
  return defineTool({
    name: 'aci_status',
    description:
      'Inspect live ACI KV-cache hit rate (rho), horizon estimate, compaction/dedup token savings ledger, and optionally pin artifact://<sha256> or seq:<n> references against compaction.',
    parameters: {
      pinRefs: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional artifact://<sha256> or seq:<n> refs to pin against DP compaction.',
      },
    },
    output: {
      schema: ACI_STATUS_OUTPUT_SCHEMA,
      render(_args, value): ContentBlock[] {
        const pct = (value.observedCacheHitRate * 100).toFixed(1)
        const occPct = (value.occupancyRatio * 100).toFixed(1)
        const lines = [
          `[ACI Status | session=${value.sessionId} | turn=${value.currentTurn} step=${value.stepCount}]`,
          `- KV Cache Hit Rate (rho): ${pct}% | Horizon (H): ${value.estimatedHorizon} steps`,
          `- Context Occupancy: ${value.pressureTokens} / ${value.contextWindow} tokens (${occPct}%)`,
          `- Admission & Dedup: ${value.dedupHits} hit(s), ${value.dedupTokensSaved} tokens saved`,
          `- DTOC Compaction: ${value.compactionCount} run(s), ${value.compactedNodes} compacted node(s) (${value.compactedTokensSaved} tokens), ${value.prunedNodes} pruned node(s) (${value.prunedTokensSaved} tokens), ${value.semanticVerdictCalls} verdict call(s)`,
          `- Net Tokens Saved: ${value.totalNetTokensSaved} | Recall: ${value.expandHits}/${value.expandCalls} hit(s)`,
          `- Pinned Refs (${value.pinnedRefs.length}): ${value.pinnedRefs.length > 0 ? value.pinnedRefs.join(', ') : '(none)'}`,
          `- Unverified Modified Files (${value.unverifiedMutatingFiles.length}): ${value.unverifiedMutatingFiles.length > 0 ? value.unverifiedMutatingFiles.join(', ') : '(none)'}`,
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
      presentationMeta(_args, value): JsonValue {
        return {
          observedCacheHitRate: value.observedCacheHitRate,
          occupancyRatio: value.occupancyRatio,
          totalNetTokensSaved: value.totalNetTokensSaved,
          pinnedCount: value.pinnedRefs.length,
        }
      },
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const session = exec.agent?.session
      if (!session) {
        throw new ToolContextUnavailableError('aci_status requires an active agent session')
      }

      const runtime = getRuntime()
      const govState = runtime.state.getOrCreate(session.id)

      if (Array.isArray(args.pinRefs) && args.pinRefs.length > 0) {
        runtime.state.pinRefs(session.id, args.pinRefs)
      }

      const tokenMeter = ctx.get('tokenMeter')
      let measuredTokens: number | undefined
      let meterWindow: number | undefined
      let meterPressure: number | undefined

      if (tokenMeter) {
        try {
          measuredTokens = tokenMeter.measure(session).totalTokens
        } catch {
          measuredTokens = undefined
        }
        try {
          const pressure = tokenMeter.contextPressure(session)
          meterPressure = pressure.pressureTokens
          meterWindow = pressure.contextWindow
        } catch {
          meterPressure = undefined
          meterWindow = undefined
        }
      }

      const contextWindow = Math.max(
        1,
        Math.trunc(
          govState.contextWindow ??
          session.requestContext()?.contextWindow ??
          meterWindow ??
          runtime.config.defaultContextWindow,
        ),
      )
      const pressureTokens = Math.max(
        0,
        Math.trunc(measuredTokens ?? meterPressure ?? govState.lastPressureTokens ?? 0),
      )
      const rawOccupancy = contextWindow > 0 ? pressureTokens / contextWindow : 0
      const occupancyRatio = Number.isFinite(rawOccupancy)
        ? Math.round(rawOccupancy * 10_000) / 10_000
        : 0

      const estimatedHorizon = Math.trunc(runtime.state.estimateHorizon(session.id))
      const ledger = govState.ledger
      const totalNetTokensSaved = Math.trunc(
        ledger.dedupTokensSaved + ledger.prunedTokensSaved + ledger.compactedTokensSaved,
      )

      return {
        sessionId: String(session.id),
        stepCount: Math.trunc(govState.stepCount),
        currentTurn: Math.trunc(govState.currentTurn),
        observedCacheHitRate: Number.isFinite(govState.observedCacheHitRate)
          ? Math.round(govState.observedCacheHitRate * 10_000) / 10_000
          : 0,
        estimatedHorizon,
        contextWindow,
        pressureTokens,
        occupancyRatio,
        dedupHits: Math.trunc(ledger.dedupHits),
        dedupTokensSaved: Math.trunc(ledger.dedupTokensSaved),
        compactionCount: Math.trunc(ledger.compactionCount),
        compactedNodes: Math.trunc(ledger.compactedNodes),
        compactedTokensSaved: Math.trunc(ledger.compactedTokensSaved),
        prunedNodes: Math.trunc(ledger.prunedNodes),
        prunedTokensSaved: Math.trunc(ledger.prunedTokensSaved),
        expandCalls: Math.trunc(ledger.expandCalls),
        expandHits: Math.trunc(ledger.expandHits),
        semanticVerdictCalls: Math.trunc(govState.semanticVerdictCalls),
        totalNetTokensSaved,
        unverifiedMutatingFiles: Array.from(govState.unverifiedMutatingFiles).sort(),
        pinnedRefs: Array.from(govState.pinnedRefs).sort(),
      }
    },
    presentCall(args): ToolCallView {
      const pinCount = Array.isArray(args.pinRefs) ? args.pinRefs.length : 0
      return {
        card: 'generic',
        kind: 'read',
        title: pinCount > 0
          ? `ACI status & pin ${pinCount} ref(s)`
          : 'Inspect ACI status & KV-cache telemetry',
      }
    },
    presentResult(args, result: ToolResult): ToolResultView | undefined {
      if (result.isError) return undefined
      const pinCount = Array.isArray(args.pinRefs) ? args.pinRefs.length : 0
      return {
        card: 'generic',
        title: pinCount > 0
          ? `ACI status (${pinCount} ref(s) pinned)`
          : 'ACI status & KV-cache telemetry',
        content: result.content,
      }
    },
  })
}

/**
 * Instantiate both ACI model-facing tools (`aci_expand` and `aci_status`).
 */
export function createAciTools(
  ctx: Context,
  getRuntime: () => AciHostRuntime,
): readonly [ToolDefinition, ToolDefinition] {
  return [
    createAciExpandTool(ctx, getRuntime),
    createAciStatusTool(ctx, getRuntime),
  ] as const
}

/**
 * Register the static KV-cache-safe `dsh-plugin-aci:guidance` system prompt section
 * inside `ctx.effect(...)` for deterministic HMR teardown.
 */
export function registerAciSystemPrompt(ctx: Context): () => void {
  const dispose = ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'dsh-plugin-aci:guidance',
        order: 2350,
        interpolate: false,
        text: ACI_SYSTEM_PROMPT_TEXT,
      }),
    'dsh-plugin-aci:systemPrompt',
  )
  return () => {
    void dispose()
  }
}
