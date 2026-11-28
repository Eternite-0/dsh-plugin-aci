#!/usr/bin/env node
/**
 * `dsh-aci` — Built-in zero-dependency CLI helper for `dsh-plugin-aci`.
 *
 * Uses strictly Node.js built-in modules (`node:fs`, `node:os`, `node:path`, `node:util`).
 * Manages Web/Desktop profile default Agent Preset overrides (`cordis.patch.yml`),
 * inspects ACI configuration & content-addressed store telemetry, and cleans session artifacts.
 *
 * @module dsh-plugin-aci/cli
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parseArgs } from 'node:util'

/** Supported Agent Preset IDs for `dsh-aci use-preset`. */
export const VALID_PRESET_IDS = ['standard-aci', 'code-aci', 'standard', 'ptc'] as const

/** Union of valid Agent Preset IDs accepted by `dsh-aci use-preset`. */
export type SupportedPresetId = (typeof VALID_PRESET_IDS)[number]

/** Pluggable output streams so `runCli` is 100% pure and testable without mutating `process.stdout`. */
export interface CliIo {
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
}

/** Result returned by {@link usePresetCommand}. */
export interface UsePresetResult {
  readonly profile: string
  readonly dshHome: string
  readonly patchPath: string
  readonly preset: SupportedPresetId
  readonly previousPreset?: string
  readonly changed: boolean
}

/** Per-session artifact summary under `<dshHome>/aci-store/`. */
export interface SessionArtifactSummary {
  readonly sessionDir: string
  readonly sessionId: string
  readonly artifactCount: number
  readonly totalBytes: number
  readonly active: boolean
}

/** Structured status report returned by {@link inspectAciStatus}. */
export interface AciCliStatusReport {
  readonly dshHome: string
  readonly profile: string
  readonly patchPath: string
  readonly patchExists: boolean
  readonly configuredPreset?: string
  readonly effectiveDefaultPreset: string
  readonly bundleInstalledInProfile: boolean
  readonly storeDir: string
  readonly storeExists: boolean
  readonly sessions: readonly SessionArtifactSummary[]
  readonly totalSessions: number
  readonly activeSessions: number
  readonly closedSessions: number
  readonly totalArtifacts: number
  readonly totalBytes: number
}

/** Structured cleanup report returned by {@link cleanAciStore}. */
export interface AciCleanReport {
  readonly dshHome: string
  readonly storeDir: string
  readonly targetSession?: string
  readonly cleanedSessions: readonly string[]
  readonly skippedActiveSessions: readonly string[]
  readonly removedArtifacts: number
  readonly freedBytes: number
}

const DEFAULT_IO: CliIo = {
  stdout: (text: string) => {
    process.stdout.write(text)
  },
  stderr: (text: string) => {
    process.stderr.write(text)
  },
}

const PROFILE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/
const PRESET_REGISTRY_ENTRY_ID = 'agent-preset-registry'

/** Check whether a string is one of {@link VALID_PRESET_IDS}. */
export function isSupportedPresetId(value: string): value is SupportedPresetId {
  return (VALID_PRESET_IDS as readonly string[]).includes(value)
}

/** Expand leading `~`, `~/`, or `~\` against the OS home directory. */
export function expandTildePath(inputPath: string): string {
  if (inputPath === '~') return os.homedir()
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2))
  }
  return inputPath
}

/**
 * Resolve the DeepSeek Harness home directory (`--dsh-home` > `$DSH_HOME` > `~/.dsh`),
 * matching `@deepseek-ai/dsh-home-paths` precedence rules.
 */
export function resolveDshHomeDir(
  configured?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (configured !== undefined && configured.trim().length > 0) {
    return path.resolve(expandTildePath(configured.trim()))
  }
  const envHome = env.DSH_HOME
  if (envHome !== undefined && envHome.trim().length > 0) {
    return path.resolve(expandTildePath(envHome.trim()))
  }
  return path.resolve(path.join(os.homedir(), '.dsh'))
}

/** Validate a DSH profile name against path traversal or empty segments. */
export function validateProfileName(profile: string): string {
  const trimmed = profile.trim()
  if (
    trimmed.length === 0 ||
    trimmed === '.' ||
    trimmed === '..' ||
    !PROFILE_NAME_PATTERN.test(trimmed)
  ) {
    throw new Error(
      `Invalid profile name "${profile}". Expected a single safe directory name such as "web" or "desktop".`,
    )
  }
  return trimmed
}

/** Resolve `<dshHome>/profiles/<profile>/cordis.patch.yml`. */
export function resolveProfilePatchPath(dshHome: string, profile = 'web'): string {
  const safeProfile = validateProfileName(profile)
  return path.join(dshHome, 'profiles', safeProfile, 'cordis.patch.yml')
}

/** Resolve `<dshHome>/aci-store`. */
export function resolveAciStoreDir(dshHome: string): string {
  return path.join(dshHome, 'aci-store')
}

/** Sanitize a `SessionId` into the directory name convention used by `ReversibleContextStore`. */
export function sanitizeSessionDirName(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
}

/** Format byte counts into concise human-readable units. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return idx === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[idx]}`
}

function unquoteYamlScalar(raw: string): string {
  const withoutComment = stripInlineYamlComment(raw).trim()
  if (
    (withoutComment.startsWith("'") && withoutComment.endsWith("'") && withoutComment.length >= 2) ||
    (withoutComment.startsWith('"') && withoutComment.endsWith('"') && withoutComment.length >= 2)
  ) {
    return withoutComment.slice(1, -1)
  }
  return withoutComment
}

function stripInlineYamlComment(raw: string): string {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1] ?? ''))) {
      return raw.slice(0, i)
    }
  }
  return raw
}

interface TopLevelYamlSlice {
  readonly kind: 'preamble' | 'item'
  readonly lines: string[]
}

/**
 * Split a top-level YAML sequence document (`cordis.patch.yml`) into preamble/inter-item
 * comment blocks and top-level `- ...` sequence items.
 */
function parseTopLevelPatchSequence(rawContent: string): {
  readonly rootIndent: number
  readonly slices: TopLevelYamlSlice[]
} {
  const normalized = rawContent.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  // Detect empty or `[]` flow-empty patch files
  const meaningfulLines = lines.filter((line) => {
    const trimmed = line.trim()
    return trimmed.length > 0 && !trimmed.startsWith('#') && trimmed !== '---' && trimmed !== '...'
  })

  if (meaningfulLines.length === 0) {
    const keptComments = lines.filter((l) => l.trim() !== '---' && l.trim() !== '...')
    return {
      rootIndent: 0,
      slices: keptComments.length > 0 ? [{ kind: 'preamble', lines: keptComments }] : [],
    }
  }

  if (meaningfulLines.length === 1 && meaningfulLines[0]?.trim() === '[]') {
    const commentLines = lines.filter((line) => line.trim().startsWith('#'))
    return {
      rootIndent: 0,
      slices: commentLines.length > 0 ? [{ kind: 'preamble', lines: commentLines }] : [],
    }
  }

  // Find root sequence indentation from the first non-comment content line
  const firstContentLine = meaningfulLines[0] ?? ''
  const seqMatch = /^(\s*)-(?:\s|$)/.exec(firstContentLine)
  if (!seqMatch) {
    throw new Error(
      'Existing cordis.patch.yml must be a top-level YAML sequence of patch entries (lines starting with "- ").',
    )
  }
  const rootIndent = seqMatch[1].length
  const itemHeaderRegex = new RegExp(`^\\s{${rootIndent}}-(?:\\s|$)`)

  const slices: TopLevelYamlSlice[] = []
  let pendingPreamble: string[] = []
  let currentItem: string[] | null = null

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '---' || trimmed === '...') {
      continue
    }

    if (itemHeaderRegex.test(line)) {
      if (currentItem !== null) {
        slices.push({ kind: 'item', lines: currentItem })
      }
      if (pendingPreamble.length > 0) {
        slices.push({ kind: 'preamble', lines: pendingPreamble })
        pendingPreamble = []
      }
      currentItem = [line]
      continue
    }

    if (currentItem === null) {
      pendingPreamble.push(line)
      continue
    }

    // Root-level comment or blank line: hold tentatively so comments immediately preceding
    // the next top-level `- ` item stay attached as preamble rather than getting swallowed
    // if the previous item is replaced.
    const leadingSpaces = /^(\s*)/.exec(line)?.[1].length ?? 0
    if (trimmed === '' || (trimmed.startsWith('#') && leadingSpaces <= rootIndent)) {
      pendingPreamble.push(line)
      continue
    }

    if (leadingSpaces <= rootIndent && !trimmed.startsWith('#')) {
      throw new Error(
        `Unexpected unindented YAML line in cordis.patch.yml: "${line}". Expected sequence items at indent ${rootIndent}.`,
      )
    }

    if (pendingPreamble.length > 0) {
      currentItem.push(...pendingPreamble)
      pendingPreamble = []
    }
    currentItem.push(line)
  }

  if (currentItem !== null) {
    slices.push({ kind: 'item', lines: currentItem })
  }
  if (pendingPreamble.length > 0) {
    slices.push({ kind: 'preamble', lines: pendingPreamble })
  }

  return { rootIndent, slices }
}

/** Inspect whether a top-level YAML sequence item is an override for `- id: agent-preset-registry`. */
function extractTopLevelEntryId(itemLines: readonly string[], rootIndent: number): string | undefined {
  if (itemLines.length === 0) return undefined
  const first = itemLines[0] ?? ''
  const inlineMatch = new RegExp(
    `^\\s{${rootIndent}}-(\\s+)([A-Za-z0-9_-]+)\\s*:(.*)$`,
  ).exec(first)

  let keyIndent = rootIndent + 2
  if (inlineMatch) {
    keyIndent = rootIndent + 1 + inlineMatch[1].length
    if (inlineMatch[2] === 'id') {
      return unquoteYamlScalar(inlineMatch[3])
    }
  } else {
    // Bare `-` line; detect indent of first child mapping key
    for (let i = 1; i < itemLines.length; i += 1) {
      const child = itemLines[i] ?? ''
      const trimmed = child.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const m = /^(\s+)([A-Za-z0-9_-]+)\s*:(.*)$/.exec(child)
      if (m) {
        keyIndent = m[1].length
        break
      }
    }
  }

  const keyRegex = new RegExp(`^\\s{${keyIndent}}id\\s*:(.*)$`)
  for (let i = 1; i < itemLines.length; i += 1) {
    const m = keyRegex.exec(itemLines[i] ?? '')
    if (m) {
      return unquoteYamlScalar(m[1])
    }
  }
  return undefined
}

/**
 * Extract `selectedDefault` or `default` from `- id: agent-preset-registry` inside `cordis.patch.yml`,
 * matching `AgentPresetRegistry.defaultId` (`selectedDefault ?? default`).
 */
export function readConfiguredPresetFromPatchYaml(yamlContent: string | undefined): string | undefined {
  if (yamlContent === undefined || yamlContent.trim().length === 0) return undefined
  const { rootIndent, slices } = parseTopLevelPatchSequence(yamlContent)
  let resolved: string | undefined

  for (const slice of slices) {
    if (slice.kind !== 'item') continue
    if (extractTopLevelEntryId(slice.lines, rootIndent) !== PRESET_REGISTRY_ENTRY_ID) continue

    let inConfig = false
    let configIndent = -1
    let foundDefault: string | undefined
    let foundSelectedDefault: string | undefined

    for (let i = 0; i < slice.lines.length; i += 1) {
      const rawLine = slice.lines[i] ?? ''
      const trimmed = rawLine.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue

      const normalizedLine =
        i === 0
          ? rawLine.replace(new RegExp(`^(\\s{${rootIndent}})-(\\s)`), '$1 $2')
          : rawLine
      const indent = /^(\s*)/.exec(normalizedLine)?.[1].length ?? 0

      if (inConfig && indent <= configIndent) {
        inConfig = false
      }

      const keyVal = /^\s*([A-Za-z0-9_-]+)\s*:(.*)$/.exec(normalizedLine)
      if (!keyVal) continue
      const key = keyVal[1]
      const rest = keyVal[2]

      if (!inConfig && key === 'config' && stripInlineYamlComment(rest).trim() === '') {
        inConfig = true
        configIndent = indent
        continue
      }

      if (inConfig && indent > configIndent) {
        const val = unquoteYamlScalar(rest)
        if (val.length > 0) {
          if (key === 'default') foundDefault = val
          if (key === 'selectedDefault') foundSelectedDefault = val
        }
      }
    }

    const candidate = foundSelectedDefault ?? foundDefault
    if (candidate !== undefined) {
      resolved = candidate
    }
  }

  return resolved
}

function renderPresetRegistryItemLines(rootIndent: number, presetId: SupportedPresetId): string[] {
  const pad = ' '.repeat(rootIndent)
  return [
    `${pad}- id: ${PRESET_REGISTRY_ENTRY_ID}`,
    `${pad}  config:`,
    `${pad}    default: ${presetId}`,
  ]
}

/**
 * Pure, idempotent updater for `<dshHome>/profiles/<profile>/cordis.patch.yml`.
 * Replaces any existing top-level `- id: agent-preset-registry` entry in place (deduplicating repeats)
 * or appends a new entry while preserving all sibling entries and comments.
 */
export function upsertAgentPresetPatchYaml(
  existingYaml: string | undefined,
  presetId: SupportedPresetId,
): string {
  if (!isSupportedPresetId(presetId)) {
    throw new Error(
      `Unsupported preset "${String(presetId)}". Expected one of: ${VALID_PRESET_IDS.join(', ')}.`,
    )
  }

  const { rootIndent, slices } =
    existingYaml !== undefined && existingYaml.trim().length > 0
      ? parseTopLevelPatchSequence(existingYaml)
      : { rootIndent: 0, slices: [] as TopLevelYamlSlice[] }

  const replacementLines = renderPresetRegistryItemLines(rootIndent, presetId)
  const outputLines: string[] = []
  let replaced = false

  for (const slice of slices) {
    if (slice.kind === 'preamble') {
      outputLines.push(...slice.lines)
      continue
    }
    const entryId = extractTopLevelEntryId(slice.lines, rootIndent)
    if (entryId === PRESET_REGISTRY_ENTRY_ID) {
      if (!replaced) {
        outputLines.push(...replacementLines)
        replaced = true
      }
      continue
    }
    outputLines.push(...slice.lines)
  }

  if (!replaced) {
    // Separate from prior content with one blank line if previous line is non-empty and not a comment
    if (outputLines.length > 0) {
      const last = outputLines[outputLines.length - 1]?.trim() ?? ''
      if (last !== '' && !last.startsWith('#')) {
        outputLines.push('')
      }
    }
    outputLines.push(...replacementLines)
  }

  // Trim trailing blank lines and terminate with a single '\n'
  while (outputLines.length > 0 && outputLines[outputLines.length - 1]?.trim() === '') {
    outputLines.pop()
  }
  return `${outputLines.join('\n')}\n`
}

async function writeTextAtomically(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath)
  await fs.promises.mkdir(dir, { recursive: true })
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.tmp`,
  )
  await fs.promises.writeFile(tmpPath, content, 'utf8')
  try {
    await fs.promises.rename(tmpPath, targetPath)
  } catch {
    await fs.promises.writeFile(targetPath, content, 'utf8')
    await fs.promises.rm(tmpPath, { force: true })
  }
}

/** Execute `use-preset` programmatically against a profile directory. */
export async function usePresetCommand(options: {
  readonly preset: SupportedPresetId
  readonly profile?: string
  readonly dshHome?: string
}): Promise<UsePresetResult> {
  if (!isSupportedPresetId(options.preset)) {
    throw new Error(
      `Invalid preset "${String(options.preset)}". Valid presets: ${VALID_PRESET_IDS.join(', ')}.`,
    )
  }
  const profile = validateProfileName(options.profile ?? 'web')
  const dshHome = resolveDshHomeDir(options.dshHome)
  const patchPath = resolveProfilePatchPath(dshHome, profile)

  let existingYaml: string | undefined
  try {
    existingYaml = await fs.promises.readFile(patchPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  const previousPreset = readConfiguredPresetFromPatchYaml(existingYaml)
  const nextYaml = upsertAgentPresetPatchYaml(existingYaml, options.preset)
  const normalizedPrev = existingYaml?.replace(/\r\n/g, '\n')
  const changed = normalizedPrev !== nextYaml

  if (changed || existingYaml === undefined) {
    await writeTextAtomically(patchPath, nextYaml)
  }

  return {
    profile,
    dshHome,
    patchPath,
    preset: options.preset,
    ...(previousPreset !== undefined ? { previousPreset } : {}),
    changed,
  }
}

async function detectActiveSessionIds(dshHome: string): Promise<Set<string>> {
  const active = new Set<string>()
  const envSession = process.env.DSH_SESSION_ID?.trim()
  if (envSession) {
    active.add(envSession)
    active.add(sanitizeSessionDirName(envSession))
  }

  const sessionsDir = path.join(dshHome, 'sessions')
  try {
    const entries = await fs.promises.readdir(sessionsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.endsWith('.lock')) {
        const base = entry.name.slice(0, -'.lock'.length)
        if (base.length > 0) {
          active.add(base)
          active.add(sanitizeSessionDirName(base))
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  return active
}

async function scanSessionDirectory(
  sessionPath: string,
  sessionDirName: string,
  activeSet: ReadonlySet<string>,
): Promise<SessionArtifactSummary> {
  const entries = await fs.promises.readdir(sessionPath, { withFileTypes: true })
  let artifactCount = 0
  let totalBytes = 0
  let hasInFlightLock = activeSet.has(sessionDirName)
  let detectedSessionId = sessionDirName

  for (const entry of entries) {
    const fullPath = path.join(sessionPath, entry.name)
    if (
      entry.name === '.lock' ||
      entry.name === 'active.lock' ||
      entry.name.endsWith('.lock') ||
      entry.name.endsWith('.tmp')
    ) {
      hasInFlightLock = true
      continue
    }

    if (!entry.isFile()) continue
    const stat = await fs.promises.stat(fullPath)
    artifactCount += 1
    totalBytes += stat.size

    if (detectedSessionId === sessionDirName && entry.name.endsWith('.json') && stat.size <= 524_288) {
      try {
        const raw = JSON.parse(await fs.promises.readFile(fullPath, 'utf8')) as {
          sessionId?: unknown
        }
        if (typeof raw?.sessionId === 'string' && raw.sessionId.trim().length > 0) {
          detectedSessionId = raw.sessionId
          if (activeSet.has(detectedSessionId)) {
            hasInFlightLock = true
          }
        }
      } catch {
        // Ignore non-JSON or partially written blobs when inferring original sessionId
      }
    }
  }

  return {
    sessionDir: sessionDirName,
    sessionId: detectedSessionId,
    artifactCount,
    totalBytes,
    active: hasInFlightLock,
  }
}

async function checkBundleInstalledInProfile(dshHome: string, profile: string): Promise<boolean> {
  const pkgPath = path.join(dshHome, 'profiles', profile, 'package.json')
  try {
    const raw = JSON.parse(await fs.promises.readFile(pkgPath, 'utf8')) as {
      dependencies?: Record<string, unknown>
      dsh?: { profile?: { bundles?: unknown } }
    }
    if (raw.dependencies && Object.hasOwn(raw.dependencies, 'dsh-plugin-aci')) {
      return true
    }
    const bundles = raw.dsh?.profile?.bundles
    if (Array.isArray(bundles) && bundles.includes('dsh-plugin-aci')) {
      return true
    }
  } catch {
    // Missing or unreadable profile package.json simply reports false
  }
  return false
}

/** Inspect profile preset status and `<dshHome>/aci-store/` artifact usage. */
export async function inspectAciStatus(options?: {
  readonly profile?: string
  readonly dshHome?: string
}): Promise<AciCliStatusReport> {
  const profile = validateProfileName(options?.profile ?? 'web')
  const dshHome = resolveDshHomeDir(options?.dshHome)
  const patchPath = resolveProfilePatchPath(dshHome, profile)
  const storeDir = resolveAciStoreDir(dshHome)

  let patchExists = false
  let configuredPreset: string | undefined
  try {
    const yaml = await fs.promises.readFile(patchPath, 'utf8')
    patchExists = true
    configuredPreset = readConfiguredPresetFromPatchYaml(yaml)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  const bundleInstalledInProfile = await checkBundleInstalledInProfile(dshHome, profile)
  const activeSet = await detectActiveSessionIds(dshHome)

  let storeExists = false
  const sessions: SessionArtifactSummary[] = []

  try {
    const entries = await fs.promises.readdir(storeDir, { withFileTypes: true })
    storeExists = true
    let rootArtifactCount = 0
    let rootBytes = 0

    for (const entry of entries) {
      const fullPath = path.join(storeDir, entry.name)
      if (entry.isDirectory()) {
        sessions.push(await scanSessionDirectory(fullPath, entry.name, activeSet))
      } else if (
        entry.isFile() &&
        !entry.name.endsWith('.tmp') &&
        !entry.name.endsWith('.lock')
      ) {
        const stat = await fs.promises.stat(fullPath)
        rootArtifactCount += 1
        rootBytes += stat.size
      }
    }

    if (rootArtifactCount > 0) {
      sessions.push({
        sessionDir: '.',
        sessionId: '(root)',
        artifactCount: rootArtifactCount,
        totalBytes: rootBytes,
        active: false,
      })
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId))

  const totalSessions = sessions.length
  const activeSessions = sessions.filter((s) => s.active).length
  const closedSessions = totalSessions - activeSessions
  const totalArtifacts = sessions.reduce((sum, s) => sum + s.artifactCount, 0)
  const totalBytes = sessions.reduce((sum, s) => sum + s.totalBytes, 0)

  return {
    dshHome,
    profile,
    patchPath,
    patchExists,
    ...(configuredPreset !== undefined ? { configuredPreset } : {}),
    effectiveDefaultPreset: configuredPreset ?? 'standard',
    bundleInstalledInProfile,
    storeDir,
    storeExists,
    sessions,
    totalSessions,
    activeSessions,
    closedSessions,
    totalArtifacts,
    totalBytes,
  }
}

/** Clean reversible context artifacts for a specific session or all closed sessions. */
export async function cleanAciStore(options?: {
  readonly session?: string
  readonly dshHome?: string
}): Promise<AciCleanReport> {
  const dshHome = resolveDshHomeDir(options?.dshHome)
  const storeDir = resolveAciStoreDir(dshHome)
  const rawSession = options?.session
  let targetSession: string | undefined

  if (rawSession !== undefined) {
    const trimmed = rawSession.trim()
    if (trimmed.length === 0 || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
      throw new Error(`Invalid session id "${rawSession}".`)
    }
    targetSession = trimmed
  }

  const cleanedSessions: string[] = []
  const skippedActiveSessions: string[] = []
  let removedArtifacts = 0
  let freedBytes = 0

  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(storeDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        dshHome,
        storeDir,
        ...(targetSession !== undefined ? { targetSession } : {}),
        cleanedSessions,
        skippedActiveSessions,
        removedArtifacts: 0,
        freedBytes: 0,
      }
    }
    throw err
  }

  const activeSet = await detectActiveSessionIds(dshHome)
  const sanitizedTarget =
    targetSession !== undefined ? sanitizeSessionDirName(targetSession) : undefined

  for (const entry of entries) {
    const fullPath = path.join(storeDir, entry.name)

    if (entry.isDirectory()) {
      const summary = await scanSessionDirectory(fullPath, entry.name, activeSet)

      if (targetSession !== undefined) {
        const matchesTarget =
          entry.name === targetSession ||
          entry.name === sanitizedTarget ||
          summary.sessionId === targetSession
        if (!matchesTarget) continue

        if (summary.active) {
          skippedActiveSessions.push(summary.sessionId)
          continue
        }
        await fs.promises.rm(fullPath, { recursive: true, force: true })
        cleanedSessions.push(summary.sessionId)
        removedArtifacts += summary.artifactCount
        freedBytes += summary.totalBytes
      } else {
        if (summary.active) {
          skippedActiveSessions.push(summary.sessionId)
          continue
        }
        await fs.promises.rm(fullPath, { recursive: true, force: true })
        cleanedSessions.push(summary.sessionId)
        removedArtifacts += summary.artifactCount
        freedBytes += summary.totalBytes
      }
    } else if (
      targetSession === undefined &&
      entry.isFile() &&
      !entry.name.endsWith('.tmp') &&
      !entry.name.endsWith('.lock')
    ) {
      const stat = await fs.promises.stat(fullPath)
      await fs.promises.rm(fullPath, { force: true })
      removedArtifacts += 1
      freedBytes += stat.size
    }
  }

  return {
    dshHome,
    storeDir,
    ...(targetSession !== undefined ? { targetSession } : {}),
    cleanedSessions,
    skippedActiveSessions,
    removedArtifacts,
    freedBytes,
  }
}

/** Render CLI usage instructions. */
export function formatHelpText(): string {
  return [
    'dsh-aci — Adaptive Context Intelligence CLI helper for DeepSeek Harness',
    '',
    'Usage:',
    '  dsh-aci use-preset <standard-aci|code-aci|standard|ptc> [--profile <name>] [--dsh-home <dir>]',
    '  dsh-aci status [--profile <name>] [--dsh-home <dir>]',
    '  dsh-aci clean [--session <sessionId>] [--dsh-home <dir>]',
    '  dsh-aci --help | -h',
    '',
    'Commands:',
    '  use-preset   Idempotently set agent-preset-registry config.default in',
    '               <dshHome>/profiles/<profile>/cordis.patch.yml (default profile: web).',
    '  status       Show profile preset configuration and summarize reversible artifacts',
    '               stored under <dshHome>/aci-store/.',
    '  clean        Safely remove reversible context artifacts for --session <sessionId>',
    '               or all closed sessions under <dshHome>/aci-store/.',
    '',
    'Options:',
    '  --profile, -p <name>    Target DSH profile directory name (default: "web")',
    '  --session, -s <id>      Target SessionId for "clean"',
    '  --dsh-home <dir>        Override DeepSeek Harness home (default: $DSH_HOME or ~/.dsh)',
    '  --help, -h              Show this help message',
    '',
    'Examples:',
    '  npx dsh-aci use-preset standard-aci --profile web',
    '  npx dsh-aci use-preset code-aci --profile web',
    '  npx dsh-aci status --profile web',
    '  npx dsh-aci clean',
    '',
  ].join('\n')
}

/** Execute the `dsh-aci` CLI with custom `argv` and optional `io` sinks. Returns exit code (`0` or `1`). */
export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        help: { type: 'boolean', short: 'h' },
        profile: { type: 'string', short: 'p' },
        'dsh-home': { type: 'string' },
        session: { type: 'string', short: 's' },
      },
      allowPositionals: true,
      strict: true,
    })
  } catch (err) {
    io.stderr(`dsh-aci: ${err instanceof Error ? err.message : String(err)}\n`)
    io.stderr('Run "dsh-aci --help" for usage instructions.\n')
    return 1
  }

  const { values, positionals } = parsed
  if (values.help || positionals.length === 0 || positionals[0] === 'help') {
    io.stdout(formatHelpText())
    return 0
  }

  const subcommand = positionals[0]
  const profileOpt = typeof values.profile === 'string' ? values.profile : 'web'
  const dshHomeOpt = typeof values['dsh-home'] === 'string' ? values['dsh-home'] : undefined
  const sessionOpt = typeof values.session === 'string' ? values.session : undefined

  try {
    switch (subcommand) {
      case 'use-preset': {
        const requestedPreset = positionals[1]
        if (!requestedPreset) {
          io.stderr(
            `dsh-aci: missing preset argument. Expected one of: ${VALID_PRESET_IDS.join(', ')}.\n`,
          )
          return 1
        }
        if (!isSupportedPresetId(requestedPreset)) {
          io.stderr(
            `dsh-aci: unsupported preset "${requestedPreset}". Valid presets: ${VALID_PRESET_IDS.join(', ')}.\n`,
          )
          return 1
        }

        const result = await usePresetCommand({
          preset: requestedPreset,
          profile: profileOpt,
          dshHome: dshHomeOpt,
        })

        const rollbackTarget = result.preset === 'code-aci' ? 'ptc' : 'standard'
        const dshHomeFlag =
          dshHomeOpt !== undefined ? ` --dsh-home ${JSON.stringify(dshHomeOpt)}` : ''

        io.stdout(
          [
            `[dsh-aci] Default preset for profile "${result.profile}" set to "${result.preset}"${
              result.changed ? '' : ' (already up to date)'
            }.`,
            `  Patch file: ${result.patchPath}`,
            ...(result.previousPreset !== undefined && result.previousPreset !== result.preset
              ? [`  Previous:   ${result.previousPreset}`]
              : []),
            `  Note:       New sessions in the "${result.profile}" profile will automatically use "${result.preset}".`,
            ...(result.preset === 'standard-aci' || result.preset === 'code-aci'
              ? [
                  `  Rollback:   npx dsh-aci use-preset ${rollbackTarget} --profile ${result.profile}${dshHomeFlag}`,
                ]
              : []),
            '',
          ].join('\n'),
        )
        return 0
      }

      case 'status': {
        const status = await inspectAciStatus({
          profile: profileOpt,
          dshHome: dshHomeOpt,
        })

        const lines: string[] = [
          '[dsh-aci] Adaptive Context Intelligence Status',
          `  DSH Home:          ${status.dshHome}`,
          `  Profile:           ${status.profile}`,
          `  Profile Patch:     ${status.patchPath} (${status.patchExists ? 'present' : 'not created yet'})`,
          `  Configured Preset: ${
            status.configuredPreset !== undefined
              ? status.configuredPreset
              : `unset (defaults to "${status.effectiveDefaultPreset}")`
          }`,
          `  Profile Bundle:    ${
            status.bundleInstalledInProfile
              ? 'dsh-plugin-aci registered in profile package.json'
              : 'not listed in profile package.json (may be global/local)'
          }`,
          `  ACI Store Dir:     ${status.storeDir} (${status.storeExists ? 'present' : 'empty'})`,
          `  Stored Sessions:   ${status.totalSessions} total (${status.closedSessions} closed, ${status.activeSessions} active)`,
          `  Stored Artifacts:  ${status.totalArtifacts} (${formatBytes(status.totalBytes)} / ${status.totalBytes} bytes)`,
        ]

        if (status.sessions.length > 0) {
          lines.push('  Session Breakdown:')
          for (const s of status.sessions) {
            lines.push(
              `    - ${s.sessionId}: ${s.artifactCount} artifact(s), ${formatBytes(s.totalBytes)} (${s.totalBytes} bytes)${
                s.active ? ' [active]' : ''
              }`,
            )
          }
        }
        lines.push('')
        io.stdout(lines.join('\n'))
        return 0
      }

      case 'clean': {
        const report = await cleanAciStore({
          session: sessionOpt,
          dshHome: dshHomeOpt,
        })

        const scopeLabel =
          report.targetSession !== undefined
            ? `session "${report.targetSession}"`
            : 'closed sessions'

        const lines: string[] = [
          `[dsh-aci] Cleaned reversible store (${scopeLabel})`,
          `  Store Dir:         ${report.storeDir}`,
          `  Sessions Removed:  ${report.cleanedSessions.length}`,
          `  Artifacts Removed: ${report.removedArtifacts}`,
          `  Bytes Freed:       ${formatBytes(report.freedBytes)} (${report.freedBytes} bytes)`,
        ]
        if (report.skippedActiveSessions.length > 0) {
          lines.push(`  Skipped Active:    ${report.skippedActiveSessions.join(', ')}`)
        }
        lines.push('')
        io.stdout(lines.join('\n'))
        return 0
      }

      default: {
        io.stderr(
          `dsh-aci: unknown command "${subcommand}". Expected "use-preset", "status", or "clean".\n`,
        )
        io.stderr('Run "dsh-aci --help" for usage instructions.\n')
        return 1
      }
    }
  } catch (err) {
    io.stderr(`dsh-aci: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

function fileUrlToLocalPath(metaUrl: string): string {
  const parsed = new URL(metaUrl)
  if (parsed.protocol !== 'file:') return ''
  const rawPathname = decodeURIComponent(parsed.pathname)
  if (process.platform === 'win32') {
    const winPath = rawPathname.replace(/^\/([A-Za-z]:)/, '$1')
    return path.resolve(winPath)
  }
  return path.resolve(rawPathname)
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath)
  } catch {
    return path.resolve(targetPath)
  }
}

/**
 * Determine whether this module is being executed directly as the Node CLI entry script
 * (as opposed to being imported inside Vitest or another host module).
 */
export function isDirectCliExecution(
  metaUrl = import.meta.url,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (!argv1 || argv1.trim().length === 0) return false
  try {
    const selfPath = safeRealpath(fileUrlToLocalPath(metaUrl))
    const entryPath = safeRealpath(path.resolve(argv1))
    if (selfPath.length === 0) return false
    if (process.platform === 'win32') {
      return selfPath.toLowerCase() === entryPath.toLowerCase()
    }
    return selfPath === entryPath
  } catch {
    return false
  }
}

if (isDirectCliExecution(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (err: unknown) => {
      process.stderr.write(`dsh-aci: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 1
    },
  )
}
