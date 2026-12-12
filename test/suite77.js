// Go to definition from the infoview, end to end: a name in the goals followed to where it
// is defined.
//
// The goals of a lemma name a constant of the theory being edited (`twice`) and one of the
// library (`rev`). The prover reports the first by the id of its command, with no file, and
// the second by its place in a file of the distribution. This suite does what a Ctrl+click
// does -- isabelle.infoviewClickDefinition posts the message the page's click handler would
// for the name shown -- and checks where the caret ends up:
//
//   - `twice`: in the theory, on the name in its `definition`, not at the start of the line;
//   - `m`, which a lemma `fixes`: on the name in that `fixes`;
//   - `rev`: in the library's List.thy, on the name in the line that defines it.
//
// First against the stock server, whose YXML the client renders itself (pide_html.ts), then
// against the extended server when its jar is built (test/server_target.js), which makes the
// same links server-side (Pretty_Text_Panel.html). Isabelle2025-2's own server has no such
// links, so only the extended one is run there. suite76 holds the page's side, Ctrl or Cmd.
const vscode = require('vscode')
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const target_ = require('./server_target')
const { findIsabelleHome } = require('../out/isabelle.js')

const EXT_ID = 'yfprojects.vscode-isabelle'
const wait = ms => new Promise(r => setTimeout(r, ms))
let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

const infoview = () => vscode.commands.executeCommand('isabelle.infoviewState')
const definitions = () => vscode.commands.executeCommand('isabelle.infoviewDefinitions')
const text = html => String(html ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
/* The text as it reads: the tags between the words of a term take no space with them. */
const flat = html => String(html ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()

/** Polls until `fn` gives something, and says what it last saw if it never does. */
async function until(what, fn, timeoutMs = 120000, show = () => undefined) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const v = await fn()
      if (v) return v
    } catch { /* not registered yet */ }
    await wait(500)
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}; last: ` +
    JSON.stringify(await show()))
}

const lastSeen = async () => {
  const s = await infoview()
  return { mode: s?.mode, goals: text(s?.live?.goals).slice(0, 200),
    links: (await definitions())?.map(d => `${d.command}:${d.text}`) }
}

const caret = () => {
  const e = vscode.window.activeTextEditor
  return e && { file: e.document.uri.fsPath, line: e.selection.active.line,
    character: e.selection.active.character, text: e.document.lineAt(e.selection.active.line).text }
}

const WRITTEN_SETTINGS = ['home', 'extendedServer', 'autoStart']

async function run() {
  try { await drive() }
  finally {
    const cfg = vscode.workspace.getConfiguration('isabelle')
    for (const key of WRITTEN_SETTINGS) {
      try { await cfg.update(key, undefined, vscode.ConfigurationTarget.Workspace) }
      catch { /* leaving one behind must not mask the real failure */ }
    }
  }
}

async function drive() {
  let identifier = ''
  try {
    identifier = fs.readFileSync(path.join(findIsabelleHome(), 'etc', 'ISABELLE_IDENTIFIER'),
      'utf8').trim()
  } catch { /* no Isabelle found: the start below says so */ }

  const cfg = vscode.workspace.getConfiguration('isabelle')
  await cfg.update('autoStart', true, vscode.ConfigurationTarget.Workspace)
  await vscode.extensions.getExtension(EXT_ID).activate()

  if (identifier === 'Isabelle2025-2') {
    console.log('SKIP (stock): Isabelle2025-2\'s own server makes no definition links')
  } else {
    await cfg.update('extendedServer', false, vscode.ConfigurationTarget.Workspace)
    await vscode.commands.executeCommand('isabelle.restartServer')
    await phase('stock', 'Goto_Stock')
  }

  const target = target_.resolve()
  if (!target) {
    console.log('SKIP (extended): ' + target_.skipReason())
  } else {
    console.log(target.label)
    await vscode.commands.executeCommand('workbench.action.closeAllEditors')
    await target_.apply(target, vscode.ConfigurationTarget.Workspace)
    await vscode.commands.executeCommand('isabelle.restartServer')
    await phase('extended', 'Goto_Extended')
  }

  console.log(`\n${passed} checks passed`)
  console.log('SUITE77_OK')
}

async function phase(mode, theory) {
  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath
  const file = path.join(ws, `${theory}.thy`)
  const DEFINITION = 4, LEMMA = 6, LOCAL = 9
  fs.writeFileSync(file, [
    `theory ${theory}`,                                       // 0
    '  imports Main',                                         // 1
    'begin',                                                  // 2
    '',                                                       // 3
    'definition twice :: "nat \\<Rightarrow> nat" where "twice n = n + n"', // 4
    '',                                                       // 5
    'lemma "twice (length (rev [True])) = 2"',                // 6
    '  oops',                                                 // 7
    '',                                                       // 8
    'lemma fixes m :: nat shows "twice m = m + m"',           // 9
    '  oops',                                                 // 10
    '',                                                       // 11
    'end',                                                    // 12
    '',
  ].join('\n'), 'utf8')

  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file))
  const editor = await vscode.window.showTextDocument(doc, { preview: false })
  await vscode.commands.executeCommand('isabelle-infoview.focus')
  await vscode.window.showTextDocument(doc, { preview: false })
  editor.selection = new vscode.Selection(LEMMA, 8, LEMMA, 8)

  const linkedTo = (...wanted) => async () => {
    const s = await infoview()
    if (s?.mode !== mode) return undefined
    const names = ((await definitions()) ?? []).map(d => d.text)
    return wanted.every(n => names.includes(n)) ? names : undefined
  }
  const linked = linkedTo('twice', 'length', 'rev')

  // --- the names of the goal are links ---
  const names = await until(`the goal's names as links (${mode})`, linked, 240000, lastSeen)
  assert.ok(names.length >= 3)
  const shown = await infoview()
  assert.match(flat(shown.live.goals), /twice \(length \(rev \[True\]\)\) = 2/)
  pass(`${mode}: the names of the goal are definition links`)

  // --- a name of the theory being edited ---
  const clicked = await vscode.commands.executeCommand('isabelle.infoviewClickDefinition', '^twice$')
  assert.ok(clicked, 'the click found the name')
  const here = await until(`the caret at the definition (${mode})`, () => {
    const c = caret()
    return c && c.file === file && c.line === DEFINITION && c.character === c.text.indexOf('twice')
      ? c : undefined
  }, 30000, () => caret())
  assert.strictEqual(here.character, here.text.indexOf('twice'),
    'on the name in the definition, not at the start of its line')
  pass(`${mode}: a name of the theory goes to its definition, on the name (${clicked.command})`)

  // --- a name the proof fixes ---
  /* The prover marks a variable that `fixes` introduces, like an obtained or a skolem one,
     as an entity with the command that introduced it; a variable that a binder binds (`∀z`,
     `⋀z`) has none, and so no link. */
  const inLemma = await vscode.window.showTextDocument(doc, { preview: false })
  inLemma.selection = new vscode.Selection(LOCAL, 10, LOCAL, 10)
  await until(`the fixed variable as a link (${mode})`, linkedTo('twice', 'm'), 120000, lastSeen)
  assert.match(flat((await infoview()).live.goals), /twice m = m \+ m/)
  const fixed = await vscode.commands.executeCommand('isabelle.infoviewClickDefinition', '^m$')
  assert.ok(fixed, 'the click found the name')
  const fixes = await until(`the caret at the fixed variable (${mode})`, () => {
    const c = caret()
    return c && c.file === file && c.line === LOCAL && c.character === c.text.indexOf('m ::')
      ? c : undefined
  }, 30000, () => caret())
  assert.ok(fixes)
  pass(`${mode}: a variable that the lemma fixes goes to where it is fixed (${fixed.command})`)

  // --- a name of the library ---
  /* The stock server's goto_source_file reads the file to find the column of the offset, and
     on Windows hands its platform path (`C:\...`) to Path.explode, which refuses it: a name
     of the library is never followed, and the server says nothing. The extended server
     keeps the path as a standard one (hyperlink_source_file in language_server.scala). */
  if (mode === 'stock' && process.platform === 'win32') {
    console.log('SKIP (stock, library name): Isabelle2026\'s goto_source_file refuses a Windows path')
  } else {
    const back = await vscode.window.showTextDocument(doc, { preview: false })
    back.selection = new vscode.Selection(LEMMA, 8, LEMMA, 8)
    await until(`the goal's names as links again (${mode})`, linked, 120000, lastSeen)
    const library = await vscode.commands.executeCommand('isabelle.infoviewClickDefinition', '^rev$')
    assert.ok(library, 'the click found the name')
    console.log(`  rev: ${library.command} ${library.arg}`)
    /* The caret is where the extension puts it after it has shown the document (caret.ts), so
       List.thy is the active editor, at 0:0, for a moment before the caret reaches the name:
       wait for the name, not for the file. */
    const there = await until(`the caret on rev in List.thy (${mode})`, () => {
      const c = caret()
      return c && path.basename(c.file) === 'List.thy' && c.text.slice(c.character).startsWith('rev')
        ? c : undefined
    }, 60000, () => caret())
    assert.ok(there.line > 0, `in the line that defines rev: ${JSON.stringify(there)}`)
    pass(`${mode}: a name of the library goes to its definition in List.thy, on the name (${library.command})`)
  }

  await vscode.commands.executeCommand('workbench.action.closeAllEditors')
}

module.exports = { run }
