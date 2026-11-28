/**
 * Content-addressed, secret-redacting Reversible Context Store (`artifact://<sha256>`).
 *
 * Persists redacted UTF-8 artifacts per session under `<storeDir>/<sanitizedSessionId>/<sha256>.json`,
 * tracks in-flight asynchronous disk writes for `session/flush`, and verifies SHA-256 integrity
 * on retrieval and line/query expansion.
 *
 * @module dsh-plugin-aci/store
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import type { SessionId } from '@deepseek-ai/dsh-session'

import {
  ACI_CONFIG_DEFAULTS,
  type AciConfig,
  type ArtifactRecord,
  type ExpandQueryOptions,
  type ExpandResult,
  type IReversibleContextStore,
  type PutArtifactInput,
  type ResolvedAciConfig,
} from './types.js'

const DEFAULT_EXPAND_MAX_LINES = 200
const DEFAULT_EXPAND_MAX_CHARS = 64_000
const DEFAULT_QUERY_CONTEXT_LINES = 2
const HEX_64_RE = /^[0-9a-f]{64}$/
const HEX_PREFIX_RE = /^[0-9a-f]{6,64}$/
const SAFE_SESSION_DIR_RE = /^[A-Za-z0-9._-]+$/

/**
 * Resolve user-supplied {@link AciConfig} into a frozen {@link ResolvedAciConfig}.
 */
export function resolveAciConfig(config?: AciConfig): ResolvedAciConfig {
  const envDshHome = process.env.DSH_HOME?.trim()
  const baseDshHome = envDshHome && envDshHome.length > 0
    ? envDshHome
    : path.join(os.homedir(), '.dsh')
  const rawStoreDir = config?.storeDir?.trim()
  const resolvedStoreDir = rawStoreDir && rawStoreDir.length > 0
    ? path.resolve(rawStoreDir)
    : path.join(baseDshHome, 'aci-store')

  return Object.freeze({
    mode: config?.mode ?? ACI_CONFIG_DEFAULTS.mode,
    storeDir: resolvedStoreDir,
    cooldownSteps: clampPositiveInt(config?.cooldownSteps, ACI_CONFIG_DEFAULTS.cooldownSteps, 1),
    agedMinStepAge: clampPositiveInt(config?.agedMinStepAge, ACI_CONFIG_DEFAULTS.agedMinStepAge, 1),
    maxSemanticVerdictCalls: clampNonNegInt(
      config?.maxSemanticVerdictCalls,
      ACI_CONFIG_DEFAULTS.maxSemanticVerdictCalls,
    ),
    enableSemanticVerdict: config?.enableSemanticVerdict ?? ACI_CONFIG_DEFAULTS.enableSemanticVerdict,
    semanticVerdictTimeoutMs: clampPositiveInt(
      config?.semanticVerdictTimeoutMs,
      ACI_CONFIG_DEFAULTS.semanticVerdictTimeoutMs,
      100,
    ),
    lowOccupancyFallbackThreshold: clampRatio(
      config?.lowOccupancyFallbackThreshold,
      ACI_CONFIG_DEFAULTS.lowOccupancyFallbackThreshold,
    ),
    defaultContextWindow: clampPositiveInt(
      config?.defaultContextWindow,
      ACI_CONFIG_DEFAULTS.defaultContextWindow,
      1_024,
    ),
    duplicateMinChars: clampNonNegInt(
      config?.duplicateMinChars,
      ACI_CONFIG_DEFAULTS.duplicateMinChars,
    ),
    summarizationProvider: config?.summarizationProvider?.trim() ?? ACI_CONFIG_DEFAULTS.summarizationProvider,
    summarizationModel: config?.summarizationModel?.trim() ?? ACI_CONFIG_DEFAULTS.summarizationModel,
    summaryMaxTokens: clampPositiveInt(
      config?.summaryMaxTokens,
      ACI_CONFIG_DEFAULTS.summaryMaxTokens,
      256,
    ),
  })
}

function clampPositiveInt(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.floor(value))
}

function clampNonNegInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

function clampRatio(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(1, Math.max(0, value))
}

/**
 * Compute lowercase 64-character hex SHA-256 digest of a UTF-8 string.
 */
export function computeSha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Sanitize a `SessionId` into a traversal-safe single directory segment.
 */
export function sanitizeSessionIdForDir(sessionId: SessionId | string): string {
  const raw = String(sessionId).trim()
  if (
    raw.length > 0 &&
    raw !== '.' &&
    raw !== '..' &&
    SAFE_SESSION_DIR_RE.test(raw)
  ) {
    return raw
  }
  const safePrefix = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48) || 'session'
  const suffix = computeSha256Hex(raw).slice(0, 12)
  return `${safePrefix}_${suffix}`
}

/**
 * Extract lowercase hex SHA-256 (or hex prefix >= 6 chars) from any model-supplied reference form.
 */
export function parseArtifactHexRef(refId: string): string | undefined {
  const trimmed = refId.trim()
  if (!trimmed) return undefined

  const uriMatch = /artifact:\/\/([0-9a-fA-F]{6,64})/i.exec(trimmed)
  if (uriMatch?.[1]) {
    return uriMatch[1].toLowerCase()
  }

  const compactMatch = /^aci_([0-9a-fA-F]{6,64})$/i.exec(trimmed)
  if (compactMatch?.[1]) {
    return compactMatch[1].toLowerCase()
  }

  const lower = trimmed.toLowerCase()
  if (HEX_PREFIX_RE.test(lower)) {
    return lower
  }

  return undefined
}

interface RedactionResult {
  readonly text: string
  readonly redactedCount: number
}

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 _-]*PRIVATE KEY-----/g
const SK_KEY_RE = /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g
const GITHUB_CLASSIC_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g
const GITHUB_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g
const AWS_AKIA_RE = /\bAKIA[0-9A-Z]{16}\b/g
const BEARER_TOKEN_RE = /\b(Bearer\s+)(?!\[REDACTED\])([A-Za-z0-9._~+/=-]{12,})/gi
const URL_BASIC_AUTH_RE =
  /((?:https?|wss?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp):\/\/[^/\s:@]+:)(?!\[REDACTED\])([^/\s@]+)(@)/gi
const QUOTED_SECRET_ASSIGN_RE =
  /(["']?[A-Za-z0-9_.-]*(?:API[_-]?KEY|SECRET|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|REFRESH[_-]?TOKEN|PRIVATE[_-]?KEY|PASSWORD|PASSWD|TOKEN)[A-Za-z0-9_.-]*["']?\s*(?:=|:)\s*)(["'])(?!\[REDACTED\])([^"'\r\n]{4,})\2/gi
const UNQUOTED_SECRET_ASSIGN_RE =
  /(\b[A-Za-z0-9_]*(?:API_KEY|APIKEY|SECRET|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|TOKEN)[A-Za-z0-9_]*\s*(?:=|:)\s*)(?!\[REDACTED\])([^\s"'`,;}\]\r\n]{4,})/gi

/**
 * Redact secrets and return both the sanitized text and exact match count.
 */
export function redactSecretsWithCount(text: string): RedactionResult {
  if (!text) {
    return { text: '', redactedCount: 0 }
  }

  let redactedCount = 0
  let out = text

  out = out.replace(PEM_PRIVATE_KEY_RE, () => {
    redactedCount += 1
    return '[REDACTED]'
  })

  out = out.replace(URL_BASIC_AUTH_RE, (_m, prefix: string, _secret: string, at: string) => {
    redactedCount += 1
    return `${prefix}[REDACTED]${at}`
  })

  out = out.replace(BEARER_TOKEN_RE, (_m, prefix: string) => {
    redactedCount += 1
    return `${prefix}[REDACTED]`
  })

  out = out.replace(SK_KEY_RE, () => {
    redactedCount += 1
    return '[REDACTED]'
  })

  out = out.replace(GITHUB_CLASSIC_RE, () => {
    redactedCount += 1
    return '[REDACTED]'
  })

  out = out.replace(GITHUB_PAT_RE, () => {
    redactedCount += 1
    return '[REDACTED]'
  })

  out = out.replace(AWS_AKIA_RE, () => {
    redactedCount += 1
    return '[REDACTED]'
  })

  out = out.replace(QUOTED_SECRET_ASSIGN_RE, (_m, lhs: string, quote: string) => {
    redactedCount += 1
    return `${lhs}${quote}[REDACTED]${quote}`
  })

  out = out.replace(UNQUOTED_SECRET_ASSIGN_RE, (_m, lhs: string) => {
    redactedCount += 1
    return `${lhs}[REDACTED]`
  })

  return { text: out, redactedCount }
}

function estimateHeuristicTokens(text: string): number {
  if (!text) return 0
  let ascii = 0
  let nonAscii = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) <= 0x7f) {
      ascii += 1
    } else {
      nonAscii += 1
    }
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii * 0.7))
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let count = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

interface DiskVerificationOutcome {
  readonly record?: ArtifactRecord
  readonly expectedSha256?: string
  readonly integrityValid: boolean
  readonly error?: string
}

/**
 * Content-addressed, session-isolated reversible context store.
 */
export class ReversibleContextStore implements IReversibleContextStore {
  readonly storeDir: string

  private readonly memoryBySession = new Map<string, Map<string, ArtifactRecord>>()
  private readonly diskPathsBySha = new Map<string, Set<string>>()
  private readonly pendingWritesBySession = new Map<string, Set<Promise<void>>>()
  private writeNonce = 0

  constructor(config?: Partial<ResolvedAciConfig> | { storeDir?: string }) {
    const rawDir = config?.storeDir?.trim()
    this.storeDir = rawDir && rawDir.length > 0
      ? path.resolve(rawDir)
      : resolveAciConfig().storeDir
  }

  redactSecrets(text: string): string {
    return redactSecretsWithCount(text).text
  }

  async put(input: PutArtifactInput): Promise<ArtifactRecord> {
    const rawSessionKey = String(input.sessionId)
    const dirName = sanitizeSessionIdForDir(input.sessionId)
    const { text: redactedContent, redactedCount } = redactSecretsWithCount(input.content)
    const sha256 = computeSha256Hex(redactedContent)
    const refId = `artifact://${sha256}`

    let sessionMap = this.memoryBySession.get(rawSessionKey)
    if (!sessionMap) {
      sessionMap = new Map<string, ArtifactRecord>()
      this.memoryBySession.set(rawSessionKey, sessionMap)
    }

    const existing = sessionMap.get(sha256)
    const targetDir = path.join(this.storeDir, dirName)
    const targetFile = path.join(targetDir, `${sha256}.json`)

    if (existing) {
      try {
        await fs.access(targetFile)
        return existing
      } catch {
        // Re-persist to disk below if the file was cleaned while memory remained warm.
      }
    }

    const byteLength = Buffer.byteLength(redactedContent, 'utf8')
    const charCount = redactedContent.length
    const lineCount = countLines(redactedContent)
    const estimatedTokens = input.estimatedTokens ?? estimateHeuristicTokens(redactedContent)
    const createdAt = input.createdAt ?? Date.now()

    const record: ArtifactRecord = Object.freeze({
      refId,
      sha256,
      sessionId: input.sessionId,
      kind: input.kind,
      content: redactedContent,
      byteLength,
      charCount,
      lineCount,
      estimatedTokens,
      createdAt,
      redactedCount: existing ? Math.max(existing.redactedCount, redactedCount) : redactedCount,
      ...(input.sourceSeqs !== undefined ? { sourceSeqs: [...input.sourceSeqs] } : {}),
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
      ...(input.filePath !== undefined ? { filePath: input.filePath } : {}),
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...(input.meta !== undefined ? { meta: { ...input.meta } } : {}),
    })

    sessionMap.set(sha256, record)

    let knownPaths = this.diskPathsBySha.get(sha256)
    if (!knownPaths) {
      knownPaths = new Set<string>()
      this.diskPathsBySha.set(sha256, knownPaths)
    }
    knownPaths.add(targetFile)

    const writePromise = this.writeRecordToDisk(targetDir, targetFile, record)
    this.trackPendingWrite(rawSessionKey, writePromise)
    await writePromise

    return record
  }

  async get(refId: string, sessionId?: SessionId | string): Promise<ArtifactRecord | undefined> {
    const outcome = await this.resolveAndVerify(refId, sessionId)
    if (!outcome.integrityValid || !outcome.record) {
      return undefined
    }
    return outcome.record
  }

  async verifyIntegrity(refId: string, sessionId?: SessionId | string): Promise<boolean> {
    const outcome = await this.resolveAndVerify(refId, sessionId)
    return Boolean(outcome.record && outcome.integrityValid)
  }

  async expand(refId: string, options?: ExpandQueryOptions): Promise<ExpandResult> {
    const parsedHex = parseArtifactHexRef(refId)
    const normalizedDisplayRef = parsedHex
      ? `artifact://${parsedHex}`
      : refId.trim()

    if (!parsedHex) {
      return {
        found: false,
        refId: normalizedDisplayRef,
        integrityValid: false,
        totalLines: 0,
        totalChars: 0,
        startLine: 0,
        endLine: 0,
        truncated: false,
        content: '',
        error: `Invalid artifact reference "${refId}". Expected artifact://<sha256>.`,
      }
    }

    const outcome = await this.resolveAndVerify(refId, options?.sessionId)
    if (!outcome.integrityValid) {
      const canonicalRef = outcome.expectedSha256
        ? `artifact://${outcome.expectedSha256}`
        : normalizedDisplayRef
      return {
        found: outcome.expectedSha256 !== undefined,
        refId: canonicalRef,
        ...(outcome.expectedSha256 !== undefined ? { sha256: outcome.expectedSha256 } : {}),
        ...(outcome.record?.kind !== undefined ? { kind: outcome.record.kind } : {}),
        integrityValid: false,
        totalLines: outcome.record?.lineCount ?? 0,
        totalChars: outcome.record?.charCount ?? 0,
        startLine: 0,
        endLine: 0,
        truncated: false,
        content: '',
        error: outcome.error ?? 'SHA-256 integrity verification failed for stored artifact.',
      }
    }

    if (!outcome.record) {
      return {
        found: false,
        refId: normalizedDisplayRef,
        integrityValid: false,
        totalLines: 0,
        totalChars: 0,
        startLine: 0,
        endLine: 0,
        truncated: false,
        content: '',
        error: `Artifact "${normalizedDisplayRef}" was not found in ReversibleContextStore.`,
      }
    }

    const record = outcome.record
    const text = record.content
    if (text.length === 0) {
      return {
        found: true,
        refId: record.refId,
        sha256: record.sha256,
        kind: record.kind,
        integrityValid: true,
        totalLines: 0,
        totalChars: 0,
        startLine: 0,
        endLine: 0,
        truncated: false,
        content: '',
        ...(options?.query ? { matchedLines: [] } : {}),
        ...(record.sourceSeqs !== undefined ? { sourceSeqs: record.sourceSeqs } : {}),
        ...(record.filePath !== undefined ? { filePath: record.filePath } : {}),
        ...(record.toolName !== undefined ? { toolName: record.toolName } : {}),
      }
    }

    const lines = text.split('\n')
    const totalLines = lines.length
    const totalChars = text.length
    const maxChars = clampPositiveInt(options?.maxChars, DEFAULT_EXPAND_MAX_CHARS, 64)

    const requestedStart = Math.min(
      totalLines,
      Math.max(1, Math.floor(options?.startLine ?? 1)),
    )

    const rawQuery = options?.query?.trim()
    if (rawQuery && rawQuery.length > 0) {
      return this.expandByQuery(record, lines, totalLines, totalChars, requestedStart, maxChars, rawQuery, options)
    }

    const explicitEnd = options?.endLine !== undefined
      ? Math.min(totalLines, Math.max(requestedStart, Math.floor(options.endLine)))
      : undefined

    const maxLines = options?.maxLines !== undefined
      ? clampPositiveInt(options.maxLines, DEFAULT_EXPAND_MAX_LINES, 1)
      : explicitEnd !== undefined
        ? Math.max(DEFAULT_EXPAND_MAX_LINES, explicitEnd - requestedStart + 1)
        : DEFAULT_EXPAND_MAX_LINES

    const targetEnd = explicitEnd !== undefined
      ? Math.min(explicitEnd, requestedStart + maxLines - 1)
      : Math.min(totalLines, requestedStart + maxLines - 1)

    const selected: string[] = []
    let charCount = 0
    let actualEnd = requestedStart - 1
    let charTruncated = false

    for (let lineNo = requestedStart; lineNo <= targetEnd; lineNo += 1) {
      const lineText = lines[lineNo - 1] ?? ''
      const separatorCost = selected.length > 0 ? 1 : 0
      if (selected.length > 0 && charCount + separatorCost + lineText.length > maxChars) {
        charTruncated = true
        break
      }
      if (selected.length === 0 && lineText.length > maxChars) {
        selected.push(lineText.slice(0, maxChars))
        actualEnd = lineNo
        charTruncated = true
        break
      }
      selected.push(lineText)
      charCount += separatorCost + lineText.length
      actualEnd = lineNo
    }

    const truncated = charTruncated || actualEnd < totalLines

    return {
      found: true,
      refId: record.refId,
      sha256: record.sha256,
      kind: record.kind,
      integrityValid: true,
      totalLines,
      totalChars,
      startLine: selected.length > 0 ? requestedStart : 0,
      endLine: selected.length > 0 ? actualEnd : 0,
      truncated,
      content: selected.join('\n'),
      ...(record.sourceSeqs !== undefined ? { sourceSeqs: record.sourceSeqs } : {}),
      ...(record.filePath !== undefined ? { filePath: record.filePath } : {}),
      ...(record.toolName !== undefined ? { toolName: record.toolName } : {}),
    }
  }

  async flushSession(sessionId: SessionId | string): Promise<void> {
    const key = String(sessionId)
    const pending = this.pendingWritesBySession.get(key)
    if (!pending || pending.size === 0) return
    await Promise.allSettled(Array.from(pending))
  }

  async disposeSession(sessionId: SessionId | string): Promise<void> {
    const key = String(sessionId)
    await this.flushSession(sessionId)
    this.memoryBySession.delete(key)
    this.pendingWritesBySession.delete(key)
  }

  private expandByQuery(
    record: ArtifactRecord,
    lines: readonly string[],
    totalLines: number,
    totalChars: number,
    requestedStart: number,
    maxChars: number,
    rawQuery: string,
    options?: ExpandQueryOptions,
  ): ExpandResult {
    const searchEnd = options?.endLine !== undefined
      ? Math.min(totalLines, Math.max(requestedStart, Math.floor(options.endLine)))
      : totalLines
    const maxMatches = clampPositiveInt(options?.maxLines, DEFAULT_EXPAND_MAX_LINES, 1)
    const contextRadius = clampNonNegInt(options?.contextLines, DEFAULT_QUERY_CONTEXT_LINES)
    const needle = rawQuery.toLowerCase()

    const matchedLines: Array<{ lineNumber: number; text: string }> = []
    let matchTruncated = false

    for (let lineNo = requestedStart; lineNo <= searchEnd; lineNo += 1) {
      const text = lines[lineNo - 1] ?? ''
      if (text.toLowerCase().includes(needle)) {
        if (matchedLines.length >= maxMatches) {
          matchTruncated = true
          break
        }
        matchedLines.push({ lineNumber: lineNo, text })
      }
    }

    if (matchedLines.length === 0) {
      return {
        found: true,
        refId: record.refId,
        sha256: record.sha256,
        kind: record.kind,
        integrityValid: true,
        totalLines,
        totalChars,
        startLine: 0,
        endLine: 0,
        truncated: false,
        content: '',
        matchedLines: [],
        ...(record.sourceSeqs !== undefined ? { sourceSeqs: record.sourceSeqs } : {}),
        ...(record.filePath !== undefined ? { filePath: record.filePath } : {}),
        ...(record.toolName !== undefined ? { toolName: record.toolName } : {}),
      }
    }

    const windows: Array<{ start: number; end: number }> = []
    for (const match of matchedLines) {
      const winStart = Math.max(1, match.lineNumber - contextRadius)
      const winEnd = Math.min(totalLines, match.lineNumber + contextRadius)
      const prev = windows[windows.length - 1]
      if (prev && winStart <= prev.end + 1) {
        prev.end = Math.max(prev.end, winEnd)
      } else {
        windows.push({ start: winStart, end: winEnd })
      }
    }

    const renderedWindows: string[] = []
    let charCount = 0
    let charTruncated = false
    let firstLine = 0
    let lastLine = 0

    for (const win of windows) {
      const blockLines: string[] = []
      for (let ln = win.start; ln <= win.end; ln += 1) {
        const formatted = `${ln}: ${lines[ln - 1] ?? ''}`
        if (charCount + formatted.length + 1 > maxChars && (renderedWindows.length > 0 || blockLines.length > 0)) {
          charTruncated = true
          break
        }
        if (firstLine === 0) firstLine = ln
        lastLine = ln
        blockLines.push(formatted)
        charCount += formatted.length + 1
      }
      if (blockLines.length > 0) {
        renderedWindows.push(blockLines.join('\n'))
      }
      if (charTruncated) break
    }

    return {
      found: true,
      refId: record.refId,
      sha256: record.sha256,
      kind: record.kind,
      integrityValid: true,
      totalLines,
      totalChars,
      startLine: firstLine,
      endLine: lastLine,
      truncated: matchTruncated || charTruncated,
      content: renderedWindows.join('\n---\n'),
      matchedLines,
      ...(record.sourceSeqs !== undefined ? { sourceSeqs: record.sourceSeqs } : {}),
      ...(record.filePath !== undefined ? { filePath: record.filePath } : {}),
      ...(record.toolName !== undefined ? { toolName: record.toolName } : {}),
    }
  }

  private trackPendingWrite(sessionKey: string, promise: Promise<void>): void {
    let set = this.pendingWritesBySession.get(sessionKey)
    if (!set) {
      set = new Set<Promise<void>>()
      this.pendingWritesBySession.set(sessionKey, set)
    }
    const tracked = promise.finally(() => {
      set?.delete(tracked)
      if (set && set.size === 0) {
        this.pendingWritesBySession.delete(sessionKey)
      }
    })
    set.add(tracked)
  }

  private async writeRecordToDisk(
    targetDir: string,
    targetFile: string,
    record: ArtifactRecord,
  ): Promise<void> {
    await fs.mkdir(targetDir, { recursive: true })
    this.writeNonce += 1
    const tempFile = `${targetFile}.${process.pid}.${this.writeNonce}.tmp`
    const payload = JSON.stringify(record)
    await fs.writeFile(tempFile, payload, 'utf8')
    try {
      await fs.rename(tempFile, targetFile)
    } catch {
      await fs.writeFile(targetFile, payload, 'utf8')
      await fs.unlink(tempFile).catch(() => undefined)
    }
  }

  private async flushRelevantWrites(sessionId?: SessionId | string): Promise<void> {
    if (sessionId !== undefined) {
      await this.flushSession(sessionId)
      return
    }
    const allPromises: Promise<void>[] = []
    for (const set of this.pendingWritesBySession.values()) {
      for (const p of set) allPromises.push(p)
    }
    if (allPromises.length > 0) {
      await Promise.allSettled(allPromises)
    }
  }

  private async resolveAndVerify(
    refId: string,
    sessionId?: SessionId | string,
  ): Promise<DiskVerificationOutcome> {
    const hexRef = parseArtifactHexRef(refId)
    if (!hexRef) {
      return { integrityValid: false, error: `Malformed artifact ref "${refId}".` }
    }

    await this.flushRelevantWrites(sessionId)

    const candidateDiskHit = await this.findDiskFile(hexRef, sessionId)
    if (candidateDiskHit) {
      return this.verifyDiskFile(candidateDiskHit.filePath, candidateDiskHit.expectedSha256)
    }

    const memRecord = this.findMemoryRecord(hexRef, sessionId)
    if (!memRecord) {
      return { integrityValid: false }
    }

    const recomputed = computeSha256Hex(memRecord.content)
    if (recomputed !== memRecord.sha256) {
      return {
        record: memRecord,
        expectedSha256: memRecord.sha256,
        integrityValid: false,
        error: `SHA-256 mismatch for artifact://${memRecord.sha256} (got ${recomputed}).`,
      }
    }

    return {
      record: memRecord,
      expectedSha256: memRecord.sha256,
      integrityValid: true,
    }
  }

  private findMemoryRecord(
    hexRef: string,
    sessionId?: SessionId | string,
  ): ArtifactRecord | undefined {
    const isFull = HEX_64_RE.test(hexRef)
    if (sessionId !== undefined) {
      const map = this.memoryBySession.get(String(sessionId))
      if (!map) return undefined
      if (isFull) return map.get(hexRef)
      for (const [sha, rec] of map.entries()) {
        if (sha.startsWith(hexRef)) return rec
      }
      return undefined
    }

    for (const map of this.memoryBySession.values()) {
      if (isFull) {
        const exact = map.get(hexRef)
        if (exact) return exact
      } else {
        for (const [sha, rec] of map.entries()) {
          if (sha.startsWith(hexRef)) return rec
        }
      }
    }
    return undefined
  }

  private async findDiskFile(
    hexRef: string,
    sessionId?: SessionId | string,
  ): Promise<{ filePath: string; expectedSha256: string } | undefined> {
    const isFull = HEX_64_RE.test(hexRef)

    if (sessionId !== undefined) {
      const dir = path.join(this.storeDir, sanitizeSessionIdForDir(sessionId))
      const match = await this.findInDirectory(dir, hexRef, isFull)
      if (match) return match
    }

    if (isFull) {
      const tracked = this.diskPathsBySha.get(hexRef)
      if (tracked) {
        for (const candidate of tracked) {
          try {
            await fs.access(candidate)
            return { filePath: candidate, expectedSha256: hexRef }
          } catch {
            // Try next tracked location
          }
        }
      }
    } else {
      for (const [sha, tracked] of this.diskPathsBySha.entries()) {
        if (sha.startsWith(hexRef)) {
          for (const candidate of tracked) {
            try {
              await fs.access(candidate)
              return { filePath: candidate, expectedSha256: sha }
            } catch {
              // Try next
            }
          }
        }
      }
    }

    if (sessionId !== undefined) {
      return undefined
    }

    let entries: Array<{ name: string; isDirectory(): boolean }>
    try {
      entries = await fs.readdir(this.storeDir, { withFileTypes: true })
    } catch {
      return undefined
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = path.join(this.storeDir, entry.name)
      const match = await this.findInDirectory(dir, hexRef, isFull)
      if (match) return match
    }

    return undefined
  }

  private async findInDirectory(
    dir: string,
    hexRef: string,
    isFull: boolean,
  ): Promise<{ filePath: string; expectedSha256: string } | undefined> {
    if (isFull) {
      const exactPath = path.join(dir, `${hexRef}.json`)
      try {
        await fs.access(exactPath)
        return { filePath: exactPath, expectedSha256: hexRef }
      } catch {
        return undefined
      }
    }

    let files: string[]
    try {
      files = await fs.readdir(dir)
    } catch {
      return undefined
    }

    for (const name of files) {
      if (!name.endsWith('.json')) continue
      const stem = name.slice(0, -5).toLowerCase()
      if (HEX_64_RE.test(stem) && stem.startsWith(hexRef)) {
        return { filePath: path.join(dir, name), expectedSha256: stem }
      }
    }

    return undefined
  }

  private async verifyDiskFile(
    filePath: string,
    expectedSha256: string,
  ): Promise<DiskVerificationOutcome> {
    let rawJson: string
    try {
      rawJson = await fs.readFile(filePath, 'utf8')
    } catch (err) {
      return {
        expectedSha256,
        integrityValid: false,
        error: `Failed to read persisted artifact file: ${err instanceof Error ? err.message : String(err)}`,
      }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawJson)
    } catch {
      return {
        expectedSha256,
        integrityValid: false,
        error: `Corrupted JSON in persisted artifact for artifact://${expectedSha256}.`,
      }
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        expectedSha256,
        integrityValid: false,
        error: `Invalid artifact payload structure for artifact://${expectedSha256}.`,
      }
    }

    const candidate = parsed as Partial<ArtifactRecord>
    if (typeof candidate.content !== 'string' || typeof candidate.sha256 !== 'string') {
      return {
        expectedSha256,
        integrityValid: false,
        error: `Missing content or sha256 field in persisted artifact://${expectedSha256}.`,
      }
    }

    const actualSha256 = computeSha256Hex(candidate.content)
    if (actualSha256 !== expectedSha256 || candidate.sha256 !== expectedSha256) {
      return {
        record: candidate as ArtifactRecord,
        expectedSha256,
        integrityValid: false,
        error: `SHA-256 tamper detected for artifact://${expectedSha256} (computed ${actualSha256}).`,
      }
    }

    const verifiedRecord: ArtifactRecord = Object.freeze({
      ...(candidate as ArtifactRecord),
      refId: `artifact://${expectedSha256}`,
      sha256: expectedSha256,
    })

    return {
      record: verifiedRecord,
      expectedSha256,
      integrityValid: true,
    }
  }
}
