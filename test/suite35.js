// `\` shorthands in a real editor, typed through VS Code's own typing path (the `type`
// command), so auto-closed brackets and the rewriter's edits interleave as they do for a
// user. No prover: the symbol table, the rewriter, the hover and the completion list are
// all client-side. Also typing in general, where VS Code's own auto-closing and
// suggestion settings are what a person meets: a comment, Enter after a proof method.
const vscode = require('vscode')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const wait = ms => new Promise(r => setTimeout(r, ms))
const { rewriterSettled } = require('./settle')
let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

const LINE = 4

async function run() {
  const ext = vscode.extensions.getExtension('yfprojects.vscode-isabelle')
  await ext.activate()

  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath
  const file = path.join(ws, 'Shorth.thy')
  fs.writeFileSync(file, ['theory Shorth', '  imports Main', 'begin', '', '', '', 'end', ''].join('\n'))
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file))
  const editor = await vscode.window.showTextDocument(doc, { preview: false })

  const state = () => vscode.commands.executeCommand('isabelle.shorthandsState')

  /* Wait for the rewriter instead of sleeping a fixed time: a sleep that is too short both
     misses the expansion and loses it for good (see rewriterSettled). */
  const settle = () => rewriterSettled(doc)

  /* Type one character and wait until this document has it. The `type` command goes to
     whichever editor has focus, and this copy of the document hears of the change by a
     message of its own, so neither the command returning nor a quiet moment says the
     character is in. On Windows CI a line once read `x\` after typing `x\_1`. A keystroke
     that never arrives means focus was elsewhere: say where, refocus, and type it again.
     `\b` is Backspace. */
  async function keystroke(ch) {
    for (let tries = 0; tries < 2; tries++) {
      const before = doc.version
      if (ch === '\b') await vscode.commands.executeCommand('deleteLeft')
      else await vscode.commands.executeCommand('type', { text: ch })
      for (const deadline = Date.now() + 5_000; doc.version === before && Date.now() < deadline;) {
        await wait(25)
      }
      if (doc.version !== before) return
      const active = vscode.window.activeTextEditor
      console.log(`keystroke ${JSON.stringify(ch)} did not reach the document; the active editor ` +
        `was ${active ? active.document.uri.toString() : 'none'}; refocusing`)
      await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false })
      await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup')
    }
    throw new Error(`keystroke ${JSON.stringify(ch)} never reached the document`)
  }

  /** Clear the probe line, then type `text` one character at a time. */
  async function type(text) {
    await editor.edit(b => b.replace(doc.lineAt(LINE).range, ''))
    const start = new vscode.Position(LINE, 0)
    await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false })
    await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup')
    editor.selection = new vscode.Selection(start, start)
    const rejected = (await state()).rewritesRejected
    for (const ch of text) {
      await keystroke(ch)
      await settle()
    }
    // Cannot happen while each keystroke waits; if it does, say so instead of a bare diff.
    assert.strictEqual((await state()).rewritesRejected, rejected,
      `a rewrite was dropped as stale while typing ${JSON.stringify(text)}`)
    return { line: doc.lineAt(LINE).text, caret: editor.selection.active.character }
  }

  let r = await type('\\forall')
  if (r.line !== '\\<forall>') console.log('document now: ' + JSON.stringify(doc.getText()))
  assert.strictEqual(r.line, '\\<forall>', 'an Isabelle name still expands at once')
  pass('\\forall -> \\<forall>, as before')

  r = await type('\\all x')
  assert.strictEqual(r.line, '\\<forall> x')
  r = await type('\\ne ')
  assert.strictEqual(r.line, '\\<noteq> ', '\\ne waits (\\neg, \\neq ...) and expands on the blank')
  r = await type('\\iff')
  assert.strictEqual(r.line, '\\<longleftrightarrow>')
  pass('aliases: \\all, \\ne (on a terminator), \\iff')

  r = await type('\\<->')
  assert.strictEqual(r.line, '\\<longleftrightarrow>', '\\<-> is a key, though it starts like an escape')
  r = await type('\\<- ')
  assert.strictEqual(r.line, '\\<leftarrow> ', '\\<- waits for \\<-> and expands on the blank')
  r = await type('\\==>')
  assert.strictEqual(r.line, '\\<Longrightarrow>')
  pass('punctuation keys: \\<->, \\<-, \\==>')

  r = await type('\\<forall>')
  assert.strictEqual(r.line, '\\<forall>', 'a raw escape typed by hand is left alone')
  r = await type('x\\_1')
  assert.strictEqual(r.line, 'x\\<^sub>1')
  pass('raw escapes are untouched; \\_1 gives a subscript')

  r = await type('\\[[')
  console.log(`after \\[[: ${JSON.stringify(r)}`)
  assert.strictEqual(r.line, '\\<lbrakk>\\<rbrakk>', 'the brackets VS Code closed go with the key')
  assert.strictEqual(r.caret, '\\<lbrakk>'.length, 'the caret sits between the halves')
  await keystroke('A')
  await settle()
  assert.strictEqual(doc.lineAt(LINE).text, '\\<lbrakk>A\\<rbrakk>')
  r = await type('\\<>')
  assert.strictEqual(r.line, '\\<langle>\\<rangle>')
  assert.strictEqual(r.caret, '\\<langle>'.length)
  pass('pairs: \\[[ and \\<> leave the caret inside')

  // ---------- typing a comment, and Enter after a proof method ----------
  /* `(*` closes itself, but not as an auto-closing pair: VS Code never types over a closer
     of two characters, so the `*)` a person types to end the comment landed in front of
     the one it had inserted, `(* x *)*)`. The extension grows the comment out of the `()`
     VS Code closes instead, and takes its own `*)` away when one is typed in front of it. */
  r = await type('(*')
  assert.strictEqual(r.line, '(**)', '(* closes itself')
  assert.strictEqual(r.caret, 2, 'the caret sits inside the comment')
  r = await type('(* x *)')
  assert.strictEqual(r.line, '(* x *)', 'nothing auto-inserted is left after a typed comment')
  assert.strictEqual(r.caret, 7)
  r = await type('(* a (* b *) c *)')
  assert.strictEqual(r.line, '(* a (* b *) c *)', 'nested comments close one by one')
  r = await type('(*\b')
  assert.strictEqual(r.line, '()', 'Backspace on the star gives back the ()')
  assert.strictEqual(r.caret, 1)
  pass('(* closes with *), and typing *) goes over it')

  // A `*)` that was there before stays: only the closers put in are typed over.
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, '(* x *)'))
  editor.selection = new vscode.Selection(LINE, 5, LINE, 5)
  for (const ch of '*)') { await keystroke(ch); await settle() }
  assert.strictEqual(doc.lineAt(LINE).text, '(* x *)*)', 'a closer typed by hand is no closer of ours')

  // In a string `(*)` is HOL's multiplication, not a comment.
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, '"a  b"'))
  editor.selection = new vscode.Selection(LINE, 3, LINE, 3)
  for (const ch of '(*') { await keystroke(ch); await settle() }
  assert.strictEqual(doc.lineAt(LINE).text, '"a (*) b"', 'no closer inside a string')
  pass('closers typed by hand and (* inside a string are left alone')

  // ---------- \<open> and \<comment> close themselves (src/cartouche_close.ts) ----------
  /* The buffer holds the ASCII escape, so VS Code cannot pair it: the extension puts the
     `\<close>` in when the symbol is complete, however it was typed, and takes the one it put
     in away again when the cartouche is closed by hand or its opener deleted. */
  const OPEN = '\\<open>', CLOSE = '\\<close>'
  r = await type('\\<open>')
  assert.strictEqual(r.line, OPEN + CLOSE, 'a \\<open> typed by hand closes itself')
  assert.strictEqual(r.caret, OPEN.length, 'the caret sits between the halves')
  r = await type('\\open')
  assert.strictEqual(r.line, OPEN + CLOSE, 'so does the \\open shorthand')
  assert.strictEqual(r.caret, OPEN.length)
  r = await type('\\open x \\close')
  assert.strictEqual(r.line, `${OPEN} x ${CLOSE}`, 'a \\close typed at the end goes over the closer')
  assert.strictEqual(r.caret, r.line.length)
  r = await type('\\<open> x \\<close>')
  assert.strictEqual(r.line, `${OPEN} x ${CLOSE}`, '... also when it is typed by hand')
  r = await type('\\open a \\open b \\close \\close')
  assert.strictEqual(r.line, `${OPEN} a ${OPEN} b ${CLOSE} ${CLOSE}`, 'nested cartouches close one by one')
  assert.strictEqual(r.caret, r.line.length)
  pass('\\<open> closes with \\<close>, and typing \\<close> goes over it')

  /* Backspace next to a rendered symbol is `isabelle.deleteLeft` (src/atomic.ts), which takes
     the whole escape in one edit; elsewhere it falls through to the built-in. */
  const backspace = async () => {
    await vscode.commands.executeCommand('isabelle.deleteLeft')
    await settle()
  }
  await type('\\open')
  await backspace()
  assert.strictEqual(doc.lineAt(LINE).text, '', 'Backspace on the \\<open> of an empty cartouche takes it whole')
  assert.strictEqual(editor.selection.active.character, 0)
  await type('\\open x')
  await backspace()
  await backspace()
  assert.strictEqual(doc.lineAt(LINE).text, OPEN + CLOSE, 'one with something in it keeps its closer')
  await backspace()
  assert.strictEqual(doc.lineAt(LINE).text, '', '... until it is empty')
  pass('Backspace on an empty cartouche takes the pair')

  r = await type('\\comment')
  assert.strictEqual(r.line, `\\<comment> ${OPEN}${CLOSE}`, '\\<comment> gets its cartouche')
  assert.strictEqual(r.caret, `\\<comment> ${OPEN}`.length, 'with the caret in it')
  r = await type('\\comment note\\close')
  assert.strictEqual(r.line, `\\<comment> ${OPEN} note${CLOSE}`, 'what is typed after it goes into the cartouche')
  assert.strictEqual(r.caret, r.line.length)
  r = await type('\\<comment>')
  assert.strictEqual(r.line, `\\<comment> ${OPEN}${CLOSE}`, '... when typed by hand too')
  await type('\\comment')
  await backspace()
  assert.strictEqual(doc.lineAt(LINE).text, '\\<comment> ', 'Backspace in the empty cartouche leaves the symbol and its blank')
  pass('\\<comment> gets a cartouche to write in')

  // Where no closer is put in: a closer somebody wrote, a comment, in front of a word.
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, `${OPEN}x${CLOSE}`))
  editor.selection = new vscode.Selection(LINE, OPEN.length + 1, LINE, OPEN.length + 1)
  for (const ch of '\\close') { await keystroke(ch); await settle() }
  assert.strictEqual(doc.lineAt(LINE).text, `${OPEN}x${CLOSE}${CLOSE}`, 'a closer written by hand is no closer of ours')

  await editor.edit(b => b.replace(doc.lineAt(LINE).range, '(* a  b *)'))
  editor.selection = new vscode.Selection(LINE, 5, LINE, 5)
  for (const ch of '\\open') { await keystroke(ch); await settle() }
  assert.strictEqual(doc.lineAt(LINE).text, `(* a ${OPEN} b *)`, 'a comment has no cartouches to close')

  await editor.edit(b => b.replace(doc.lineAt(LINE).range, 'foo'))
  editor.selection = new vscode.Selection(LINE, 0, LINE, 0)
  for (const ch of '\\open') { await keystroke(ch); await settle() }
  assert.strictEqual(doc.lineAt(LINE).text, OPEN + 'foo', 'nor in front of a word')

  // Completing the symbol again, with its cartouche there already: the last > is retyped.
  const spelled = `\\<comment> ${OPEN}old${CLOSE}`
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, spelled.replace('\\<comment>', '\\<comment')))
  editor.selection = new vscode.Selection(LINE, 9, LINE, 9)
  await keystroke('>')
  await settle()
  assert.strictEqual(doc.lineAt(LINE).text, spelled, 'a \\<comment> that has its cartouche gets none')
  pass('no closer for a closer written by hand, in a comment, in front of a word or an argument')

  // The glyph is VS Code's own pair, from language-configuration.json.
  r = await type('‹a›')
  assert.strictEqual(r.line, '‹a›', 'the glyph pair closes, and › goes over its closer')
  r = await type('‹')
  assert.strictEqual(r.line, '‹›', '‹ closes itself')
  pass('‹ closes with ›')

  // ---------- the other brackets, and the symbols that take a cartouche ----------
  r = await type('\\<lbrakk>')
  assert.strictEqual(r.line, '\\<lbrakk>\\<rbrakk>', 'a bracket symbol typed by hand closes')
  assert.strictEqual(r.caret, '\\<lbrakk>'.length)
  r = await type('\\<lbrakk>A; B\\<rbrakk>')
  assert.strictEqual(r.line, '\\<lbrakk>A; B\\<rbrakk>', 'its closer goes over the one put in')
  r = await type('\\<langle>x\\<rangle>')
  assert.strictEqual(r.line, '\\<langle>x\\<rangle>')
  r = await type('\\<lfloor>x\\<rfloor> \\<lceil>y\\<rceil>')
  assert.strictEqual(r.line, '\\<lfloor>x\\<rfloor> \\<lceil>y\\<rceil>')
  r = await type('\\<lbrakk>\\<lbrakk>x\\<rbrakk>\\<rbrakk>')
  assert.strictEqual(r.line, '\\<lbrakk>\\<lbrakk>x\\<rbrakk>\\<rbrakk>', 'nested')
  pass('\\<lbrakk>, \\<langle>, \\<lfloor> ... close with their closers')

  // A pair the shorthands write whole is typed over and deleted as well.
  r = await type('\\[[A\\rbrakk')
  assert.strictEqual(r.line, '\\<lbrakk>A\\<rbrakk>', 'the closer of a \\[[ pair is typed over')
  await type('\\[[')
  await backspace()
  assert.strictEqual(doc.lineAt(LINE).text, '', 'Backspace on the \\<lbrakk> of an empty \\[[ pair takes both')
  pass('pairs written by the shorthands are typed over and deleted whole')

  r = await type('\\<^term>')
  assert.strictEqual(r.line, `\\<^term>${OPEN}${CLOSE}`, 'a symbol with argument: cartouche gets one, without a blank')
  assert.strictEqual(r.caret, '\\<^term>'.length + OPEN.length)
  r = await type('\\<^term>x\\close')
  assert.strictEqual(r.line, `\\<^term>${OPEN}x${CLOSE}`)
  assert.strictEqual(r.caret, r.line.length)
  r = await type('\\<^emph>')
  assert.strictEqual(r.line, `\\<^emph>${OPEN}${CLOSE}`)
  r = await type('x\\<^sub>')
  assert.strictEqual(r.line, 'x\\<^sub>', 'a control symbol without an argument gets none')
  r = await type('\\<forall>')
  assert.strictEqual(r.line, '\\<forall>', 'nor does an ordinary symbol')
  await type('\\<^term>')
  await backspace()
  assert.strictEqual(doc.lineAt(LINE).text, '\\<^term>', 'Backspace in the empty cartouche leaves the symbol')
  pass('\\<^term> and the other symbols with argument: cartouche get a cartouche')

  // ---------- backquotes, for fact quotations ----------
  r = await type('`')
  assert.strictEqual(r.line, '``', 'a backquote closes itself')
  r = await type('`A`')
  assert.strictEqual(r.line, '`A`', 'the closing one goes over')
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, '(* a  b *)'))
  editor.selection = new vscode.Selection(LINE, 5, LINE, 5)
  await keystroke('`')
  await settle()
  assert.strictEqual(doc.lineAt(LINE).text, '(* a ` b *)', 'but not in a comment')
  pass('` closes with `, outside comments')

  // ---------- wrap in a cartouche ----------
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, 'foo bar baz'))
  editor.selection = new vscode.Selection(LINE, 4, LINE, 7)
  await vscode.commands.executeCommand('isabelle.wrapInCartouche')
  assert.strictEqual(doc.lineAt(LINE).text, `foo ${OPEN}bar${CLOSE} baz`)
  assert.strictEqual(doc.getText(editor.selection), 'bar', 'the text stays selected, inside')
  await vscode.commands.executeCommand('isabelle.wrapInCartouche')
  assert.strictEqual(doc.lineAt(LINE).text, `foo ${OPEN}${OPEN}bar${CLOSE}${CLOSE} baz`, 'again: nested')
  editor.selection = new vscode.Selection(LINE, 0, LINE, 3)
  editor.selections = [editor.selection, new vscode.Selection(LINE, doc.lineAt(LINE).text.length - 3, LINE, doc.lineAt(LINE).text.length)]
  await vscode.commands.executeCommand('isabelle.wrapInCartouche')
  assert.strictEqual(doc.lineAt(LINE).text, `${OPEN}foo${CLOSE} ${OPEN}${OPEN}bar${CLOSE}${CLOSE} ${OPEN}baz${CLOSE}`,
    'each selection of several')
  assert.deepStrictEqual(editor.selections.map(s => doc.getText(s)), ['foo', 'baz'])
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, 'x '))
  editor.selection = new vscode.Selection(LINE, 2, LINE, 2)
  await vscode.commands.executeCommand('isabelle.wrapInCartouche')
  assert.strictEqual(doc.lineAt(LINE).text, `x ${OPEN}${CLOSE}`, 'nothing selected: an empty cartouche')
  assert.strictEqual(editor.selection.active.character, 2 + OPEN.length, 'with the caret in it')
  for (const ch of 'a\\close') { await keystroke(ch); await settle() }
  assert.strictEqual(doc.lineAt(LINE).text, `x ${OPEN}a${CLOSE}`, 'and its closer is typed over like one that closed itself')
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, 'one two'))
  const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', doc.uri,
    new vscode.Range(LINE, 0, LINE, 3), vscode.CodeActionKind.RefactorRewrite.value)
  const wrap = actions.find(a => a.title.includes('cartouche'))
  assert.ok(wrap, 'the light bulb offers it for a selection')
  const none = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', doc.uri,
    new vscode.Range(LINE, 1, LINE, 1), vscode.CodeActionKind.RefactorRewrite.value)
  assert.ok(!none.some(a => a.title.includes('cartouche')), 'and not for none')
  await vscode.workspace.applyEdit(wrap.edit)
  assert.strictEqual(doc.lineAt(LINE).text, `${OPEN}one${CLOSE} two`)
  pass('Wrap Selection in Cartouche: command, several selections, empty selection, light bulb')

  // ---------- typing \ over a selection wraps it (src/wrap.ts) ----------
  /* `\` is a surrounding pair of the language, so VS Code itself puts a backslash on each side
     of the selection and keeps the text selected; the extension then asks what to wrap in --
     here answered through a test hook, since a test cannot press keys in a pick list -- and
     swaps the backslashes for the symbol. */
  const answer = a => vscode.commands.executeCommand('isabelle.wrapTestAnswer', a)
  const surround = async (line, selections, symbol) => {
    await editor.edit(b => b.replace(doc.lineAt(LINE).range, line))
    await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false })
    await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup')
    editor.selections = selections.map(([a, b]) => new vscode.Selection(LINE, a, LINE, b))
    await wait(150)
    await answer(symbol)
    await keystroke('\\')
    await settle()
    await answer(undefined)
    return { line: doc.lineAt(LINE).text, selected: editor.selections.map(s => doc.getText(s)) }
  }

  r = await surround('foo bar baz', [[4, 7]], '\\<lbrakk>')
  assert.strictEqual(r.line, 'foo \\<lbrakk>bar\\<rbrakk> baz', 'typing \\ over a selection wraps it in what is picked')
  assert.deepStrictEqual(r.selected, ['bar'], 'and the text stays selected')
  r = await surround('foo bar baz', [[4, 7]], OPEN)
  assert.strictEqual(r.line, `foo ${OPEN}bar${CLOSE} baz`)
  r = await surround('foo bar baz', [[4, 7]], '\\<^term>')
  assert.strictEqual(r.line, `foo \\<^term>${OPEN}bar${CLOSE} baz`, 'a symbol with a cartouche argument gets one')
  r = await surround('foo bar baz', [[4, 7]], '\\<comment>')
  assert.strictEqual(r.line, `foo \\<comment> ${OPEN}bar${CLOSE} baz`)
  r = await surround(`foo ${OPEN}bar${CLOSE} baz`, [[4 + OPEN.length, 7 + OPEN.length]], '\\<lbrakk>')
  assert.strictEqual(r.line, `foo ${OPEN}\\<lbrakk>bar\\<rbrakk>${CLOSE} baz`, 'again: nested, as the text stays selected')
  pass('typing \\ over a selection wraps it in a cartouche, a bracket or a symbol with an argument')

  const items = await vscode.commands.executeCommand('isabelle.wrapTestItems')
  assert.strictEqual(items[0], OPEN, 'the list starts with the cartouche')
  assert.ok(items.includes('\\<lbrakk>') && items.includes('\\<comment>') && items.includes('\\<^term>'), 'and has the rest')

  r = await surround('foo bar baz', [[4, 7]], 'cancel')
  assert.strictEqual(r.line, 'foo bar baz', 'dismissing the list takes the backslashes away again')
  assert.deepStrictEqual(r.selected, ['bar'], 'and leaves the text selected')
  r = await surround('a b c', [[0, 1], [4, 5]], OPEN)
  assert.strictEqual(r.line, `${OPEN}a${CLOSE} b ${OPEN}c${CLOSE}`, 'every selection of several')
  assert.deepStrictEqual(r.selected, ['a', 'c'])
  pass('Esc undoes the surround; several selections are wrapped together')

  // The same edit from typing `\` at two cursors is no surround: nothing is asked or changed.
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, 'ab cd'))
  editor.selections = [new vscode.Selection(LINE, 2, LINE, 2), new vscode.Selection(LINE, 5, LINE, 5)]
  await wait(150)
  await answer(OPEN)
  await keystroke('\\')
  await settle()
  assert.strictEqual(doc.lineAt(LINE).text, 'ab\\ cd\\', 'a backslash at each cursor stays what it is')
  await answer(undefined)

  /* VS Code ends the undo step of a surround, so the wrap is a step of its own: the first undo
     goes back to what VS Code made, `\bar\`, without asking again, and the second takes the
     backslashes away. */
  await surround('foo bar baz', [[4, 7]], OPEN)
  await vscode.commands.executeCommand('undo')
  await settle()
  assert.strictEqual(doc.lineAt(LINE).text, 'foo \\bar\\ baz', 'undo goes back to the surround, and does not ask again')
  await vscode.commands.executeCommand('undo')
  await settle()
  assert.strictEqual(doc.lineAt(LINE).text, 'foo bar baz', 'and once more to before it')

  // The same choices from the palette command, for people who do not type a backslash.
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, 'foo bar baz'))
  editor.selection = new vscode.Selection(LINE, 4, LINE, 7)
  await wait(150)
  await answer('\\<langle>')
  await vscode.commands.executeCommand('isabelle.wrapIn')
  await settle()
  assert.strictEqual(doc.lineAt(LINE).text, 'foo \\<langle>bar\\<rangle> baz')
  assert.strictEqual(doc.getText(editor.selection), 'bar')
  pass('a backslash at several cursors is no surround; one undo; Wrap Selection in… from the palette')

  /* Isabelle files get suggestions on every word, so the list is open after `by simp`.
     With VS Code's default, Enter then accepts `simp` -- a no-op -- instead of breaking
     the line, and the next command lands on the same one. `smart` accepts only a
     suggestion that changes the text. */
  const editorCfg = vscode.workspace.getConfiguration('editor', { languageId: 'isabelle' })
  assert.strictEqual(editorCfg.get('acceptSuggestionOnEnter'), 'smart')
  pass('Enter accepts a suggestion only when it changes the text')

  // ---------- hover: every way to type the symbol under the mouse ----------
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, 'x \\<forall>y'))
  await settle()
  const hovers = await vscode.commands.executeCommand(
    'vscode.executeHoverProvider', doc.uri, new vscode.Position(LINE, 5))
  const text = (hovers || []).flatMap(h => h.contents).map(c => c.value ?? String(c)).join('\n')
  console.log('hover: ' + JSON.stringify(text))
  assert.ok(text.includes('`\\forall`') && text.includes('`\\all`') && text.includes('`ALL`'),
    'the hover lists the name, the shorthand and the ASCII abbrev')
  pass('hovering a symbol shows how to type it')

  // ---------- completion: shorthands are listed with their result ----------
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, '\\al'))
  await settle()
  const list = await vscode.commands.executeCommand(
    'vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(LINE, 3))
  const all = list.items.find(i => (typeof i.label === 'string' ? i.label : i.label.label) === '\\all')
  assert.ok(all, 'the \\all shorthand should be offered for \\al')
  assert.ok(all.detail.includes('∀'), `detail shows the glyph: ${all.detail}`)
  await editor.edit(b => b.replace(doc.lineAt(LINE).range, '\\[['))
  const pairs = await vscode.commands.executeCommand(
    'vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(LINE, 3))
  const brakk = pairs.items.find(i => (typeof i.label === 'string' ? i.label : i.label.label) === '\\[[')
  assert.ok(brakk && brakk.insertText instanceof vscode.SnippetString, 'a pair completes as a snippet')
  assert.strictEqual(brakk.insertText.value, '\\\\<lbrakk>$0\\\\<rbrakk>')
  pass('shorthands appear in the completion list, pairs as snippets')

  // ---------- custom shorthands ----------
  const cfg = vscode.workspace.getConfiguration('isabelle')
  await cfg.update('input.customShorthands', { cup: '∪' }, vscode.ConfigurationTarget.Global)
  // The extension hears of the new setting by an event of its own, some time after this.
  for (const deadline = Date.now() + 10_000; !(await state()).keys.includes('cup');) {
    if (Date.now() > deadline) throw new Error('the custom shorthand never took effect')
    await wait(25)
  }
  r = await type('\\cup')
  assert.strictEqual(r.line, '\\<union>', 'a custom shorthand written with a glyph types the escape')
  await cfg.update('input.customShorthands', undefined, vscode.ConfigurationTarget.Global)
  pass('custom shorthands from settings, glyph stored as escape')

  await editor.edit(b => b.replace(doc.lineAt(LINE).range, ''))
  await doc.save()
  console.log(passed + ' checks passed')
  console.log('SUITE35_OK')
}

module.exports = { run }
