/**
 * `tools/post-execute` 3-argument waterfall Admission Gate (Rule 1 `DUPLICATE` +
 * Rule 2 Online Re-Query Expected Inequality) for `dsh-plugin-aci`.
 *
 * Strictly preserves `result.value` for PTC (`run_code`) callers by replacing ONLY
 * `decision.content` when folding, and isolates all internal errors so upstream
 * tool results are never lost or double-dispatched.
 *
 * @module dsh-plugin-aci/admission-gate
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'

import { AciCompactionEngine } from './compaction-engine.js'
import { isAciPresetId } from './presets.js'
import { SessionStateManager } from './state.js'
import { computeSha256Hex } from './store.js'
import { buildStructuralSummary, estimateTextTokens } from './summarizer.js'
import type { AciHostRuntime, ArtifactKind } from './types.js'

const SKIPPED_ACI_TOOLS = new Set(['aci_expand', 'aci_status', 'aci_pin'])

const MUTATING_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'patch',
  'multi_edit',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'move_file',
  'rename_file',
  'notebook_edit',
])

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
])

const NORMAL_REQUERY_RISK = 0.25
const BASELINE_WINDOW_FRACTION = 0.08

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const pairs: string[] = []
  for (const key of keys) {
    const val = record[key]
    if (val === undefined) continue
    pairs.push(`${JSON.stringify(key)}:${canonicalJsonStringify(val)}`)
  }
  return `{${pairs.join(',')}}`
}

function classifyToolRole(toolName: string): 'mutating' | 'terminal' | 'readonly' {
  const lower = toolName.trim().toLowerCase()
  if (MUTATING_TOOLS.has(lower)) return 'mutating'
  if (
    lower.startsWith('write_') ||
    lower.startsWith('edit_') ||
    lower.startsWith('delete_') ||
    lower.startsWith('move_') ||
    lower.endsWith('_write') ||
    lower.endsWith('_edit') ||
    lower.endsWith('_patch')
  ) {
    return 'mutating'
  }
  if (TERMINAL_TOOLS.has(lower)) return 'terminal'
  return 'readonly'
}

interface ExtractedCallMetadata {
  readonly filePath?: string
  readonly command?: string
  readonly offset?: number
  readonly limit?: number
  readonly exitCode?: number
}

function extractCallMetadata(
  args: unknown,
  result: Readonly<ToolExecutionResult>,
): ExtractedCallMetadata {
  let filePath: string | undefined
  let command: string | undefined
  let offset: number | undefined
  let limit: number | undefined

  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const obj = args as Record<string, unknown>
    const rawPath = obj.path ?? obj.filePath ?? obj.file_path ?? obj.target ?? obj.uri
    if (typeof rawPath === 'string' && rawPath.trim().length > 0) {
      filePath = rawPath.trim()
    }
    const rawCmd = obj.command ?? obj.cmd ?? obj.script
    if (typeof rawCmd === 'string' && rawCmd.trim().length > 0) {
      command = rawCmd.trim()
    }
    const rawOffset = obj.offset ?? obj.startLine ?? obj.start_line
    if (typeof rawOffset === 'number' && Number.isFinite(rawOffset)) {
      offset = Math.floor(rawOffset)
    }
    const rawLimit = obj.limit ?? obj.maxLines ?? obj.max_lines
    if (typeof rawLimit === 'number' && Number.isFinite(rawLimit)) {
      limit = Math.floor(rawLimit)
    }
  }

  let exitCode: number | undefined
  if (!result.isError && result.value && typeof result.value === 'object' && !Array.isArray(result.value)) {
    const valObj = result.value as Record<string, unknown>
    const rawCode = valObj.exitCode ?? valObj.exit_code ?? valObj.code ?? valObj.status
    if (typeof rawCode === 'number' && Number.isFinite(rawCode)) {
      exitCode = Math.trunc(rawCode)
    }
  }
  if (exitCode === undefined && result.meta && typeof result.meta === 'object' && !Array.isArray(result.meta)) {
    const metaObj = result.meta as Record<string, unknown>
    const rawMetaCode = metaObj.exitCode ?? metaObj.exit_code
    if (typeof rawMetaCode === 'number' && Number.isFinite(rawMetaCode)) {
      exitCode = Math.trunc(rawMetaCode)
    }
  }

  return {
    ...(filePath !== undefined ? { filePath } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  }
}

function estimateSurfaceCharsFallback(session: Session): number {
  try {
    const messages = session.deriveMessages()
    let chars = 0
    for (const msg of messages) {
      for (const block of msg.content) {
        if (block.type === 'text' || block.type === 'reasoning') {
          chars += block.text.length
        } else if (block.type === 'tool-call') {
          chars += block.name.length + block.arguments.length
        }
      }
    }
    return Math.ceil(chars / 4)
  } catch {
    return 0
  }
}

/**
 * Create the 3-parameter `tools/post-execute` waterfall listener (`listener.length === 3`).
 */
export function createPostExecuteListener(
  ctx: Context,
  getRuntime: () => AciHostRuntime,
): (
  exec: ToolExecution,
  result: Readonly<ToolExecutionResult>,
  next: () => Promise<PostToolDecision>,
) => Promise<PostToolDecision> {
  const modelWindowCache = new Map<string, number>()

  const resolveContextWindow = async (
    exec: ToolExecution,
    session: Session | undefined,
    defaultWindow: number,
    knownStateWindow?: number,
  ): Promise<number> => {
    const reqCtx = session?.requestContext()
    const reqHeader = session?.requestHeader()
    const agentSelection = exec.agent?.model?.current?.()

    const provider =
      reqCtx?.provider ||
      reqHeader?.config.provider ||
      agentSelection?.provider ||
      exec.agent?.options?.provider ||
      ''
    const model =
      reqCtx?.model ||
      reqHeader?.config.model ||
      agentSelection?.model ||
      exec.agent?.options?.model ||
      ''

    if (provider && model) {
      const routeKey = `${provider}:${model}`
      const cached = modelWindowCache.get(routeKey)
      if (cached !== undefined) {
        return cached
      }
      const llm = ctx.get('llm')
      if (llm && typeof llm.resolveModelInfo === 'function') {
        try {
          const info = await llm.resolveModelInfo(provider, model, exec.signal)
          const probed = info?.context?.contextWindow
          if (typeof probed === 'number' && Number.isFinite(probed) && probed > 0) {
            const normalized = Math.floor(probed)
            modelWindowCache.set(routeKey, normalized)
            return normalized
          }
        } catch {
          // Fall through to session/tokenMeter/default contextWindow.
        }
      }
    }

    if (typeof reqCtx?.contextWindow === 'number' && reqCtx.contextWindow > 0) {
      return Math.floor(reqCtx.contextWindow)
    }

    if (session) {
      const tokenMeter = ctx.get('tokenMeter')
      if (tokenMeter && typeof tokenMeter.contextPressure === 'function') {
        try {
          const pressure = tokenMeter.contextPressure(session)
          if (typeof pressure?.contextWindow === 'number' && pressure.contextWindow > 0) {
            return Math.floor(pressure.contextWindow)
          }
        } catch {
          // Ignore tokenMeter lookup errors
        }
      }
    }

    if (typeof knownStateWindow === 'number' && knownStateWindow > 0) {
      return Math.floor(knownStateWindow)
    }

    return defaultWindow
  }

  return async function aciPostExecuteListener(
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> {
    const decision = await next()

    try {
      // Another middleware owns an explicit replacement; never summarize a summary.
      if (decision.kind === 'block' || decision.content !== undefined) {
        return decision
      }

      if (SKIPPED_ACI_TOOLS.has(exec.name)) {
        return decision
      }

      const runtime = getRuntime()
      // Built-in presets keep their own native request surface. Explicit mode
      // 'governance' remains available for users who choose to compose both layers.
      const agentCtx = exec.agent?.ctx
      const preset = agentCtx === undefined ? undefined : ctx.get('agentPresets')?.composedPreset(agentCtx)
      if (runtime.config.mode === 'auto') {
        if (preset !== undefined && !isAciPresetId(preset)) return decision
        if (preset === undefined) {
          const engine = agentCtx?.get('compaction') ?? ctx.get('compaction')
          if (engine !== undefined && !(engine instanceof AciCompactionEngine)) return decision
        }
      }
      const session = exec.agent?.session
      const sessionId = session?.id ?? exec.agent?.id ?? SessionId('aci-default-session')
      const govState = runtime.state.getOrCreate(sessionId)

      const activeBlocks = result.content

      if (activeBlocks.length === 0 || activeBlocks.some((block) => block.type !== 'text')) {
        return decision
      }

      const rawText = activeBlocks
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n')

      const toolRole = classifyToolRole(exec.name)
      const callMeta = extractCallMetadata(exec.arguments, result)
      const isNonZeroExit = callMeta.exitCode !== undefined && callMeta.exitCode !== 0
      const isErrorOrNonZeroExit = Boolean(result.isError) || isNonZeroExit

      const redactedText = runtime.store.redactSecrets(rawText)
      const sha256 = computeSha256Hex(redactedText)
      const refId = `artifact://${sha256}`
      const origTokens = estimateTextTokens(redactedText)

      if (toolRole === 'mutating') {
        if (!result.isError && callMeta.filePath) {
          runtime.state.recordFileMutation(sessionId, callMeta.filePath, govState.stepCount)
        }
      } else if (toolRole === 'terminal') {
        runtime.state.recordCommandRun(sessionId, {
          turn: govState.currentTurn,
          step: govState.stepCount,
          toolName: exec.name,
          callId: exec.callId,
          command: callMeta.command ?? exec.name,
          ...(callMeta.exitCode !== undefined ? { exitCode: callMeta.exitCode } : {}),
          isError: isErrorOrNonZeroExit,
          contentHash: sha256,
          charCount: redactedText.length,
          estimatedTokens: origTokens,
          refId,
          timestamp: Date.now(),
        })
        if (!isErrorOrNonZeroExit) {
          runtime.state.markFilesVerified(sessionId)
          runtime.state.recordErrorSeq(sessionId, null)
        }
      }

      // ---------------------------------------------------------------------
      // Rule 1: Exact Read-Only Deduplication (`DUPLICATE`)
      // ---------------------------------------------------------------------
      if (toolRole === 'readonly' && !result.isError) {
        const canonicalArgsJson = canonicalJsonStringify(exec.arguments)
        const dedupKey = `${exec.name}:${canonicalArgsJson}:${sha256}`

        if (redactedText.length > runtime.config.duplicateMinChars) {
          const existing = govState.activeDedupMap.get(dedupKey)
          const visibleOnSurface =
            existing !== undefined &&
            (existing.firstSeenSeq === undefined ||
              (session ? session.surface.nodes.includes(existing.firstSeenSeq) : true))

          if (visibleOnSurface && existing) {
            const artifactKind: ArtifactKind = callMeta.filePath ? 'file-read' : 'tool-result'
            await runtime.store.put({
              sessionId,
              kind: artifactKind,
              content: redactedText,
              estimatedTokens: origTokens,
              toolName: exec.name,
              toolCallId: exec.callId,
              ...(callMeta.filePath !== undefined ? { filePath: callMeta.filePath } : {}),
            })

            existing.hitCount += 1
            const dupNotice = `[ACI-REF artifact://${sha256} | DUPLICATE unchanged | call aci_expand to view]`
            const dupTokens = estimateTextTokens(dupNotice)
            govState.ledger.dedupHits += 1
            govState.ledger.dedupTokensSaved += Math.max(0, origTokens - dupTokens)

            return {
              kind: 'accept',
              content: [{ type: 'text', text: dupNotice }],
              ...(decision.additionalContexts !== undefined
                ? { additionalContexts: decision.additionalContexts }
                : {}),
            }
          }

          govState.activeDedupMap.set(dedupKey, {
            contentHash: sha256,
            refId,
            firstSeenStep: govState.stepCount,
            firstSeenSeq: undefined,
            toolName: exec.name,
            ...(callMeta.filePath !== undefined ? { targetKey: callMeta.filePath } : {}),
            charCount: redactedText.length,
            estimatedTokens: origTokens,
            hitCount: 0,
          })

          if (runtime.state instanceof SessionStateManager) {
            runtime.state.registerDedupCall(sessionId, exec.callId, dedupKey)
          }
        }

        const readTargetKey = callMeta.filePath ?? `${exec.name}:${canonicalArgsJson}`
        runtime.state.recordFileRead(sessionId, {
          turn: govState.currentTurn,
          step: govState.stepCount,
          toolName: exec.name,
          callId: exec.callId,
          targetKey: readTargetKey,
          contentHash: sha256,
          ...(callMeta.offset !== undefined ? { offset: callMeta.offset } : {}),
          ...(callMeta.limit !== undefined ? { limit: callMeta.limit } : {}),
          charCount: redactedText.length,
          estimatedTokens: origTokens,
          refId,
          timestamp: Date.now(),
        })
      }

      // ---------------------------------------------------------------------
      // Rule 2: Online Re-Query Expected Inequality
      // ---------------------------------------------------------------------
      if (isErrorOrNonZeroExit || /\[ACI-REF artifact:\/\//.test(rawText)) return decision

      const estHorizon = runtime.state.estimateHorizon(sessionId)

      let pressureTokens = 0
      const tokenMeter = ctx.get('tokenMeter')
      if (session && tokenMeter && typeof tokenMeter.measure === 'function') {
        try {
          pressureTokens = tokenMeter.measure(session).totalTokens
        } catch {
          pressureTokens = estimateSurfaceCharsFallback(session)
        }
      } else if (session) {
        pressureTokens = estimateSurfaceCharsFallback(session)
      } else {
        pressureTokens = govState.lastPressureTokens ?? 0
      }

      const contextWindow = await resolveContextWindow(
        exec,
        session,
        runtime.config.defaultContextWindow,
        govState.contextWindow,
      )

      govState.contextWindow = contextWindow
      govState.lastPressureTokens = pressureTokens

      const summaryText = buildStructuralSummary({
        text: redactedText,
        refId,
        toolName: exec.name,
        isError: isErrorOrNonZeroExit,
        ...(callMeta.exitCode !== undefined ? { exitCode: callMeta.exitCode } : {}),
        ...(callMeta.filePath !== undefined ? { filePath: callMeta.filePath } : {}),
        ...(callMeta.command !== undefined ? { command: callMeta.command } : {}),
      })

      const summaryTokens = estimateTextTokens(summaryText)
      const deltaTokens = Math.max(0, origTokens - summaryTokens)
      const requeryRisk = NORMAL_REQUERY_RISK
      const baselineTokens = Math.max(pressureTokens, Math.floor(contextWindow * BASELINE_WINDOW_FRACTION))

      if (deltaTokens > 0 && estHorizon * deltaTokens > requeryRisk * baselineTokens) {
        const artifactKind: ArtifactKind =
          toolRole === 'terminal' || callMeta.command !== undefined
            ? 'command-output'
            : callMeta.filePath !== undefined
              ? 'file-read'
              : 'tool-result'

        await runtime.store.put({
          sessionId,
          kind: artifactKind,
          content: redactedText,
          estimatedTokens: origTokens,
          toolName: exec.name,
          toolCallId: exec.callId,
          ...(callMeta.filePath !== undefined ? { filePath: callMeta.filePath } : {}),
          ...(callMeta.command !== undefined ? { command: callMeta.command } : {}),
          ...(callMeta.exitCode !== undefined ? { meta: { exitCode: callMeta.exitCode } } : {}),
        })

        return {
          kind: 'accept',
          content: [{ type: 'text', text: summaryText }],
          ...(decision.additionalContexts !== undefined
            ? { additionalContexts: decision.additionalContexts }
            : {}),
        }
      }

      return decision
    } catch {
      return decision
    }
  }
}

/**
 * Register the `tools/post-execute` Admission Gate inside `ctx.effect(...)` for HMR cleanup.
 */
export function registerAdmissionGate(
  ctx: Context,
  getRuntime: () => AciHostRuntime,
): () => void {
  const listener = createPostExecuteListener(ctx, getRuntime)
  const disposeEffect = ctx.effect(
    () => ctx.on('tools/post-execute', listener),
    'dsh-plugin-aci:admission-gate',
  )
  return () => {
    void disposeEffect()
  }
}
