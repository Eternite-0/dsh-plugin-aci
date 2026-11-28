/**
 * Zero-language-regex structural summarizer for oversized tool outputs.
 *
 * Uses pure line/character structural heuristics (head/tail anchors, indentation
 * cascades, colon line/column coordinates, generic failure severity markers, and
 * path-prefix clustering) and appends a deterministic `[ACI-REF ...]` recall footer.
 *
 * @module dsh-plugin-aci/summarizer
 */

export interface StructuralSummaryInput {
  readonly text: string
  readonly refId: string
  readonly toolName: string
  readonly isError?: boolean
  readonly exitCode?: number
  readonly filePath?: string
  readonly command?: string
}

const TERMINAL_TOOLS = new Set([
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
  'command',
])

const SEVERITY_MARKERS = [
  'error',
  'failed',
  'failure',
  'fatal',
  'exception',
  'denied',
  'abort',
  'timeout',
  'non-zero',
  'exit code',
  'errno',
  'enoent',
  'eacces',
] as const

const MAX_PREVIEW_LINE_CHARS = 200
const TERMINAL_HEAD_LINES = 12
const TERMINAL_TAIL_LINES = 12
const TERMINAL_MAX_ANOMALY_LINES = 26
const READ_HEAD_LINES = 12
const READ_TAIL_LINES = 8
const READ_MAX_LANDMARK_LINES = 18
const MAX_PATH_CLUSTERS = 12

/**
 * Heuristic token count (~4 ASCII chars/token, ~0.7 tokens per non-ASCII char).
 */
export function estimateTextTokens(text: string): number {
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

function truncateLine(line: string, maxChars = MAX_PREVIEW_LINE_CHARS): string {
  const clean = line.endsWith('\r') ? line.slice(0, -1) : line
  if (clean.length <= maxChars) return clean
  const omitted = clean.length - maxChars
  return `${clean.slice(0, maxChars)} ... [+${omitted} chars]`
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 13
}

function isAlphaOrPathCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 47 || // /
    code === 92 || // \
    code === 46 || // .
    code === 95 // _
  )
}

/**
 * Detect structural `pathOrSymbol:line` or `pathOrSymbol:line:col` coordinates
 * while excluding clock/ISO timestamps (`08:00:13Z`, `16:52:44`).
 */
function hasColonCoordinate(line: string): boolean {
  const len = line.length
  for (let i = 1; i < len - 1; i += 1) {
    if (line.charCodeAt(i) !== 58) continue // ':'
    const prev = line.charCodeAt(i - 1)
    if (isWhitespaceCode(prev) || prev === 58 || isDigitCode(prev)) continue

    // Inspect token before ':' to ensure it looks like a path/identifier rather than protocol 'http:'
    let tokenStart = i - 1
    let hasPathOrDot = false
    let hasAlpha = false
    while (tokenStart > 0) {
      const c = line.charCodeAt(tokenStart - 1)
      if (isWhitespaceCode(c) || c === 40 || c === 91 || c === 34 || c === 39) break
      tokenStart -= 1
    }
    const prefixToken = line.slice(tokenStart, i)
    const lowerPrefix = prefixToken.toLowerCase()
    if (
      lowerPrefix === 'http' ||
      lowerPrefix === 'https' ||
      lowerPrefix === 'ws' ||
      lowerPrefix === 'wss' ||
      lowerPrefix === 'file' ||
      lowerPrefix === 'artifact'
    ) {
      continue
    }
    for (let p = 0; p < prefixToken.length; p += 1) {
      const pc = prefixToken.charCodeAt(p)
      if (pc === 47 || pc === 92 || pc === 46) hasPathOrDot = true
      if (isAlphaOrPathCode(pc)) hasAlpha = true
    }
    if (!hasAlpha && !hasPathOrDot) continue

    let j = i + 1
    while (j < len && isDigitCode(line.charCodeAt(j))) {
      j += 1
    }
    const digitRun = j - (i + 1)
    if (digitRun === 0 || digitRun > 7) continue

    if (j === len) return hasPathOrDot
    const after = line.charCodeAt(j)
    if (after === 58) {
      let k = j + 1
      while (k < len && isDigitCode(line.charCodeAt(k))) {
        k += 1
      }
      if (k > j + 1) {
        const afterCol = k < len ? line.charCodeAt(k) : 32
        // Exclude ISO timestamp tail like ':13Z'
        if (afterCol !== 90 && afterCol !== 122) {
          return true
        }
      }
    }
    if (hasPathOrDot && (isWhitespaceCode(after) || after === 41 || after === 93 || after === 44)) {
      return true
    }
  }
  return false
}

/**
 * Detect indented stack/frame cascade lines (`>= 2` leading spaces or leading tab).
 */
function hasCascadeIndent(line: string): boolean {
  if (line.length < 3) return false
  if (line.charCodeAt(0) === 9) {
    return line.trim().length > 0
  }
  if (line.charCodeAt(0) === 32 && line.charCodeAt(1) === 32) {
    return line.trim().length > 0
  }
  return false
}

function hasSeverityMarker(line: string): boolean {
  const lower = line.toLowerCase()
  for (const marker of SEVERITY_MARKERS) {
    if (lower.includes(marker)) return true
  }
  return false
}

/**
 * Extract a directory/file prefix from lines shaped like `dir/sub/file:12:...` or `dir\sub\file ...`.
 */
function extractPathClusterPrefix(line: string): string | undefined {
  const trimmed = line.trimStart()
  if (trimmed.length < 3) return undefined
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('//')) {
    return undefined
  }

  let tokenEnd = 0
  while (tokenEnd < trimmed.length) {
    const ch = trimmed.charCodeAt(tokenEnd)
    if (isWhitespaceCode(ch) || ch === 58) break
    tokenEnd += 1
  }
  if (tokenEnd < 2 || tokenEnd > 240) return undefined

  const candidate = trimmed.slice(0, tokenEnd)
  let slashCount = 0
  let lastSlash = -1
  for (let i = 0; i < candidate.length; i += 1) {
    const ch = candidate.charCodeAt(i)
    if (ch < 33 || ch === 60 || ch === 62 || ch === 124 || ch === 34) {
      return undefined
    }
    if (ch === 47 || ch === 92) {
      slashCount += 1
      lastSlash = i
    }
  }

  if (slashCount === 0) return undefined
  const normalized = candidate.replace(/\\/g, '/')
  if (lastSlash > 0) {
    const dirPart = normalized.slice(0, normalized.lastIndexOf('/'))
    return dirPart || normalized
  }
  return normalized
}

function isTopLevelLandmark(line: string): boolean {
  const clean = line.endsWith('\r') ? line.slice(0, -1) : line
  const trimmed = clean.trim()
  if (trimmed.length < 3) return false

  let leadingSpaces = 0
  while (leadingSpaces < clean.length && clean.charCodeAt(leadingSpaces) === 32) {
    leadingSpaces += 1
  }
  if (clean.charCodeAt(0) === 9 || leadingSpaces > 2) {
    return false
  }

  if (trimmed.startsWith('#') || trimmed.startsWith('---') || trimmed.startsWith('===')) {
    return true
  }
  if (trimmed.endsWith('{') || trimmed.endsWith(':') || hasColonCoordinate(trimmed)) {
    return true
  }
  return false
}

function buildExpansionFooter(refId: string, totalLines: number, totalChars: number): string {
  return `[ACI-REF ${refId} | ${totalLines} lines, ${totalChars} chars | call aci_expand({ ref: "${refId}", startLine: 1, endLine: 120 }) to view]`
}

function renderSelectedLineIndices(
  lines: readonly string[],
  indices: readonly number[],
): string[] {
  const out: string[] = []
  let prevIdx: number | undefined
  for (const idx of indices) {
    if (prevIdx !== undefined && idx > prevIdx + 1) {
      const skipped = idx - prevIdx - 1
      out.push(`  ... [${skipped} lines omitted] ...`)
    }
    out.push(`L${idx + 1}: ${truncateLine(lines[idx] ?? '')}`)
    prevIdx = idx
  }
  return out
}

function summarizeTerminalOutput(
  input: StructuralSummaryInput,
  lines: readonly string[],
  totalLines: number,
  totalChars: number,
): string {
  const headerParts = [`tool=${input.toolName}`]
  if (input.command) {
    headerParts.push(`cmd=${truncateLine(input.command, 80)}`)
  }
  if (input.exitCode !== undefined) {
    headerParts.push(`exitCode=${input.exitCode}`)
  } else if (input.isError) {
    headerParts.push('error=true')
  }

  const sections: string[] = [`[ACI Structural Summary | ${headerParts.join(' | ')}]`]

  if (totalLines <= TERMINAL_HEAD_LINES + TERMINAL_TAIL_LINES) {
    const allIndices = Array.from({ length: totalLines }, (_, i) => i)
    sections.push(...renderSelectedLineIndices(lines, allIndices))
    sections.push(buildExpansionFooter(input.refId, totalLines, totalChars))
    return sections.join('\n')
  }

  const selectedSet = new Set<number>()
  for (let i = 0; i < Math.min(TERMINAL_HEAD_LINES, totalLines); i += 1) {
    selectedSet.add(i)
  }

  const middleStart = TERMINAL_HEAD_LINES
  const middleEnd = Math.max(middleStart, totalLines - TERMINAL_TAIL_LINES)

  const anomalyScores = new Map<number, number>()
  const bumpScore = (idx: number, score: number): void => {
    const prev = anomalyScores.get(idx) ?? 0
    if (score > prev) {
      anomalyScores.set(idx, score)
    }
  }

  let inFailureCascade = false
  let cascadeRemaining = 0

  for (let i = middleStart; i < middleEnd; i += 1) {
    const line = lines[i] ?? ''
    const isCoord = hasColonCoordinate(line)
    const isSev = hasSeverityMarker(line)
    const isCascade = hasCascadeIndent(line)

    if (isSev || isCoord) {
      const anchorScore = isSev && isCoord ? 4 : isSev ? 3 : 2
      if (i - 1 >= middleStart) bumpScore(i - 1, Math.max(1, anchorScore - 2))
      bumpScore(i, anchorScore)
      inFailureCascade = true
      cascadeRemaining = 5
    } else if (inFailureCascade && isCascade && cascadeRemaining > 0) {
      bumpScore(i, 2)
      cascadeRemaining -= 1
    } else {
      inFailureCascade = false
      cascadeRemaining = 0
    }
  }

  const rankedAnomalies = Array.from(anomalyScores.entries())
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, TERMINAL_MAX_ANOMALY_LINES)

  for (const [idx] of rankedAnomalies) {
    selectedSet.add(idx)
  }

  for (let i = Math.max(0, totalLines - TERMINAL_TAIL_LINES); i < totalLines; i += 1) {
    selectedSet.add(i)
  }

  const ordered = Array.from(selectedSet).sort((a, b) => a - b)
  sections.push(...renderSelectedLineIndices(lines, ordered))
  sections.push(buildExpansionFooter(input.refId, totalLines, totalChars))
  return sections.join('\n')
}

interface PathCluster {
  readonly prefix: string
  count: number
  firstLine: number
  lastLine: number
  sampleIdx: number
}

function summarizeStructuredReadOrSearch(
  input: StructuralSummaryInput,
  lines: readonly string[],
  totalLines: number,
  totalChars: number,
): string {
  const headerParts = [`tool=${input.toolName}`]
  if (input.filePath) {
    headerParts.push(`path=${truncateLine(input.filePath, 100)}`)
  }

  const sections: string[] = [`[ACI Structural Summary | ${headerParts.join(' | ')}]`]

  if (totalLines <= READ_HEAD_LINES + READ_TAIL_LINES) {
    const allIndices = Array.from({ length: totalLines }, (_, i) => i)
    sections.push(...renderSelectedLineIndices(lines, allIndices))
    sections.push(buildExpansionFooter(input.refId, totalLines, totalChars))
    return sections.join('\n')
  }

  if (!input.filePath) {
    const clusters = new Map<string, PathCluster>()
    let pathPrefixedCount = 0

    for (let i = 0; i < totalLines; i += 1) {
      const prefix = extractPathClusterPrefix(lines[i] ?? '')
      if (!prefix) continue
      pathPrefixedCount += 1
      const existing = clusters.get(prefix)
      if (existing) {
        existing.count += 1
        existing.lastLine = i + 1
      } else {
        clusters.set(prefix, {
          prefix,
          count: 1,
          firstLine: i + 1,
          lastLine: i + 1,
          sampleIdx: i,
        })
      }
    }

    if (clusters.size >= 2 && pathPrefixedCount >= Math.min(8, Math.floor(totalLines * 0.2))) {
      const sortedClusters = Array.from(clusters.values()).sort((a, b) => b.count - a.count)
      sections.push(`Path clusters (${clusters.size} groups across ${pathPrefixedCount} lines):`)
      for (const cluster of sortedClusters.slice(0, MAX_PATH_CLUSTERS)) {
        sections.push(
          `  - ${cluster.prefix} (${cluster.count} matches, L${cluster.firstLine}-L${cluster.lastLine})`,
        )
      }
      if (sortedClusters.length > MAX_PATH_CLUSTERS) {
        sections.push(`  - ... [+${sortedClusters.length - MAX_PATH_CLUSTERS} more path groups]`)
      }

      const sampleSet = new Set<number>()
      for (let i = 0; i < Math.min(6, totalLines); i += 1) {
        sampleSet.add(i)
      }
      for (const cluster of sortedClusters.slice(0, 10)) {
        sampleSet.add(cluster.sampleIdx)
      }
      for (let i = Math.max(0, totalLines - 5); i < totalLines; i += 1) {
        sampleSet.add(i)
      }
      const orderedSamples = Array.from(sampleSet).sort((a, b) => a - b)
      sections.push('Representative lines:')
      sections.push(...renderSelectedLineIndices(lines, orderedSamples))
      sections.push(buildExpansionFooter(input.refId, totalLines, totalChars))
      return sections.join('\n')
    }
  }

  const selectedSet = new Set<number>()
  for (let i = 0; i < Math.min(READ_HEAD_LINES, totalLines); i += 1) {
    selectedSet.add(i)
  }

  const middleStart = READ_HEAD_LINES
  const middleEnd = Math.max(middleStart, totalLines - READ_TAIL_LINES)
  const landmarks: number[] = []
  for (let i = middleStart; i < middleEnd; i += 1) {
    if (isTopLevelLandmark(lines[i] ?? '')) {
      landmarks.push(i)
    }
  }

  if (landmarks.length <= READ_MAX_LANDMARK_LINES) {
    for (const idx of landmarks) {
      selectedSet.add(idx)
    }
  } else {
    const stride = landmarks.length / READ_MAX_LANDMARK_LINES
    for (let k = 0; k < READ_MAX_LANDMARK_LINES; k += 1) {
      const pick = landmarks[Math.min(landmarks.length - 1, Math.floor(k * stride))]
      if (pick !== undefined) {
        selectedSet.add(pick)
      }
    }
  }

  for (let i = Math.max(0, totalLines - READ_TAIL_LINES); i < totalLines; i += 1) {
    selectedSet.add(i)
  }

  const ordered = Array.from(selectedSet).sort((a, b) => a - b)
  sections.push(...renderSelectedLineIndices(lines, ordered))
  sections.push(buildExpansionFooter(input.refId, totalLines, totalChars))
  return sections.join('\n')
}

/**
 * Build a language-agnostic structural summary ending with a lossless `[ACI-REF ...]` footer.
 */
export function buildStructuralSummary(input: StructuralSummaryInput): string {
  const totalChars = input.text.length
  const lines = totalChars === 0 ? [] : input.text.split('\n')
  const totalLines = lines.length

  const toolLower = input.toolName.trim().toLowerCase()
  const isTerminalLike =
    Boolean(input.command) ||
    input.exitCode !== undefined ||
    Boolean(input.isError) ||
    TERMINAL_TOOLS.has(toolLower)

  if (isTerminalLike) {
    return summarizeTerminalOutput(input, lines, totalLines, totalChars)
  }

  return summarizeStructuredReadOrSearch(input, lines, totalLines, totalChars)
}
