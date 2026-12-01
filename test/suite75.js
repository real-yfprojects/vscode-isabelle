// Choosing the installation and the session image, the way a developer of Isabelle works.
//
// From Larry Paulson's feedback: an `export ISABELLE_HOME=` to a repository clone "seemed
// to have no effect" -- isabelle.home, set long before, silently won -- and he wanted to
// open any session's ROOT file and boot with that session's requirements from there.
//
//   1. $ISABELLE_HOME names a distribution, the setting another: the status bar's tooltip
//      names the installation in use and says the variable is not used.
//   2. A ROOT file outside the workspace, open in an editor, gets a CodeLens above each of
//      its sessions, which the session picker counts too.
//   3. Choosing one of those sessions with a server running builds the new image beside
//      that server, which keeps running; only then do the settings change and the server
//      restart on the new image.
//
// runAll starts it without theories, so the variable and the setting are in place before
// activation.
const vscode = require('vscode')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { findIsabelleHome } = require('../out/isabelle.js')
const { escapeMarkdown } = require('../out/status_items.js')

const EXT_ID = 'yfprojects.vscode-isabelle'
const wait = ms => new Promise(r => setTimeout(r, ms))
let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

async function until(what, seconds, probe, interval = 500) {
  const deadline = Date.now() + seconds * 1000
  let last
  while (Date.now() < deadline) {
    last = await probe()
    if (last) return last
    await wait(interval)
  }
  throw new Error(`timed out after ${seconds}s: ${what} (last: ${JSON.stringify(last)})`)
}

async function run() {
  try { await drive() } catch (err) {
    console.error('SUITE75 FAILED: ' + (err && err.stack || err))
    throw err
  }
}

const cfg = () => vscode.workspace.getConfiguration('isabelle')
const status = () => vscode.commands.executeCommand('isabelle.statusBarState')
const server = () => vscode.commands.executeCommand('isabelle.serverState')

async function drive() {
  const ext = vscode.extensions.getExtension(EXT_ID)
  assert.ok(!ext.isActive, 'nothing has activated the extension yet')

  let home
  try { home = findIsabelleHome() } catch {
    console.log('SKIP: no Isabelle distribution here')
    return finish()
  }
  console.log(`isabelle: ${home}`)

  // --- 1. $ISABELLE_HOME overridden by the setting ------------------------------------
  // A distribution as far as the lookup can tell; it is never started.
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'isabelle-clone-'))
  fs.mkdirSync(path.join(other, 'bin'))
  fs.mkdirSync(path.join(other, 'etc'))
  fs.writeFileSync(path.join(other, 'bin', 'isabelle'), '#!/usr/bin/env bash\nexit 1\n')
  fs.writeFileSync(path.join(other, 'etc', 'symbols'), '')
  const savedEnv = process.env.ISABELLE_HOME
  process.env.ISABELLE_HOME = other
  await cfg().update('home', home, vscode.ConfigurationTarget.Workspace)

  // --- 2. a ROOT outside the workspace --------------------------------------------------
  const loose = fs.mkdtempSync(path.join(os.tmpdir(), 'loose-root-'))
  const rootFile = path.join(loose, 'ROOT')
  fs.writeFileSync(rootFile,
    'chapter Test\n\n(* two sessions, (* nested *) comment *)\n' +
    'session Loose_A = HOL +\n  theories A\n\n' +
    // Its own directory: Isabelle rejects two sessions in one ("Duplicate use of directory").
    'session Loose_B in B = Loose_A +\n  theories B\n')
  fs.writeFileSync(path.join(loose, 'A.thy'), 'theory A imports Main begin\nlemma "True" by simp\nend\n')
  fs.mkdirSync(path.join(loose, 'B'))
  fs.writeFileSync(path.join(loose, 'B', 'B.thy'), 'theory B imports Loose_A.A begin\nend\n')
  const rootUri = vscode.Uri.file(rootFile)
  const rootDoc = await vscode.workspace.openTextDocument(rootUri)
  await vscode.window.showTextDocument(rootDoc)
  assert.strictEqual(rootDoc.languageId, 'isabelle-root')
  await until('opening a ROOT file to activate the extension', 60, () => ext.isActive)
  pass('a ROOT file is an Isabelle ROOT document, and opening one activates the extension')

  const tip = await until('the tooltip to name the installation', 60, async () => {
    const s = await status()
    return s && String(s.tooltip).includes('Installation:') && String(s.tooltip)
  })
  assert.ok(tip.includes(escapeMarkdown(home)), `the installation's path: ${tip}`)
  assert.ok(tip.includes(escapeMarkdown('from isabelle.home')), tip)
  assert.ok(tip.includes('Not used') && tip.includes(escapeMarkdown(other)) &&
    tip.includes('isabelle.home takes precedence'), `the variable passed over: ${tip}`)
  assert.ok(tip.includes('(command:isabelle.selectInstallation)'))
  pass('the tooltip names the installation, its source, and the $ISABELLE_HOME it overrode')

  const commands = await vscode.commands.getCommands(true)
  for (const c of ['isabelle.selectInstallation', 'isabelle.useRootSession',
    'isabelle.useSessionImage', 'isabelle.cancelSessionSwitch']) {
    assert.ok(commands.includes(c), `${c} is registered`)
  }
  pass('the installation and session commands are registered')

  const lenses = await until('the CodeLens above each session', 60, async () => {
    const l = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', rootUri, 10)
    return l && l.length >= 4 && l
  })
  const forA = lenses.filter(l => l.range.start.line === 3)
  const forB = lenses.filter(l => l.range.start.line === 6)
  assert.strictEqual(forA.length, 2, `two lenses on the line of "session Loose_A": ${JSON.stringify(lenses.map(l => [l.range.start.line, l.command && l.command.title]))}`)
  assert.strictEqual(forB.length, 2)
  const editA = forA.find(l => /Edit Loose_A: boot with its requirements/.test(l.command.title))
  assert.ok(editA, forA.map(l => l.command.title).join(' | '))
  assert.strictEqual(editA.command.command, 'isabelle.useSessionImage')
  assert.deepStrictEqual(editA.command.arguments.slice(1), ['Loose_A', true])
  assert.strictEqual(path.resolve(editA.command.arguments[0]).toLowerCase(), path.resolve(rootFile).toLowerCase())
  assert.ok(forA.some(l => /Boot with Loose_A itself/.test(l.command.title)))
  pass('a loose ROOT file gets a CodeLens per session: its requirements, or itself')

  // --- 3. switching in the background ---------------------------------------------------
  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath
  const probe = path.join(ws, 'Probe.thy')
  fs.copyFileSync(path.join(__dirname, 'workspace', 'Probe.thy'), probe)
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(probe)))
  await until('the server to start', 300, async () => {
    const s = await server()
    if (s.state === 'StartFailed') throw new Error(`the server failed to start: ${s.lastError}`)
    return s.state === 'Running'
  }, 1000)
  const before = { logic: cfg().get('logic'), requirements: cfg().get('logicRequirements') }
  pass('a server runs on the configured image')

  const switching = vscode.commands.executeCommand('isabelle.useSessionImage', rootFile, 'Loose_A', true)
  const during = await until('the background build to show', 60, async () => {
    const s = await status()
    return s && s.next === 'Loose_A (requirements)' && s
  }, 200)
  assert.ok(String(during.text).includes('building Loose_A (requirements)'), during.text)
  assert.strictEqual((await server()).state, 'Running', 'the running server keeps going')
  assert.strictEqual(cfg().get('logic'), before.logic, 'the settings wait for the build')
  const building = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', rootUri, 10)
  assert.ok(building.some(l => l.command && /Building Loose_A \(requirements\)/.test(l.command.title)),
    building.map(l => l.command && l.command.title).join(' | '))
  pass('while the new image builds, the old server keeps running and the settings stay')

  await switching
  assert.strictEqual(cfg().get('logic'), 'Loose_A')
  assert.strictEqual(cfg().get('logicRequirements'), true)
  assert.ok((cfg().get('sessionDirs') || []).some(d => path.resolve(d).toLowerCase() === loose.toLowerCase()),
    `the loose ROOT's folder is registered: ${JSON.stringify(cfg().get('sessionDirs'))}`)
  await until('the server to run on the new image', 300, async () => {
    const [s, b] = [await server(), await status()]
    if (s.state === 'StartFailed') throw new Error(`the server failed to restart: ${s.lastError}`)
    return s.state === 'Running' && b.next === undefined && String(b.text).includes('Loose_A')
  }, 1000)
  const after = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', rootUri, 10)
  assert.ok(after.some(l => l.range.start.line === 3 && /in use/.test(l.command.title)),
    after.map(l => l.command && l.command.title).join(' | '))
  pass('once built, the settings change and the server restarts on the new image')

  if (savedEnv === undefined) delete process.env.ISABELLE_HOME
  else process.env.ISABELLE_HOME = savedEnv
  for (const d of [other, loose]) fs.rmSync(d, { recursive: true, force: true })
  finish()
}

function finish() {
  console.log(passed + ' checks passed')
  console.log('SUITE75_OK')
}

module.exports = { run }
