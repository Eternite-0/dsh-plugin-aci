#!/usr/bin/env node

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dshHome = path.resolve(process.env.DSH_HOME ?? '')
const reportDir = path.resolve(process.env.DSH_REPORT_DIR ?? 'dsh-aci-runtime-report')
const mockModule = process.env.DSH_MOCK_SERVER_MODULE
const dshVersion = process.env.DSH_VERSION ?? 'unknown'
const mockKey = 'aci-ci-mock-key'

function run(command, args, { cwd, env, timeoutMs = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, timeoutMs)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, timedOut, stdout, stderr })
    })
  })
}

function eventsFrom(result, label) {
  assert.equal(result.timedOut, false, `${label} timed out\n${result.stderr}`)
  assert.equal(result.code, 0, `${label} failed (${result.code})\n${result.stdout}\n${result.stderr}`)
  const events = result.stdout.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line))
  const final = events.findLast(event => event.type === 'final')
  assert.ok(final, `${label} did not emit a final event`)
  assert.equal(final.reason?.kind, 'completed', `${label} did not complete: ${JSON.stringify(final.reason)}`)
  return events
}

async function jsonFiles(root) {
  const result = []
  async function visit(dir) {
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) }
    catch (error) { if (error?.code === 'ENOENT') return; throw error }
    for (const entry of entries) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) await visit(file)
      else if (entry.isFile() && entry.name.endsWith('.json')) result.push(file)
    }
  }
  await visit(root)
  return result.sort()
}


let mockToolCallSequence = 0

/**
 * The upstream DSH mock server currently emits the constant tool-use id
 * "mock-call-1" for every scripted tool response. DSH sessions require a
 * distinct identity for each invocation, so this local test-only reverse
 * proxy rewrites those IDs while preserving the official mock server's
 * request scripting and SSE payload.
 */
async function startUniqueToolCallIdProxy(upstreamBaseURL) {
  const requests = []
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks = []
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
      const headers = {}
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value === undefined || ['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding'].includes(name)) continue
        headers[name] = Array.isArray(value) ? value.join(', ') : value
      }
      const upstreamResponse = await fetch(new URL(incoming.url ?? '/', upstreamBaseURL), {
        method: incoming.method ?? 'POST',
        headers,
        body: Buffer.concat(chunks),
      })
      const upstreamText = await upstreamResponse.text()
      const rewrittenToolCallIds = []
      const rewrittenText = upstreamText.replace(/"mock-call-1"/gu, () => {
        const id = `aci-ci-call-${++mockToolCallSequence}`
        rewrittenToolCallIds.push(id)
        return `"${id}"`
      })
      requests.push({
        path: incoming.url ?? '/',
        upstreamStatus: upstreamResponse.status,
        rewrittenToolCallIds,
      })
      outgoing.writeHead(upstreamResponse.status, {
        'content-type': upstreamResponse.headers.get('content-type') ?? 'application/octet-stream',
        'cache-control': upstreamResponse.headers.get('cache-control') ?? 'no-cache',
      })
      outgoing.end(rewrittenText)
    })().catch(error => {
      requests.push({ path: incoming.url ?? '/', error: error instanceof Error ? error.message : String(error) })
      if (!outgoing.headersSent) outgoing.writeHead(502, { 'content-type': 'application/json' })
      outgoing.end(JSON.stringify({ error: { message: 'ACI CI mock proxy failed' } }))
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  let closing
  return {
    baseURL: `http://127.0.0.1:${address.port}`,
    requests,
    close() {
      return (closing ??= new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      }))
    },
  }
}


function summarizeMockRequestBody(body) {
  const payload = body && typeof body === 'object' ? body : {}
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const lastUserMessage = [...messages].reverse().find(message => message?.role === 'user')
  const content = lastUserMessage?.content
  const preview = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\\n')
      : ''
  return {
    model: typeof payload.model === 'string' ? payload.model : null,
    maxTokens: Number.isFinite(payload.max_tokens) ? payload.max_tokens : null,
    messageCount: messages.length,
    messageRoles: messages.map(message => message?.role ?? 'unknown'),
    lastUserMessagePreview: preview.slice(0, 240),
    toolNames: Array.isArray(payload.tools)
      ? payload.tools.map(tool => tool?.name).filter(name => typeof name === 'string')
      : [],
  }
}

async function main() {
  assert.ok(process.env.DSH_HOME, 'DSH_HOME must be set to an isolated directory')
  assert.ok(dshHome.length > 1 && dshHome !== path.parse(dshHome).root, 'DSH_HOME must not be a filesystem root')
  assert.ok(mockModule, 'DSH_MOCK_SERVER_MODULE is required')
  await fs.mkdir(reportDir, { recursive: true })

  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-aci-runtime-'))
  const profileDir = path.join(dshHome, 'profiles', 'headless')
  const lines = Array.from({ length: 1_500 }, (_, i) => {
    const marker = `ACI_FIXTURE_LINE_${String(i + 1).padStart(4, '0')}`
    const checksum = ((i + 1) * 2_654_435_761 >>> 0).toString(16).padStart(8, '0')
    return `${marker} | ${'repository-context '.repeat(7)} | item=${i + 1} | checksum=${checksum}`
  })
  await fs.writeFile(path.join(workspace, 'aci-fixture.txt'), `${lines.join('\n')}\n`, 'utf8')

  const { startMockLlmServer } = await import(pathToFileURL(mockModule).href)
  assert.equal(typeof startMockLlmServer, 'function')

  let admissionServer
  let recoveryServer
  let admissionProxy
  let recoveryProxy
  let nativeServer
  let nativeProxy
  let overflowServer
  let followServer
  try {
    admissionServer = await startMockLlmServer({
      host: '127.0.0.1', port: 0, apiKey: mockKey,
      sequence: ['tool_call_success', 'success', 'tool_call_success', 'success'],
      toolName: 'read',
      toolArguments: JSON.stringify({ file_path: 'aci-fixture.txt', limit: 1_500 }),
      successText: 'ACI admission and duplicate-suppression smoke test completed.',
      chunkSize: 1_024,
    })

    admissionProxy = await startUniqueToolCallIdProxy(admissionServer.baseURL)
    const admissionEnv = {
      ...process.env,
      DSH_HOME: dshHome,
      DEEPSEEK_API_KEY: mockKey,
      DEEPSEEK_BASE_URL: `${admissionProxy.baseURL}/v1`,
    }
    const admissionRun = await run('dsh', [
      '--profile', 'headless', '--json',
      'Read aci-fixture.txt twice with the read tool, then report completion.',
    ], { cwd: workspace, env: admissionEnv })
    await fs.writeFile(path.join(reportDir, 'admission-run.ndjson'), admissionRun.stdout)
    await fs.writeFile(path.join(reportDir, 'admission-mock-requests.json'), JSON.stringify({
      mockServer: admissionServer.requests.map(({ attempt, scriptBehavior, behavior, path: requestPath, chunksSent, outcome, body }) => ({ attempt, scriptBehavior, behavior, path: requestPath, chunksSent, outcome, request: summarizeMockRequestBody(body) })),
      proxy: admissionProxy.requests,
    }, null, 2) + '\n')
    const admissionEvents = eventsFrom(admissionRun, 'DSH admission run')

    const sessionId = admissionEvents.find(event => event.type === 'session')?.sessionId
    assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'missing DSH session ID')
    const readCalls = admissionEvents.filter(event => event.type === 'tool_call' && event.tool === 'read')
    const readIds = new Set(readCalls.map(call => call.callId))
    const readResults = admissionEvents.filter(event => event.type === 'tool_result' && readIds.has(event.callId))
    assert.equal(readCalls.length, 2, 'expected two actual DSH read tool calls')
    assert.equal(readResults.length, 2, 'expected two read tool results')
    assert.ok(readResults[0].result.includes('[ACI-REF artifact://'), 'large read was not folded into an ACI reference')
    assert.ok(readResults[1].result.includes('DUPLICATE unchanged'), 'identical read was not deduplicated')
    assert.equal(admissionServer.requests.length, 4, 'expected two read calls, one session-title request, and one final response')

    const artifacts = await jsonFiles(path.join(dshHome, 'aci-store'))
    assert.equal(artifacts.length, 1, `expected one ACI artifact, found ${artifacts.length}`)
    const artifact = JSON.parse(await fs.readFile(artifacts[0], 'utf8'))
    assert.equal(
      createHash('sha256').update(artifact.content, 'utf8').digest('hex'),
      artifact.sha256,
      'stored artifact failed independent SHA-256 verification',
    )
    assert.ok(artifact.content.includes('ACI_FIXTURE_LINE_0001'), 'stored artifact lost original content')
    const artifactRef = `artifact://${artifact.sha256}`
    assert.equal(admissionProxy.requests.flatMap(request => request.rewrittenToolCallIds ?? []).length, 2, 'expected unique IDs for both scripted read calls')
    await admissionProxy.close()
    admissionProxy = undefined
    await admissionServer.close()
    admissionServer = undefined

    recoveryServer = await startMockLlmServer({
      host: '127.0.0.1', port: 0, apiKey: mockKey,
      sequence: ['tool_call_success', 'success'],
      toolName: 'aci_expand',
      toolArguments: JSON.stringify({ ref: artifactRef, startLine: 1, endLine: 30 }),
      successText: 'ACI reversible recovery smoke test completed.',
      chunkSize: 1_024,
    })
    recoveryProxy = await startUniqueToolCallIdProxy(recoveryServer.baseURL)
    const recoveryEnv = {
      ...process.env,
      DSH_HOME: dshHome,
      DEEPSEEK_API_KEY: mockKey,
      DEEPSEEK_BASE_URL: `${recoveryProxy.baseURL}/v1`,
    }
    const recoveryRun = await run('dsh', [
      '--profile', 'headless', '--json', '--session-id', sessionId,
      `Use aci_expand to restore lines 1-30 from ${artifactRef}, then report completion.`,
    ], { cwd: workspace, env: recoveryEnv })
    await fs.writeFile(path.join(reportDir, 'recovery-run.ndjson'), recoveryRun.stdout)
    await fs.writeFile(path.join(reportDir, 'recovery-mock-requests.json'), JSON.stringify({
      mockServer: recoveryServer.requests.map(({ attempt, scriptBehavior, behavior, path: requestPath, chunksSent, outcome, body }) => ({ attempt, scriptBehavior, behavior, path: requestPath, chunksSent, outcome, request: summarizeMockRequestBody(body) })),
      proxy: recoveryProxy.requests,
    }, null, 2) + '\n')
    const recoveryEvents = eventsFrom(recoveryRun, 'DSH recovery run')
    const expandCalls = recoveryEvents.filter(event => event.type === 'tool_call' && event.tool === 'aci_expand')
    const expandIds = new Set(expandCalls.map(call => call.callId))
    const expandResults = recoveryEvents.filter(event => event.type === 'tool_result' && expandIds.has(event.callId))
    assert.equal(expandCalls.length, 1, 'expected one actual aci_expand tool call')
    assert.equal(expandResults.length, 1, 'expected one aci_expand result')
    assert.ok(expandResults[0].result.includes('[ACI-EXPAND'), 'aci_expand did not return its expansion header')
    assert.ok(expandResults[0].result.includes('ACI_FIXTURE_LINE_0001'), 'aci_expand did not restore the original fixture line')
    assert.equal(recoveryServer.requests.length, 2, 'unexpected number of recovery model requests')

    const status = await run('pnpm', [
      '--dir', profileDir, 'exec', 'dsh-aci', 'status',
      '--profile', 'headless', '--dsh-home', dshHome,
    ], { cwd: workspace, env: recoveryEnv, timeoutMs: 30_000 })
    assert.equal(status.code, 0, `dsh-aci status failed\n${status.stdout}\n${status.stderr}`)
    assert.ok(status.stdout.includes('dsh-plugin-aci registered in profile package.json'))
    assert.ok(status.stdout.includes('Configured Preset: standard-aci'))
    assert.ok(status.stdout.includes('Stored Artifacts:  1'))
    await fs.writeFile(path.join(reportDir, 'dsh-aci-status.txt'), status.stdout + status.stderr)

    // Headless uses a host Agent, not the preset selected for Web/Desktop.
    // Re-enable the upstream host services while keeping ACI installed.
    const nativeOverlay = path.join(workspace, 'native-compaction.yml')
    await fs.writeFile(nativeOverlay, [
      '- id: compaction-basic', '  disabled: false',
      '- id: tool-result-pruner', '  disabled: false', '',
    ].join('\n'))
    {
      nativeServer = await startMockLlmServer({
        host: '127.0.0.1', port: 0, apiKey: mockKey,
        sequence: ['tool_call_success', 'success', 'tool_call_success', 'success'],
        toolName: 'read',
        toolArguments: JSON.stringify({ file_path: 'aci-fixture.txt', limit: 1_500 }),
        successText: 'Stock preset fixture completed.',
      })
      nativeProxy = await startUniqueToolCallIdProxy(nativeServer.baseURL)
      const nativeRun = await run('dsh', [
        '--profile', 'headless', '--patch', nativeOverlay, '--json', 'Read aci-fixture.txt twice, then report completion.',
      ], { cwd: workspace, env: { ...recoveryEnv, DEEPSEEK_BASE_URL: `${nativeProxy.baseURL}/v1` } })
      await fs.writeFile(path.join(reportDir, 'stock-run.ndjson'), nativeRun.stdout)
      const nativeEvents = eventsFrom(nativeRun, 'Stock preset run')
      const ids = new Set(nativeEvents.filter(e => e.type === 'tool_call' && e.tool === 'read').map(e => e.callId))
      const results = nativeEvents.filter(e => e.type === 'tool_result' && ids.has(e.callId))
      assert.equal(results.length, 2)
      for (const event of results) {
        assert.ok(event.result.includes('ACI_FIXTURE_LINE_0001'), 'stock preset lost live read text')
        assert.doesNotMatch(event.result, /ACI-REF|DUPLICATE unchanged/u)
      }
      assert.equal((await jsonFiles(path.join(dshHome, 'aci-store'))).length, 1)
      const nativeSession = nativeEvents.find(e => e.type === 'session')?.sessionId
      assert.ok(nativeSession)
      overflowServer = await startMockLlmServer({
        host: '127.0.0.1', port: 0, apiKey: mockKey,
        sequence: ['context_overflow', 'success', 'success'],
        successText: 'NATIVE_COMPACTION_FIXTURE',
      })
      const overflowRun = await run('dsh', [
        '--profile', 'headless', '--patch', nativeOverlay, '--json',
        '--session-id', nativeSession, 'Continue after context recovery.',
      ], { cwd: workspace, env: { ...recoveryEnv, DEEPSEEK_BASE_URL: `${overflowServer.baseURL}/v1` } })
      await fs.writeFile(path.join(reportDir, 'native-overflow.ndjson'), overflowRun.stdout)
      eventsFrom(overflowRun, 'Native overflow run')
      assert.equal(overflowServer.requests.length, 3)
      assert.match(JSON.stringify(overflowServer.requests.at(-1).body.messages), /<compacted-summary>/u)

      followServer = await startMockLlmServer({
        host: '127.0.0.1', port: 0, apiKey: mockKey, sequence: ['success'],
        successText: 'ACI resumed stock checkpoint.',
      })
      const followRun = await run('dsh', [
        '--profile', 'headless', '--json', '--session-id', nativeSession,
        'Continue with this independent instruction: PRESERVE_USER_SCHEMA_V3.',
      ], { cwd: workspace, env: { ...recoveryEnv, DEEPSEEK_BASE_URL: `${followServer.baseURL}/v1` } })
      await fs.writeFile(path.join(reportDir, 'aci-after-native.ndjson'), followRun.stdout)
      eventsFrom(followRun, 'ACI resume after native compaction')
      const history = JSON.stringify(followServer.requests[0]?.body.messages)
      assert.match(history, /<compacted-summary>[\s\S]*NATIVE_COMPACTION_FIXTURE/u)
      assert.match(history, /PRESERVE_USER_SCHEMA_V3/u)
      assert.doesNotMatch(history, /ACI Reversible Tool History/u)

    }

    const report = {
      schemaVersion: 1,
      testKind: 'dsh-plugin-aci-runtime-integration',
      dshVersion,
      pluginVersion: JSON.parse(await fs.readFile(path.join(process.cwd(), 'package.json'), 'utf8')).version,
      provider: 'scripted @deepseek-ai/dsh-llm-mock-server via test-only unique-tool-call-id proxy',
      realProviderCalls: 0,
      realModelQualityMeasured: false,
      kvCacheTelemetryMeasured: false,
      sessionId,
      artifactRef,
      artifactBytes: Buffer.byteLength(artifact.content, 'utf8'),
      artifactLines: artifact.lineCount,
      assertions: {
        dshHeadlessRuntimeBooted: true,
        mockToolCallIdsUniquePerInvocation: true,
        standardAciPresetConfigWritten: true,
        headlessAciHostAdmissionVerified: true,
        nativeHostPreservedTwoToolResults: true,
        nativeOverflowCheckpointSurvivesAciResume: true,
        realReadToolExecuted: true,
        preInjectionAdmissionCompressedLargeRead: true,
        duplicateReadSuppressed: true,
        reversibleArtifactPersisted: true,
        artifactSha256VerifiedIndependently: true,
        aciExpandRestoredOriginalContent: true,
        dshAciStatusConfirmedInstallationAndStore: true,
      },
    }
    await fs.writeFile(path.join(reportDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
    await fs.writeFile(path.join(reportDir, 'summary.md'), [
      '# DSH + ACI Runtime Integration', '',
      `- DSH version: \`${dshVersion}\``,
      `- Plugin version: \`${report.pluginVersion}\``,
      '- Actual DSH Headless profile installed from the built tarball: PASS',
      '- Admission `[ACI-REF]` and duplicate suppression: PASS',
      '- Native host read results unchanged with plugin installed: PASS',
      '- Successful native overflow compaction and subsequent ACI resume: PASS',
      '- Reversible artifact persistence and SHA-256 verification: PASS',
      '- Resumed-session `aci_expand` restoration: PASS',
      '- External model API calls: 0 (local scripted mock only)',
      '- Real task success and provider KV-cache hit rate: NOT MEASURED', '',
    ].join('\n'))
    console.log(`DSH + ACI runtime integration passed. Report: ${path.join(reportDir, 'report.json')}`)
  } finally {
    if (followServer) await followServer.close()
    if (overflowServer) await overflowServer.close()
    if (nativeProxy) await nativeProxy.close()
    if (nativeServer) await nativeServer.close()
    if (admissionProxy) await admissionProxy.close()
    if (recoveryProxy) await recoveryProxy.close()
    if (admissionServer) await admissionServer.close()
    if (recoveryServer) await recoveryServer.close()
    await fs.rm(workspace, { recursive: true, force: true })
  }
}

main().catch(async error => {
  await fs.mkdir(reportDir, { recursive: true }).catch(() => {})
  await fs.writeFile(path.join(reportDir, 'failure.txt'), error instanceof Error ? (error.stack ?? error.message) : String(error)).catch(() => {})
  console.error(error)
  process.exitCode = 1
})
