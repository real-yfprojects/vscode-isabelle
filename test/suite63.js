// The transport of the tools for AI agents, without an editor or a prover: MCP's JSON-RPC
// answers, the HTTP endpoint the extension serves (its token and the refusal of browser
// pages), how the stdio relay that Claude Code starts finds the window for its folder, and
// the text helpers -- the goal an agent states, literal Unicode, Sledgehammer's proofs.
//
// The relay is run as Claude Code runs it, a child process speaking newline-delimited
// JSON-RPC, against an endpoint with stand-in tools.
const assert = require('assert')
const { spawn } = require('child_process')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')

const out = path.join(__dirname, '..', 'out', 'agent')
const { answer, Cancellation, McpHttpServer, PROTOCOL_VERSIONS } = require(path.join(out, 'mcp_http.js'))
const { findLock, sseEvents } = require(path.join(out, 'mcp_stdio.js'))
const { TOOL_DEFS, NO_WINDOW } = require(path.join(out, 'tool_defs.js'))
const { goalStatement, unicodeLines, proofsOf } = require(path.join(out, 'text.js'))
const { formatProfile } = require(path.join(out, 'profile.js'))
const { Jobs, startJob, waitFor } = require(path.join(out, 'jobs.js'))

let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

function post(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } },
      res => {
        let data = ''
        res.on('data', c => { data += c })
        res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : undefined }))
      })
    req.on('error', reject)
    req.end(typeof body === 'string' ? body : JSON.stringify(body))
  })
}

/** A POST whose answer may be an event stream: its content type and the messages in it. */
function postStream(url, body, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } },
      res => {
        let data = ''
        res.on('data', c => { data += c })
        res.on('end', () => {
          const type = String(res.headers['content-type'])
          resolve({ type, messages: type.startsWith('text/event-stream')
            ? sseEvents(data).events.map(e => JSON.parse(e)) : [JSON.parse(data)] })
        })
      })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

/** A relay child, and a function that sends a message and waits for the answer to it; the
    notifications it passes on are kept in `notes`. */
function relay(env) {
  const child = spawn(process.execPath, [path.join(out, 'mcp_stdio.js')],
    { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = new Promise(resolve => child.on('exit', resolve))
  const notes = []
  const waiting = new Map()
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    let i
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      if (msg.id === undefined) { notes.push(msg); continue }
      waiting.get(msg.id)?.(msg)
      waiting.delete(msg.id)
    }
  })
  let next = 1
  /** Sends a request; its id, and the answer, which may never come. */
  const send = (method, params, seconds = 15) => {
    const id = next++
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), seconds * 1000)
      waiting.set(id, msg => { clearTimeout(timer); resolve(msg) })
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    return { id, answer }
  }
  const call = (method, params) => send(method, params).answer
  const notify = (method, params) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  return { send, call, notify, notes, exited, close: () => child.stdin.end() }
}

/** A POST that can be aborted before its answer. */
function postAbortable(url, body, headers) {
  let req
  const answer = new Promise((resolve, reject) => {
    req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } },
      res => {
        let data = ''
        res.on('data', c => { data += c })
        res.on('end', () => resolve(JSON.parse(data)))
      })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
  return { answer, abort: () => req.destroy() }
}

const until = async (probe, ms = 5000) => {
  const deadline = Date.now() + ms
  while (!probe() && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
  return probe()
}

async function run() {
  // --- JSON-RPC answers ---
  const init = await answer({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26' } }, {}, '1.0')
  assert.strictEqual(init.result.protocolVersion, '2025-03-26')
  assert.ok(init.result.capabilities.tools)
  assert.match(init.result.instructions, /\\<forall>/, 'the instructions tell the notation')
  const later = await answer({ jsonrpc: '2.0', id: 2, method: 'initialize',
    params: { protocolVersion: '2099-01-01' } }, {}, '1.0')
  assert.strictEqual(later.result.protocolVersion, PROTOCOL_VERSIONS[0])
  pass('initialize agrees on a protocol version, the newest when the client\'s is unknown')

  const list = await answer({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, {}, '1.0')
  assert.deepStrictEqual(list.result.tools.map(t => t.name),
    ['isabelle_check', 'isabelle_state', 'isabelle_try', 'isabelle_sledgehammer', 'isabelle_context',
      'isabelle_profile', 'isabelle_find_theorems', 'isabelle_job'])
  for (const t of list.result.tools) {
    assert.strictEqual(t.inputSchema.type, 'object')
    for (const r of t.inputSchema.required ?? []) assert.ok(t.inputSchema.properties[r], `${t.name}.${r}`)
  }
  pass('tools/list lists the eight tools, each with a schema covering its required arguments')

  /* Required unless a handle (`from`) names the theory instead; a job names no theory. */
  for (const t of list.result.tools.filter(t => t.name !== 'isabelle_job')) {
    assert.ok(t.inputSchema.properties.path && !t.inputSchema.properties.file, t.name)
    assert.ok((t.inputSchema.required ?? []).includes('path') || t.inputSchema.properties.from, t.name)
  }
  pass('the theory is a `path`, which Claude Code\'s panel shows with a running call')

  const check = list.result.tools.find(t => t.name === 'isabelle_check')
  assert.strictEqual(check.inputSchema.properties.wait.type, 'boolean')
  assert.ok(!check.inputSchema.required.includes('wait'), 'waiting is the default')
  assert.match(check.description, /wait: false/)
  assert.match(init.result.instructions, /wait: false/, 'the agent is told when it connects')
  pass('isabelle_check offers wait, which an agent is told about')

  /* The calls that can take long stop waiting after wait_s, and a job is collected with its own
     tool, so that none of them gives up the arguments it requires. */
  const longTools = ['isabelle_state', 'isabelle_try', 'isabelle_sledgehammer', 'isabelle_context',
    'isabelle_profile', 'isabelle_find_theorems']
  for (const name of longTools) {
    const t = list.result.tools.find(t => t.name === name)
    assert.strictEqual(t.inputSchema.properties.wait_s.type, 'number', name)
    assert.ok(!(t.inputSchema.required ?? []).includes('wait_s') && !t.inputSchema.properties.job, name)
  }
  assert.ok(!check.inputSchema.properties.wait_s, 'a check has wait and timeout_s of its own')
  assert.deepStrictEqual(list.result.tools.find(t => t.name === 'isabelle_try').inputSchema.required, ['candidates'])
  const jobTool = list.result.tools.find(t => t.name === 'isabelle_job')
  assert.deepStrictEqual(jobTool.inputSchema.required, ['job'])
  assert.strictEqual(jobTool.inputSchema.properties.wait_s.type, 'number')
  assert.match(init.result.instructions, /isabelle_job/, 'the agent is told when it connects')
  for (const name of longTools) {
    assert.match(jobTool.description, new RegExp(name), `the job tool names ${name}`)
  }
  pass('the long tools offer wait_s; isabelle_job collects what went on in the background')

  assert.strictEqual(await answer({ jsonrpc: '2.0', method: 'notifications/initialized' }, {}, '1'), undefined)
  const unknown = await answer({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, {}, '1')
  assert.strictEqual(unknown.error.code, -32601)
  const badTool = await answer({ jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'rm_rf', arguments: {} } }, {}, '1')
  assert.strictEqual(badTool.error.code, -32602)
  pass('notifications get no answer; unknown methods and tools are errors')

  // --- the HTTP endpoint ---
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'isa-agents-'))
  const lockDir = path.join(home, '.isabelle-vscode', 'agents')
  const project = path.join(home, 'project')
  fs.mkdirSync(path.join(project, 'sub'), { recursive: true })
  const calls = []
  const stopped = []
  const handlers = Object.fromEntries(TOOL_DEFS.map(t => [t.name, async (args, token, progress) => {
    calls.push([t.name, args])
    if (args.report) {
      // A check that gets on: a repeat is not sent again, a new text at the same percentage is
      progress?.('one', 10)
      progress?.('one', 10)
      progress?.('two', 10)
      await new Promise(r => setTimeout(r, 50))
      progress?.('three', 50)
      return { text: 'reported' }
    }
    if (args.wait) {
      progress?.(`waiting ${args.wait}`)
      // Like a check that waits for the prover: only cancellation ends it
      await new Promise(resolve => token.onCancellationRequested(resolve))
      stopped.push(args.wait)
      return { text: 'Cancelled.', isError: true }
    }
    return args.fail ? { text: 'it failed', isError: true } : { text: `${t.name} on ${args.path}` }
  }]))
  const server = new McpHttpServer(handlers, '9.9', () => {}, lockDir)
  await server.start([project])
  const auth = { Authorization: `Bearer ${server.token}` }

  assert.strictEqual((await post(server.url, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401)
  assert.strictEqual((await post(server.url, { jsonrpc: '2.0', id: 1, method: 'ping' },
    { Authorization: 'Bearer wrong' })).status, 401)
  assert.strictEqual((await post(server.url, { jsonrpc: '2.0', id: 1, method: 'ping' },
    { ...auth, Origin: 'https://evil.example' })).status, 403)
  pass('the endpoint refuses requests without the token, and any from a web page')

  const called = await post(server.url, { jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'isabelle_check', arguments: { path: 'A.thy' } } }, auth)
  assert.strictEqual(called.status, 200)
  assert.deepStrictEqual(called.body.result.content, [{ type: 'text', text: 'isabelle_check on A.thy' }])
  assert.strictEqual(called.body.result.isError, false)
  const failed = await post(server.url, { jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'isabelle_try', arguments: { fail: true } } }, auth)
  assert.strictEqual(failed.body.result.isError, true)
  const note = await post(server.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, auth)
  assert.strictEqual(note.status, 202)
  const batch = await post(server.url, [{ jsonrpc: '2.0', id: 9, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' }], auth)
  assert.strictEqual(batch.body.length, 1)
  assert.strictEqual((await post(server.url, '{not json', auth)).body.error.code, -32700)
  pass('tool calls answer with text content and isError; notifications 202; batches; parse errors')

  const dropped = postAbortable(server.url, { jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'isabelle_check', arguments: { wait: 'closed' } } }, auth)
  dropped.answer.catch(() => { /* aborted */ })
  assert.ok(await until(() => calls.some(c => c[1].wait === 'closed')), 'the call starts')
  dropped.abort()
  assert.ok(await until(() => stopped.includes('closed')), 'a closed connection cancels its call')
  const named = postAbortable(server.url, { jsonrpc: '2.0', id: 11, method: 'tools/call',
    params: { name: 'isabelle_check', arguments: { wait: 'named' } } }, auth)
  assert.ok(await until(() => calls.some(c => c[1].wait === 'named')), 'the call starts')
  const other = await post(server.url, { jsonrpc: '2.0', method: 'notifications/cancelled',
    params: { requestId: 12 } }, auth)
  assert.strictEqual(other.status, 202)
  assert.ok(!stopped.includes('named'), 'a cancellation of another request leaves it running')
  await post(server.url, { jsonrpc: '2.0', method: 'notifications/cancelled',
    params: { requestId: 11, reason: 'user' } }, auth)
  assert.strictEqual((await named.answer).result.isError, true)
  assert.ok(stopped.includes('named'))
  pass('a tool call is cancelled by closing its connection, or by notifications/cancelled')

  // --- progress ---
  const reporting = (id, meta) => ({ jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: 'isabelle_check', arguments: { report: true }, ...(meta ? { _meta: meta } : {}) } })
  const sse = { ...auth, Accept: 'application/json, text/event-stream', 'User-Agent': 'suite63' }
  const streamed = await postStream(server.url, reporting(20, { progressToken: 'tok' }), sse)
  assert.match(streamed.type, /^text\/event-stream/)
  const progress = streamed.messages.slice(0, -1)
  assert.deepStrictEqual(progress.map(m => [m.method, m.params.progressToken, m.params.message, m.params.total]),
    [['notifications/progress', 'tok', 'one', 100], ['notifications/progress', 'tok', 'two', 100],
      ['notifications/progress', 'tok', 'three', 100]], 'each report once, in order')
  const values = progress.map(m => m.params.progress)
  assert.ok(values.every((v, i) => i === 0 || v > values[i - 1]), `the value grows: ${values}`)
  assert.strictEqual(values[0], 10)
  assert.strictEqual(values[2], 50)
  const last = streamed.messages[streamed.messages.length - 1]
  assert.strictEqual(last.id, 20)
  assert.strictEqual(last.result.content[0].text, 'reported', 'the answer is the last event')
  pass('a call with a progress token streams its progress, then its answer, as server-sent events')

  const noToken = await postStream(server.url, reporting(21), sse)
  assert.match(noToken.type, /^application\/json/)
  assert.strictEqual(noToken.messages[0].result.content[0].text, 'reported')
  const { 'User-Agent': _ua, ...oldRelay } = sse
  const old = await postStream(server.url, reporting(22, { progressToken: 'tok' }), oldRelay)
  assert.match(old.type, /^application\/json/, 'the relay of earlier versions sends no User-Agent')
  assert.strictEqual(old.messages[0].result.content[0].text, 'reported')
  const jsonOnly = await postStream(server.url, reporting(23, { progressToken: 'tok' }),
    { ...auth, 'User-Agent': 'suite63' })
  assert.match(jsonOnly.type, /^application\/json/)
  pass('without a progress token, or to a client that reads no stream, the answer is plain JSON')

  assert.deepStrictEqual(sseEvents('event: message\r\ndata: {"a":1}\r\n\r\ndata: {"b"\ndata: :2}\n\ndata: {"c'),
    { events: ['{"a":1}', '{"b"\n:2}'], rest: 'data: {"c' })
  pass('server-sent events are read whole, across lines, with what is left for the next chunk')

  const lock = JSON.parse(fs.readFileSync(path.join(lockDir, `${process.pid}.json`), 'utf8'))
  assert.strictEqual(lock.url, server.url)
  assert.strictEqual(lock.token, server.token)
  assert.deepStrictEqual(lock.workspaceFolders, [project])
  pass('the lock file names the endpoint, its token and the workspace folders')

  // --- finding the window ---
  assert.strictEqual(findLock(path.join(project, 'sub'), lockDir).url, server.url)
  assert.strictEqual(findLock(project, lockDir).url, server.url)
  assert.strictEqual(findLock(home, lockDir), undefined, 'a folder outside the workspace has no window')
  assert.strictEqual(findLock(project + '-other', lockDir), undefined, 'a prefix is not a parent')
  const dead = path.join(lockDir, '99999991.json')
  fs.writeFileSync(dead, JSON.stringify({ ...lock, pid: 99999991, workspaceFolders: [path.join(project, 'sub')] }))
  assert.strictEqual(findLock(path.join(project, 'sub'), lockDir).url, server.url)
  assert.ok(!fs.existsSync(dead), 'the lock of a window that is gone is removed')
  const inner = path.join(lockDir, `${process.ppid}.json`)
  fs.writeFileSync(inner, JSON.stringify({ ...lock, pid: process.ppid, url: 'http://127.0.0.1:1/mcp',
    workspaceFolders: [path.join(project, 'sub')] }))
  assert.strictEqual(findLock(path.join(project, 'sub'), lockDir).url, 'http://127.0.0.1:1/mcp',
    'the window with the deeper folder wins')
  fs.rmSync(inner)
  pass('a directory finds the live window whose deepest workspace folder holds it')

  // --- the relay, as Claude Code runs it ---
  const env = { HOME: home, USERPROFILE: home }
  const r = relay({ ...env, ISABELLE_VSCODE_WORKSPACE: path.join(project, 'sub') })
  const rInit = await r.call('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'test', version: '0' } })
  assert.strictEqual(rInit.result.serverInfo.version, '9.9', 'initialize reaches the window')
  const rList = await r.call('tools/list', {})
  assert.strictEqual(rList.result.tools.length, TOOL_DEFS.length)
  const rCall = await r.call('tools/call', { name: 'isabelle_state', arguments: { path: 'B.thy', line: 3 } })
  assert.strictEqual(rCall.result.content[0].text, 'isabelle_state on B.thy')
  assert.deepStrictEqual(calls[calls.length - 1], ['isabelle_state', { path: 'B.thy', line: 3 }])
  pass('the relay passes initialize, tools/list and tool calls to the window')

  /* A long call does not hold up the others: the agent reads a proof state, or starts a second
     long call, while a check runs, as it does when its client moves the check to the
     background. */
  const long = r.send('tools/call', { name: 'isabelle_check', arguments: { wait: 'relayed' } })
  let answered = false
  long.answer.then(() => { answered = true }, () => { /* never answered: right */ })
  assert.ok(await until(() => calls.some(c => c[1].wait === 'relayed')), 'the call reaches the window')
  const during = await r.call('tools/call', { name: 'isabelle_state', arguments: { path: 'C.thy' } })
  assert.strictEqual(during.result.content[0].text, 'isabelle_state on C.thy',
    'a call is answered while a long one is under way')
  const second = r.send('tools/call', { name: 'isabelle_check', arguments: { wait: 'second' } })
  second.answer.then(() => { answered = true }, () => {})
  assert.ok(await until(() => calls.some(c => c[1].wait === 'second')),
    'a second long call reaches the window at once, not when the first is done')
  assert.ok(!answered, 'the long calls are still waiting')
  pass('the relay passes on a call while another is under way')

  r.notify('notifications/cancelled', { requestId: second.id })
  assert.ok(await until(() => stopped.includes('second')), 'the window stops the call')
  assert.ok(!stopped.includes('relayed'), 'a cancellation of one call leaves the other running')
  r.notify('notifications/cancelled', { requestId: long.id, reason: 'user' })
  assert.ok(await until(() => stopped.includes('relayed')), 'the window stops the call')
  const after = await r.call('tools/call', { name: 'isabelle_state', arguments: { path: 'D.thy' } })
  assert.strictEqual(after.result.content[0].text, 'isabelle_state on D.thy', 'the relay goes on')
  assert.ok(!answered, 'a cancelled call gets no answer')
  pass('the relay cancels the call the agent cancels, and only that one')

  /* Progress through the relay, as Claude Code asks for it: notifications before the answer. */
  const rReport = r.send('tools/call', { name: 'isabelle_check', arguments: { report: true },
    _meta: { progressToken: 7 } })
  assert.strictEqual((await rReport.answer).result.content[0].text, 'reported')
  assert.deepStrictEqual(r.notes.map(n => [n.method, n.params.progressToken, n.params.message]),
    [['notifications/progress', 7, 'one'], ['notifications/progress', 7, 'two'],
      ['notifications/progress', 7, 'three']])
  pass('the relay passes the progress of a call on as it comes, before the answer')

  /* A call cancelled while its answer streams: the window stops it, and the relay is not held
     up by it, not even when it exits. */
  const rStreaming = r.send('tools/call', { name: 'isabelle_check', arguments: { wait: 'streamed' },
    _meta: { progressToken: 8 } })
  let streamedAnswer = false
  rStreaming.answer.then(() => { streamedAnswer = true }, () => {})
  assert.ok(await until(() => r.notes.some(n => n.params.message === 'waiting streamed')),
    'the call reports before it waits')
  r.notify('notifications/cancelled', { requestId: rStreaming.id })
  assert.ok(await until(() => stopped.includes('streamed')), 'the window stops the call')
  const afterStream = await r.call('tools/call', { name: 'isabelle_state', arguments: { path: 'E.thy' } })
  assert.strictEqual(afterStream.result.content[0].text, 'isabelle_state on E.thy')
  assert.ok(!streamedAnswer, 'a cancelled call gets no answer')
  r.close()
  const code = await Promise.race([r.exited, new Promise(res => setTimeout(() => res('hung'), 5000))])
  assert.strictEqual(code, 0, 'the relay exits when its input closes')
  pass('a call cancelled while it streams is stopped, and the relay still exits')

  /* A window that goes away while its answer streams: the relay looks again, and does not
     wait for good on a stream that never ends. */
  let cuts = 0
  const cutter = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      cuts++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress',
        params: { progressToken: 1, progress: 1, message: 'cut' } }) + '\n\n')
      setTimeout(() => res.destroy(), 50)
    })
  })
  await new Promise(resolve => cutter.listen(0, '127.0.0.1', resolve))
  const cutDir = path.join(project, 'cut')
  fs.mkdirSync(cutDir)
  fs.writeFileSync(path.join(lockDir, 'cut.json'), JSON.stringify({ pid: process.pid,
    port: cutter.address().port, token: 't', url: `http://127.0.0.1:${cutter.address().port}/mcp`,
    workspaceFolders: [cutDir] }))
  const c = relay({ ...env, ISABELLE_VSCODE_WORKSPACE: cutDir })
  const cCall = await c.call('tools/call', { name: 'isabelle_check', arguments: { path: 'A.thy' },
    _meta: { progressToken: 1 } })
  assert.strictEqual(cuts, 2, 'the relay tries again once')
  assert.strictEqual(cCall.result.content[0].text, NO_WINDOW)
  assert.ok(c.notes.some(n => n.params.message === 'cut'), 'the progress before the cut came through')
  c.close()
  cutter.close()
  fs.rmSync(path.join(lockDir, 'cut.json'))
  pass('a stream cut off by the window is not waited for: the relay looks for the window again')

  const lost = relay({ ...env, ISABELLE_VSCODE_WORKSPACE: os.tmpdir() })
  const lInit = await lost.call('initialize', { protocolVersion: '2025-06-18' })
  assert.strictEqual(lInit.result.serverInfo.name, 'isabelle')
  assert.strictEqual((await lost.call('tools/list', {})).result.tools.length, TOOL_DEFS.length)
  const lCall = await lost.call('tools/call', { name: 'isabelle_check', arguments: { path: 'A.thy' } })
  assert.strictEqual(lCall.result.isError, true)
  assert.strictEqual(lCall.result.content[0].text, NO_WINDOW)
  lost.close()
  pass('without a window the relay still lists the tools, and a call says what to do')

  server.dispose()
  assert.ok(!fs.existsSync(path.join(lockDir, `${process.pid}.json`)), 'the lock goes with the endpoint')
  fs.rmSync(home, { recursive: true, force: true })
  pass('closing the endpoint removes its lock')

  // --- jobs: a call that goes on after its answer ---
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const quick = startJob({ n: 1 }, async () => ({ text: 'done' }))
  assert.deepStrictEqual(await waitFor(quick, 1000), { text: 'done' })
  assert.deepStrictEqual(quick.result, { text: 'done' })
  assert.deepStrictEqual(await waitFor(quick, 0), { text: 'done' }, 'a finished job answers at once')
  const failing = startJob({}, async () => { throw new Error('boom') })
  assert.deepStrictEqual(await waitFor(failing, 1000), { text: 'boom', isError: true })
  pass('a job answers with its work\'s text, or with its error as an answer')

  let release
  const slow = startJob({}, (token, progress, self) => new Promise(resolve => {
    self.label = 'slow work'
    progress('one')
    release = () => { progress('two'); resolve({ text: 'late' }) }
  }))
  const heard = []
  slow.progress = (m) => heard.push(m)
  assert.strictEqual(await waitFor(slow, 30), undefined, 'a job that takes longer is left running')
  assert.deepStrictEqual(heard, ['one'])
  assert.strictEqual(slow.label, 'slow work')
  slow.progress = undefined
  release()
  assert.deepStrictEqual(await waitFor(slow, 1000), { text: 'late' }, 'and answers when it ends')
  assert.deepStrictEqual(heard, ['one'], 'a progress after the call went is not passed on')
  pass('a job that outlasts its wait keeps running; its progress goes to the call that waits for it')

  let seen
  const stoppable = startJob({}, token => new Promise(() => { seen = token }))
  const waiting = new Cancellation()
  const waited = waitFor(stoppable, 5000, waiting.token)
  waiting.cancel()
  assert.strictEqual(await waited, undefined, 'a cancelled call stops waiting')
  assert.ok(!seen.isCancellationRequested, 'but the job it started goes on, for its caller to decide')
  stoppable.cancel()
  assert.ok(seen.isCancellationRequested, 'the work is cancelled through its token')
  assert.deepStrictEqual(await waitFor(stoppable, 1000), { text: 'Cancelled.', isError: true },
    'and answers at once, though the work never ends')
  pass('cancelling a job tells its work and answers at once; a call that stops waiting leaves it be')

  const registry = new Jobs(3)
  const never = () => startJob({}, () => new Promise(() => {}))
  const handed = [never(), never(), never()]
  assert.deepStrictEqual(handed.map(j => registry.add(j)), ['j1', 'j2', 'j3'])
  assert.strictEqual(registry.get(' J2 ').id, 'j2', 'an id as an agent writes it')
  handed[1].cancel()
  await waitFor(handed[1], 1000)
  registry.add(never())
  assert.strictEqual(registry.get('j2'), undefined, 'a job that has ended goes before one that runs')
  assert.ok(registry.get('j1') && registry.get('j3') && registry.get('j4'))
  registry.add(never())
  assert.strictEqual(registry.get('j1'), undefined, 'else the oldest')
  assert.ok(registry.get('j3') && registry.get('j4') && registry.get('j5'))
  assert.strictEqual(registry.get('j99'), undefined)
  pass('the jobs handed over are kept by id, the newest few, those that ended going first')

  // --- text ---
  assert.strictEqual(goalStatement(''), '')
  assert.strictEqual(goalStatement('rev (rev xs) = xs'), '\\<open>rev (rev xs) = xs\\<close>')
  assert.strictEqual(goalStatement('"A x" if "B x" for x'), '"A x" if "B x" for x')
  assert.strictEqual(goalStatement('\\<open>P\\<close>'), '\\<open>P\\<close>')
  assert.strictEqual(goalStatement('fixes x :: nat assumes "x > 0" shows "x \\<noteq> 0"'),
    'fixes x :: nat assumes "x > 0" shows "x \\<noteq> 0"')
  pass('a plain goal goes into a cartouche; a quoted or structured one stays as it is')

  const table = { encode: s => s.replace(/∀/g, '\\<forall>') }
  assert.deepStrictEqual(unicodeLines('lemma "\\<forall>x. P x"\nlemma "∀x. P x"\n(* café *)', table),
    ['line 2: literal Unicode; write it as\n    lemma "\\<forall>x. P x"', 'line 3: non-ASCII characters'])
  pass('literal Unicode is found by line, with its ASCII spelling where there is one')

  assert.deepStrictEqual(proofsOf(
    'cvc5: Try this: by (metis append_Nil2 rev_rev_ident) (12 ms)\n' +
    'zipperposition: Try this: by simp (0.4 ms)\n' +
    'e: Try this: by (smt (verit) foo) (> 1.0 s, timed out)\nvampire: No proof found'),
    ['by (metis append_Nil2 rev_rev_ident)', 'by simp', 'by (smt (verit) foo)'])
  pass('Sledgehammer\'s proofs are read without their timings')

  // --- profile ---
  const cmd = (line, command, source, proof, seconds, group, group_line) =>
    ({ line, command, source, proof, seconds, group, group_line })
  const commands = [
    cmd(0, 'theory', 'theory T', false, 3.0, 'theory at line 1', 0),
    cmd(4, 'datatype', 'datatype t = A | B', false, 1.5, 'datatype at line 5', 4),
    cmd(6, 'lemma', 'lemma foo: "P"', false, 0.01, 'foo', 6),
    cmd(7, 'apply', 'apply auto', true, 2.0, 'foo', 6),
    cmd(8, 'by', 'by (metis bar)', true, 4.0, 'foo', 6),
    cmd(10, 'lemma', 'lemma baz: "Q"', false, 0.01, 'baz', 10),
    cmd(11, 'by', 'by simp', true, 0.5, 'baz', 10),
    cmd(13, 'lemma', 'lemma qux: "R"', false, 0.01, 'qux', 13),
    cmd(14, 'by', 'by (simp add: foo)', true, 0.05, 'qux', 13),
  ]
  const opts = { by: 'lemma', kinds: 'proofs', match: [], exclude: [], limit: 10, minS: 0.1 }
  const status = { name: 'T.thy', pending: false, percentage: 100 }
  const byLemma = formatProfile(commands, opts, status)
  assert.match(byLemma, /^T\.thy: 11\.1 s in all, over 9 commands; checked\./)
  assert.match(byLemma, /6\.00 s {2}foo \(line 7\); slowest: line 9, by \(metis bar\) \(4\.00 s\)\n\s+0\.50 s {2}baz/)
  assert.ok(!/qux/.test(byLemma), 'below min_s')
  assert.match(byLemma, /not counted: 5 commands outside proofs, 4\.53 s/)
  const excluding = formatProfile(commands, { ...opts, exclude: ['foo'] }, status)
  assert.ok(!/ foo \(line/.test(excluding), 'a lemma excluded by its name')
  assert.match(excluding, /qux|baz/)
  assert.match(excluding, /excluded: 2 commands, 6\.00 s \(exclude: foo\)/)
  /* foo is a name, so it is not looked for in qux's `by (simp add: foo)` */
  assert.ok(/0\.05 s {2}qux/.test(formatProfile(commands, { ...opts, exclude: ['foo'], minS: 0 }, status)))
  const byText = formatProfile(commands, { ...opts, exclude: ['metis'] }, status)
  assert.match(byText, /2\.00 s {2}foo \(line 7\); slowest: line 8, apply auto/, 'text excludes the command with it')
  const matching = formatProfile(commands, { ...opts, match: ['baz'] }, status)
  assert.match(matching, /baz/)
  assert.ok(!/ foo \(line/.test(matching), 'match keeps only the lemma named')
  const all = formatProfile(commands, { ...opts, kinds: 'all', by: 'command' }, status)
  assert.match(all, /slowest commands:\n\s+4\.00 s {2}line 9: by \(metis bar\) {2}\(in foo\)\n\s+3\.00 s {2}line 1: theory T/)
  assert.ok(!/not counted/.test(all))
  const ranged = formatProfile(commands, { ...opts, fromLine: 10 }, status)
  assert.ok(!/ foo \(line/.test(ranged) && /baz/.test(ranged), 'a range of lines')
  assert.match(formatProfile(commands, opts, { ...status, pending: true, percentage: 40 }),
    /still being checked \(40%\): the times so far/)
  pass('a profile groups by lemma, leaves out what is excluded by name or text, and sums up what it left out')

  console.log(`\n${passed} checks passed`)
  console.log('SUITE63_OK')
}

module.exports = { run }
if (require.main === module) run().catch(err => { console.error(err); process.exit(1) })
