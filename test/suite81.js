// The `proof` that a `qed` closes, highlighted in a real editor with the prover running
// (src/proof_highlight.ts; which word pairs with which is suite80's, without an editor).
//
// What is held down, through the commands VS Code's own highlighter and hover widget use
// (`vscode.executeDocumentHighlights`, `vscode.executeHoverProvider`):
//
//   - the caret on a `qed`, or on the `proof` it closes, highlights both, also right after the
//     word; an inner pair and an outer pair are told apart;
//   - this holds while the language server answers highlights of its own: it answers a name
//     with every occurrence of it, and `proof` and `qed` with nothing, and VS Code takes the
//     first provider that answers anything -- an empty answer too -- so the server's would
//     hide ours if the client did not hand these two words to us first;
//   - a name still gets the server's occurrences, none of ours;
//   - the hover on either word says where the other is, next to the server's hover;
//   - an edit moves the pairs: a `qed` in a comment closes nothing.
const vscode = require('vscode')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const wait = ms => new Promise(r => setTimeout(r, ms))
let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

const THEORY = [
  'theory Pairs',                                // 0
  '  imports Main',                              // 1
  'begin',                                       // 2
  '',                                            // 3
  'lemma foo: "(1::nat) + 1 = 2"',               // 4
  'proof -',                                     // 5
  '  have h: "(1::nat) + 1 = 2" proof -',        // 6
  '    show ?thesis by simp',                    // 7
  '  qed',                                       // 8
  '  from h show ?thesis .',                     // 9
  'qed',                                         // 10
  '',                                            // 11
  'lemma bar: "(1::nat) + 1 = 2"',               // 12
  '  by (rule foo)',                             // 13
  '',                                            // 14
  'end',                                         // 15
  '',
]
const INNER_PROOF = THEORY[6].indexOf('proof')

async function run() {
  const ext = vscode.extensions.getExtension('yfprojects.vscode-isabelle')
  await ext.activate()

  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath
  const file = path.join(ws, 'Pairs.thy')
  fs.writeFileSync(file, THEORY.join('\n'))
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file))
  const editor = await vscode.window.showTextDocument(doc, { preview: false })
  // PIDE checks what is inside the caret's perspective.
  editor.selection = new vscode.Selection(13, 5, 13, 5)

  /** What the highlighter would draw with the caret at `line`, `col`: [line, col, line, col] each. */
  async function highlights(line, col) {
    const found = await vscode.commands.executeCommand(
      'vscode.executeDocumentHighlights', doc.uri, new vscode.Position(line, col))
    return (found || []).map(h => [h.range.start.line, h.range.start.character, h.range.end.line, h.range.end.character])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  }
  const hoverTexts = async (line, col) => {
    const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', doc.uri, new vscode.Position(line, col))
    return (hovers || []).flatMap(h => h.contents.map(c => (typeof c === 'string' ? c : c.value)))
  }

  /* The server has to be up, or what follows says nothing about it: it highlights every
     occurrence of a name, `foo` of the lemma and its use in `bar`. */
  async function serverUp() {
    let server = []
    for (const deadline = Date.now() + 240_000; Date.now() < deadline;) {
      const status = await vscode.commands.executeCommand('isabelle.serverState')
      if (status.state === 'StartFailed' || status.state === 'Stopped') {
        throw new Error(`language client state=${status.state}\nlastError: ${status.lastError}`)
      }
      server = await highlights(4, 7)
      if (server.length >= 2) break
      console.log('  ...waiting for the server to highlight a name')
      await wait(2000)
    }
    assert.deepStrictEqual(server.map(r => r[0]), [4, 13], 'the server highlights the lemma name and its use: ' + JSON.stringify(server))
    return server
  }

  const outer = [[5, 0, 5, 5], [10, 0, 10, 3]]
  const inner = [[6, INNER_PROOF, 6, INNER_PROOF + 5], [8, 2, 8, 5]]

  /** Both words, from either, with the server answering; and a name still the server's. */
  async function pairsHighlighted(server) {
    assert.deepStrictEqual(await highlights(10, 1), outer, 'caret in the qed of the outer proof')
    assert.deepStrictEqual(await highlights(5, 2), outer, 'caret in the proof it closes')
    assert.deepStrictEqual(await highlights(10, 3), outer, 'caret right after the qed')
    assert.deepStrictEqual(await highlights(5, 0), outer, 'caret before the proof')
    assert.deepStrictEqual(await highlights(8, 3), inner, 'the inner qed has the inner proof, not the outer')
    assert.deepStrictEqual(await highlights(6, INNER_PROOF + 1), inner, 'the inner proof, in the middle of its line')
    assert.deepStrictEqual(await highlights(9, 1), [], 'in the blanks before a word')
    assert.ok(!(await highlights(5, 6)).some(r => r[1] === 0), 'not one character past the word (the server answers for the `-` there)')
    const kinds = (await vscode.commands.executeCommand('vscode.executeDocumentHighlights', doc.uri, new vscode.Position(10, 1)))
      .map(h => h.kind)
    assert.deepStrictEqual(kinds, [vscode.DocumentHighlightKind.Text, vscode.DocumentHighlightKind.Text])
    assert.deepStrictEqual(await highlights(4, 7), server, 'a name keeps the server\'s occurrences')
  }

  // At once, before the server has said anything: the pair does not wait for it.
  assert.deepStrictEqual(await highlights(10, 1), outer, 'the pair is there while the server starts')

  const server = await serverUp()
  pass('the server highlights the occurrences of a name')
  await pairsHighlighted(server)
  pass('the caret on a qed or a proof highlights both, the server being up, and a name is still the server\'s')

  // The client registers its providers again when it starts, and the newest is asked first.
  await vscode.commands.executeCommand('isabelle.restartServer')
  await pairsHighlighted(await serverUp())
  pass('the same after the server restarted')

  // ---------- hover ----------
  let texts = await hoverTexts(10, 1)
  assert.ok(texts.some(t => t.includes('`qed` closes the `proof` on line 6') && t.includes('proof -')),
    'the qed says where its proof is: ' + JSON.stringify(texts))
  texts = await hoverTexts(8, 3)
  assert.ok(texts.some(t => t.includes('on line 7') && t.includes('have h: "(1::nat) + 1 = 2" proof -')),
    'the inner one says which line, and shows it: ' + JSON.stringify(texts))
  texts = await hoverTexts(5, 2)
  assert.ok(texts.some(t => t.includes('`proof` is closed by the `qed` on line 11')), 'the proof says where its qed is: ' + JSON.stringify(texts))
  texts = await hoverTexts(10, 3)
  assert.ok(!texts.some(t => t.includes('closes the `proof`')), 'the mouse on the character after the word is not on it')
  assert.ok(!(await hoverTexts(7, 6)).some(t => t.includes('`qed`')), 'no pair on another word')
  pass('hovering a proof or a qed says where the other is')

  // ---------- an edit moves the pairs ----------
  await editor.edit(b => b.replace(doc.lineAt(10).range, '(* qed *)'))
  assert.deepStrictEqual(await highlights(5, 2), [], 'a proof whose qed is a comment has no pair')
  assert.deepStrictEqual(await highlights(8, 3), inner, 'the inner pair is as it was')
  assert.ok(!(await hoverTexts(5, 2)).some(t => t.includes('is closed by')), 'nor a hover')
  await editor.edit(b => b.replace(doc.lineAt(10).range, 'qed'))
  assert.deepStrictEqual(await highlights(5, 2), outer, 'the qed written again closes it again')
  pass('the pairs follow the text')

  await editor.edit(b => b.replace(doc.validateRange(new vscode.Range(0, 0, 1e6, 0)), ''))
  await doc.save()
  console.log(passed + ' checks passed')
  console.log('SUITE81_OK')
}

module.exports = { run }
