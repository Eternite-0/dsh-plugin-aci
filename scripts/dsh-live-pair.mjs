#!/usr/bin/env node
// Bounded, synthetic two-arm acceptance. Only numeric usage and booleans leave this process.
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'

const key = process.env.DEEPSEEK_API_KEY
if (!key) {
  console.log('Live validation not run: repository DEEPSEEK_API_KEY is unavailable.')
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises')
    await appendFile(process.env.GITHUB_STEP_SUMMARY, '\n- Live pair **not run**: DEEPSEEK_API_KEY was unavailable.\n')
  }
  process.exit(0)
}
if (!process.env.DSH_HOME || !process.env.DSH_REPORT_DIR) throw Error('Isolated DSH paths required')
const fixture = await mkdtemp(join(tmpdir(), 'dsh-aci-live-'))
const marker = randomBytes(7).toString('hex').toUpperCase()
const expected = 'SCHEMA-V3:' + marker
const permit = randomBytes(24).toString('hex')
const overlay = join(fixture, 'native.yml')
const report = { model: 'deepseek-flash', fixture: 'synthetic read with exact marker', maxRequestsPerArm: 5, arms: {} }
let arm = 'native'

const gateway = createServer(async (req, res) => {
  const label = arm
  const records = report.arms[label]?.requests
  const auth = req.headers['x-api-key'] === permit || req.headers.authorization === 'Bearer ' + permit
  if (!auth || req.method !== 'POST' || req.url !== '/v1/messages' || !records || records.length >= 5) {
    res.writeHead(403).end()
    return
  }
  const item = { http: null, complete: false, usage: null }
  records.push(item)
  try {
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      body += chunk
      if (Buffer.byteLength(body) > 750_000) { res.writeHead(413).end(); return }
    }
    const json = JSON.parse(body)
    if (json.model !== 'deepseek-flash' || json.stream !== true) { res.writeHead(400).end(); return }
    json.max_tokens = Math.min(json.max_tokens ?? 768, 768)
    if (Array.isArray(json.tools)) json.tools = json.tools.filter(t => ['read', 'aci_expand'].includes(t.name))
    delete json.tool_choice
    const response = await fetch('https://api.deepseek.com/anthropic/v1/messages', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(65_000),
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': key },
      body: JSON.stringify(json),
    })
    item.http = response.status
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      res.writeHead(response.status, { 'content-type': 'application/json' })
        .end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Provider rejected the request' } }))
      return
    }
    res.writeHead(response.status, { 'content-type': 'text/event-stream' })
    const decoder = new TextDecoder()
    let eventData = ''
    for await (const chunk of response.body) {
      eventData += decoder.decode(chunk, { stream: true })
      if (eventData.length > 200_000) throw Error('SSE frame too large')
      let i
      while ((i = eventData.indexOf('\n')) !== -1) {
        const line = eventData.slice(0, i).trimEnd()
        eventData = eventData.slice(i + 1)
        if (!line.startsWith('data:')) continue
        try {
          const e = JSON.parse(line.slice(5))
          if (e.type === 'message_stop') item.complete = true
          if (e.type === 'message_delta' && e.usage) {
            const fields = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens']
            item.usage = Object.fromEntries(fields.map(f => [f, Number.isSafeInteger(e.usage[f]) && e.usage[f] >= 0 ? e.usage[f] : null]))
          }
        } catch { /* do not disclose provider payload */ }
      }
      res.write(chunk)
    }
    res.end()
  } catch {
    if (!res.headersSent) res.writeHead(502)
    res.end()
  }
})

function run(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('dsh', args, { cwd: fixture, env, stdio: ['ignore', 'pipe', 'ignore'] })
    let raw = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      raw += chunk
      if (raw.length > 500_000) child.kill('SIGKILL')
    })
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 150_000)
    child.on('error', reject)
    child.on('close', code => {
      clearTimeout(watchdog)
      let events = []
      try { events = raw.trim().split('\n').filter(Boolean).map(x => JSON.parse(x)) } catch {}
      resolve({ code, events })
    })
  })
}

try {
  await writeFile(overlay, '- id: compaction-basic\n  disabled: false\n- id: tool-result-pruner\n  disabled: false\n')
  const lines = Array.from({ length: 260 }, (_, i) => i === 129
    ? 'deliverable=' + marker : `record ${i + 1} ${'synthetic repository evidence '.repeat(6)}`)
  await writeFile(join(fixture, 'records.txt'), lines.join('\n') + '\n')
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'DSH_HOME', 'XDG_CACHE_HOME'].flatMap(k =>
    typeof process.env[k] === 'string' ? [[k, process.env[k]]] : []))
  env.DEEPSEEK_API_KEY = permit
  env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${gateway.address().port}/v1`

  for (arm of ['native', 'aci']) {
    const data = report.arms[arm] = { requests: [] }
    const flags = ['--profile', 'headless', ...(arm === 'native' ? ['--patch', overlay] : []), '--json', '--approval-policy', 'never']
    const { code, events } = await run([...flags,
      'Use the read tool to read records.txt. Find its deliverable= value on line 130. If the result is abbreviated, recover that line with a targeted read or aci_expand. Reply with exactly SCHEMA-V3: immediately followed by the value, without markdown or any other text.'], env)
    data.exitCode = code
    data.readCalls = events.filter(e => e.type === 'tool_call' && e.tool === 'read').length
    data.expandCalls = events.filter(e => e.type === 'tool_call' && e.tool === 'aci_expand').length
    data.exactAnswer = events.findLast(e => e.type === 'final')?.text?.trim() === expected
    data.success = code === 0 && data.readCalls > 0 && data.exactAnswer
      && data.requests.some(r => r.http === 200 && r.complete && r.usage?.input_tokens !== null && r.usage !== null)
  }
} finally {
  gateway.closeAllConnections()
  gateway.close()
  await rm(fixture, { recursive: true, force: true })
  await mkdir(process.env.DSH_REPORT_DIR, { recursive: true })
  await writeFile(join(process.env.DSH_REPORT_DIR, 'live-pair.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report))
}
if (!Object.values(report.arms).every(x => x.success)) process.exitCode = 1
