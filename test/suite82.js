// Freeing the prover's memory: `ML_Heap.share_common_data`, from the palette and from the
// status bar tooltip (src/memory.ts; the tooltip's text is suite41's).
//
//   - the command is contributed to the palette and registered;
//   - against a stock server, which has no message for it, the tooltip offers no link and the
//     command refuses, rather than sending something that is only logged as ignored;
//   - against the extended server the link is there, the command asks the prover, the server
//     receives the notification and does not log it as ignored, and the prover goes on
//     checking afterwards -- a theory edited after the call still gets its errors.
//
// What the sharing does to the heap is Poly/ML's, and not measured here; Isabelle/jEdit's
// Monitor makes the same protocol call. The server's own log (-L) is the witness that the
// request got there.
//
// The second half needs the extended server and skips itself without its jar; see
// test/server_target.js.
const vscode = require('vscode')
const target_ = require('./server_target')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const EXT_ID = 'yfprojects.vscode-isabelle'
const COMMAND = 'isabelle.shareCommonData'
const LINK = `[Free memory](command:${COMMAND})`
const wait = ms => new Promise(r => setTimeout(r, ms))
let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

async function until(what, seconds, probe, interval = 2000) {
  const deadline = Date.now() + seconds * 1000
  let last
  while (Date.now() < deadline) {
    last = await probe()
    if (last) return last
    console.log(`  ...${what} (${Math.round((deadline - Date.now()) / 1000)}s left)`)
    await wait(interval)
  }
  throw new Error(`timed out after ${seconds}s: ${what}`)
}

const status = () => vscode.commands.executeCommand('isabelle.statusBarState')
const serverState = () => vscode.commands.executeCommand('isabelle.serverState')
const running = s => s && s.state === 'Running' ? s : undefined

async function run() {
  const ext = vscode.extensions.getExtension(EXT_ID)
  await ext.activate()

  const contributed = ext.packageJSON.contributes.commands.find(c => c.command === COMMAND)
  assert.ok(contributed, `${COMMAND} is contributed to the palette`)
  assert.ok(/^Isabelle: /.test(contributed.title) && /memory/i.test(contributed.title),
    `a title one can find by searching for memory: ${contributed.title}`)
  assert.ok((await vscode.commands.getCommands(true)).includes(COMMAND), `${COMMAND} is registered`)
  pass('the command is in the palette and registered')

  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath
  const file = path.join(ws, 'Share.thy')
  const theory = errors => [
    'theory Share',
    '  imports Main',
    'begin',
    '',
    'lemma ok: "(1::nat) + 1 = 2" by simp',
    ...errors.map((n, i) => `lemma bad${i}: "(1::nat) + 1 = ${n}" by simp`),
    '',
    'end',
    '',
  ].join('\n')
  fs.writeFileSync(file, theory([3]), 'utf8')

  // The server starts with the first theory that is open.
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file))
  await vscode.window.showTextDocument(doc, { preview: false })

  // --- a stock server cannot do it ----------------------------------------------------
  const stock = await until('the standard server', 240, async () => running(await serverState()))
  assert.ok(!stock.extendedJar, 'nothing has turned the extended server on yet')
  const snap = await until('the status item to say running', 60, async () => {
    const s = await status()
    return s && s.server === 'running' && s
  })
  assert.strictEqual(snap.canFreeMemory, false, 'a stock server has no message for it')
  assert.ok(!snap.tooltip.includes(COMMAND), `no link: ${snap.tooltip}`)
  assert.strictEqual(await vscode.commands.executeCommand(COMMAND), false,
    'the command refuses, and says why in a message')
  pass('a stock server: no link, and the command refuses')

  // --- the extended server ------------------------------------------------------------
  const target = target_.resolve()
  if (!target || !target.extended) {
    console.log('SKIP: the extended server is not built (scripts/build-server-jar.sh); ' +
      'the rest needs it')
    console.log(passed + ' checks passed')
    console.log('SUITE82_OK')
    return
  }
  console.log(target.label)

  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'isa-share-')), 'server.log')
  const cfg = vscode.workspace.getConfiguration('isabelle')
  await cfg.update('serverArgs', ['-L', logFile], vscode.ConfigurationTarget.Global)
  await target_.apply(target)
  try {
    await vscode.commands.executeCommand('isabelle.restartServer')
    const server = await until('the extended server', 300, async () => {
      const s = running(await serverState())
      return s && target_.matches(s, target) && s
    })
    assert.ok(server)
    const errors = () => vscode.languages.getDiagnostics(doc.uri)
      .filter(d => d.severity === vscode.DiagnosticSeverity.Error)
    await until('the first error to be reported', 180, async () => errors().length >= 1)

    const now = await status()
    assert.strictEqual(now.canFreeMemory, true, 'the server says it knows the message')
    assert.ok(now.tooltip.includes(LINK), `the tooltip links the command: ${now.tooltip}`)
    pass('the extended server: the tooltip offers Free memory')

    assert.strictEqual(await vscode.commands.executeCommand(COMMAND), true, 'the prover was asked')
    const logged = await until('the server to log the request', 30, async () => {
      let text
      try { text = fs.readFileSync(logFile, 'utf8') } catch { return undefined }
      const at = text.indexOf('PIDE/ml_share_common_data')
      return at < 0 ? undefined : text.slice(at)
    }, 500)
    // What follows the request, up to the next message that came in: an unhandled one is
    // answered with "IGNORED" there.
    const after = logged.split(/\r?\n/).slice(1)
    const next = after.findIndex(l => l.startsWith('IN:'))
    const reply = (next < 0 ? after : after.slice(0, next)).join('\n')
    assert.ok(!reply.includes('IGNORED'), `the server knows the message: ${reply}`)
    pass('the command reaches the server, which handles it')

    // The prover is still there: an edit made after the call is checked, and its error
    // comes back.
    const edit = new vscode.WorkspaceEdit()
    edit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), theory([3, 4]))
    await vscode.workspace.applyEdit(edit)
    await until('the prover to report both errors after the call', 180, async () => errors().length >= 2)
    assert.strictEqual(await vscode.commands.executeCommand(COMMAND), true, 'and it can be asked again')
    pass('the prover goes on checking after the request, and can be asked again')

    await vscode.window.showTextDocument(doc)
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor')
  } finally {
    await cfg.update('serverArgs', undefined, vscode.ConfigurationTarget.Global)
    await target_.reset(target)
  }

  console.log(passed + ' checks passed')
  console.log('SUITE82_OK')
}

module.exports = { run }
