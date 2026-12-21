// Enter after `proof` or `begin` writes the `qed` or `end` nothing closes yet
// (src/block_close.ts, decided by src/block_text.ts, which suite78 holds down on its own),
// in a real editor, through VS Code's own typing path so that the auto-indented line the
// Enter makes is what the extension meets. No prover.
//
// What is held down: nothing happens while isabelle.autoCloseBlocks is off, which is the
// default; on, a proof and a theory header get their closing command, indented as the
// opener, with the caret in the body (indented for a proof); a block that is closed, an
// Enter in the middle of a line and an inner proof inside an unclosed outer one are told
// right; and one undo takes back the line break and the closing command together.
const vscode = require('vscode')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const wait = ms => new Promise(r => setTimeout(r, ms))
/** The document may use CRLF (files.eol is auto: the platform's); what is held down is the text. */
const unix = text => text.replace(/\r\n/g, '\n')
const { rewriterSettled } = require('./settle')
let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

async function run() {
  const ext = vscode.extensions.getExtension('yfprojects.vscode-isabelle')
  await ext.activate()

  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath
  const file = path.join(ws, 'Blocks.thy')
  fs.writeFileSync(file, '')
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file))
  const editor = await vscode.window.showTextDocument(doc, { preview: false })

  /* One keystroke through the `type` command, which goes to whichever editor has focus; a
     keystroke that never arrives means focus was elsewhere, so refocus and type it again. */
  async function keystroke(ch) {
    for (let tries = 0; tries < 2; tries++) {
      const before = doc.version
      await vscode.commands.executeCommand('type', { text: ch })
      for (const deadline = Date.now() + 5_000; doc.version === before && Date.now() < deadline;) {
        await wait(25)
      }
      if (doc.version !== before) return
      await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false })
      await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup')
    }
    throw new Error('Enter never reached the document')
  }

  const cfg = vscode.workspace.getConfiguration('isabelle')
  async function autoClose(on) {
    await cfg.update('autoCloseBlocks', on, vscode.ConfigurationTarget.Global)
    for (const deadline = Date.now() + 10_000;
         vscode.workspace.getConfiguration('isabelle').get('autoCloseBlocks') !== (on ?? false);) {
      if (Date.now() > deadline) throw new Error('the setting never took effect')
      await wait(25)
    }
  }

  /** Put `lines` in the document, the caret at `line`, `column` (the end of the line if
      none), press Enter, and say what is there then. */
  async function enter(lines, line, column) {
    await editor.edit(b => b.replace(doc.validateRange(new vscode.Range(0, 0, 1e6, 0)), lines.join('\n')))
    await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false })
    await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup')
    const col = column ?? lines[line].length
    editor.selection = new vscode.Selection(line, col, line, col)
    await keystroke('\n')
    await rewriterSettled(doc)
    const active = editor.selection.active
    return { text: unix(doc.getText()), line: active.line, column: active.character }
  }

  const unit = editor.options.insertSpaces === false ? '\t' : ' '.repeat(editor.options.tabSize)

  // ---------- off by default ----------
  assert.strictEqual(cfg.inspect('autoCloseBlocks').defaultValue, false, 'off unless asked for')
  await autoClose(false)
  let r = await enter(['lemma "P"', 'proof -'], 1)
  assert.ok(!r.text.includes('qed'), 'nothing is written while the setting is off: ' + JSON.stringify(r.text))
  pass('autoCloseBlocks is off by default and then does nothing')

  await autoClose(true)

  // ---------- proof ----------
  r = await enter(['lemma "P"', 'proof -'], 1)
  assert.strictEqual(r.text, `lemma "P"\nproof -\n${unit}\nqed`, 'a proof gets its qed, the body indented')
  assert.deepStrictEqual([r.line, r.column], [2, unit.length], 'the caret is in the body')
  r = await enter(['lemma "P"', 'proof (induct n)'], 1)
  assert.strictEqual(r.text, `lemma "P"\nproof (induct n)\n${unit}\nqed`, 'with a method')
  r = await enter(['lemma "P"', '  proof -'], 1)
  assert.strictEqual(r.text, `lemma "P"\n  proof -\n  ${unit}\n  qed`, 'indented as the proof is')
  pass('Enter after proof writes qed')

  r = await enter(['lemma "P"', 'proof -', '  show P by simp', 'qed'], 1)
  assert.ok(!r.text.includes('qed\nqed'), 'a closed proof gets no second qed: ' + JSON.stringify(r.text))
  assert.strictEqual(r.text.match(/qed/g).length, 1)
  r = await enter(['lemma "P"', 'proof -', '(* qed *)'], 1)
  assert.strictEqual(r.text.match(/qed/g).length, 2, 'a qed in a comment does not close it')
  r = await enter(['lemma "P"', 'proof -', '  show P by simp'], 1)
  assert.ok(!r.text.includes('qed'), 'a proof with its steps below would have them left outside: ' + JSON.stringify(r.text))
  r = await enter(['lemma "P"', 'proof -', 'lemma "Q"', 'by simp'], 1)
  assert.strictEqual(r.text, `lemma "P"\nproof -\n${unit}\nqed\nlemma "Q"\nby simp`, 'but a new lemma below is no body')
  r = await enter(['lemma "P"', 'proof - x'], 1, 'proof -'.length)
  assert.ok(!r.text.includes('qed'), 'Enter in the middle of a line opens nothing: ' + JSON.stringify(r.text))
  r = await enter(['lemma "P"', 'proof -', '  have Q', '  proof -'], 3)
  assert.strictEqual(r.text, `lemma "P"\nproof -\n  have Q\n  proof -\n  ${unit}\n  qed`,
    'an inner proof gets its own qed, below it and at its indentation')
  assert.deepStrictEqual([r.line, r.column], [4, 2 + unit.length])
  pass('no qed for a closed proof, in the middle of a line or for a qed in a comment')

  // ---------- begin ----------
  r = await enter(['theory T imports Main begin'], 0)
  assert.strictEqual(r.text, 'theory T imports Main begin\n\nend', 'a theory header gets its end')
  assert.deepStrictEqual([r.line, r.column], [1, 0], 'the body is not indented')
  r = await enter(['theory T', '  imports Main', 'begin'], 2)
  assert.strictEqual(r.text, 'theory T\n  imports Main\nbegin\n\nend', 'begin on a line of its own')
  r = await enter(['theory T imports Main begin', '', 'end'], 0)
  assert.strictEqual(r.text, 'theory T imports Main begin\n\n\nend', 'a theory that has its end gets no second')
  r = await enter(['theory T imports Main begin', 'context c begin', 'end'], 1)
  assert.strictEqual(r.text, 'theory T imports Main begin\ncontext c begin\n\nend',
    'a context that the end below closes gets none')
  r = await enter(['theory T imports Main begin', 'lemma "P"', 'by simp'], 0)
  assert.ok(!r.text.includes('end'), 'nor a theory with its body below: ' + JSON.stringify(r.text))
  pass('Enter after begin writes end')

  // ---------- undo ----------
  const before = ['lemma "P"', 'proof -']
  await enter(before, 1)
  await vscode.commands.executeCommand('undo')
  await rewriterSettled(doc)
  assert.strictEqual(unix(doc.getText()), before.join('\n'), 'one undo takes back the line break and the qed')
  pass('one undo takes back the Enter and the closing command')

  await autoClose(undefined)
  await editor.edit(b => b.replace(doc.validateRange(new vscode.Range(0, 0, 1e6, 0)), ''))
  await doc.save()
  console.log(passed + ' checks passed')
  console.log('SUITE79_OK')
}

module.exports = { run }
