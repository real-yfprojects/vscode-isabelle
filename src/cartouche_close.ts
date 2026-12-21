/* Symbols that bracket text close themselves: `\<open>` with `\<close>`, `\<lbrakk>` with
 * `\<rbrakk>` and the other brackets; symbols that take a cartouche get one (`\<comment>`,
 * `\<^term>` and the rest with `argument: cartouche` in etc/symbols). A closer typed in
 * front of one we put in goes over it, and Backspace on the opener of an empty pair takes
 * both away.
 *
 * The buffer holds the ASCII escape, so VS Code's own auto-closing, which pairs single
 * characters, cannot do this: the closing happens when a symbol is completed, whether by
 * its `>`, by a completion (`<<` also completes to `\<open>`) or by a shorthand such as
 * `\open`. Like VS Code with its own brackets, only the closers we put in are typed over --
 * a `\<close>` somebody wrote stays -- so each pair is remembered and kept up with every
 * edit. A pair the shorthands insert whole (`\[[`) is remembered too.
 * Backspace takes the pair when it deletes the opener in one go, as src/atomic.ts does; the
 * rare one that cuts it in two (see repairCut there) leaves the closer behind.
 * What is decided from the text alone is in cartouche_text.ts; the `‹›` glyph pair is
 * VS Code's own, in language-configuration.json.
 */

import * as vscode from 'vscode'
import { LOOKBEHIND, closingFor, isSymbolText, mayClose, pairOfText, symbolBefore } from './cartouche_text'
import { SymbolTable } from './symbols'
import { inComment } from './theory_lexer'

/** A pair we closed, or that was inserted whole: where its opener and closer start. */
interface Pair { open: number; openLength: number; close: number; closer: string }

const pairs = new Map<vscode.TextDocument, Pair[]>()

/** The closer being put in: the very next change of the document is that edit, and it is
    then that the pair exists, at the places the edit has put it. */
let pending: { doc: vscode.TextDocument; version: number; at: number; text: string; pair: Pair } | undefined

/** Edits made but not yet applied; the tests wait for none. */
let inFlight = 0

export function cartoucheEditsInFlight(): number {
  return inFlight
}

export function registerCartoucheClosing(context: vscode.ExtensionContext, table: SymbolTable): void {
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument(e => void onChange(e, table)),
    vscode.workspace.onDidCloseTextDocument(doc => pairs.delete(doc)),
  )
}

/** Where a range of `length` that started at `at` starts after `change`; none if it is touched. */
function follow(at: number, length: number, change: vscode.TextDocumentContentChangeEvent): number | undefined {
  const { rangeOffset: start, rangeLength: removed, text } = change
  if (start + removed <= at) return at + text.length - removed
  if (start < at + length) return undefined
  return at
}

const textAt = (doc: vscode.TextDocument, offset: number, length: number) =>
  doc.getText(new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + length)))

const rangeAt = (doc: vscode.TextDocument, offset: number, length: number) =>
  new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + length))

async function onChange(event: vscode.TextDocumentChangeEvent, table: SymbolTable): Promise<void> {
  const doc = event.document
  if (doc.languageId !== 'isabelle' || event.contentChanges.length === 0) return
  const mine = pending
  pending = undefined

  // Several cursors, or an edit from elsewhere: forget the pairs rather than guess.
  if (event.contentChanges.length !== 1) { pairs.delete(doc); return }
  const change = event.contentChanges[0]
  const before = pairs.get(doc) ?? []
  const after = before.flatMap(p => {
    const open = follow(p.open, p.openLength, change)
    const close = follow(p.close, p.closer.length, change)
    return open === undefined || close === undefined ? [] : [{ ...p, open, close }]
  })
  let ours = false
  if (mine && mine.doc === doc && mine.version === doc.version &&
      change.rangeOffset === mine.at && change.text === mine.text) {
    after.push(mine.pair)
    ours = true
  }
  const whole = ours ? undefined : pairOfText(change.text)
  if (whole) {
    const at = change.rangeOffset
    after.push({ open: at, openLength: whole.open.length, close: at + whole.open.length, closer: whole.close })
  }
  if (after.length) pairs.set(doc, after)
  else pairs.delete(doc)
  // Our own edit, and undo and redo, which put the text back as it was: no more to do.
  if (ours || event.reason !== undefined) return

  const editor = vscode.window.activeTextEditor
  if (!editor || editor.document !== doc || editor.selections.length !== 1) return
  const { rangeOffset: at, rangeLength, text } = change
  const end = at + text.length

  // Backspace on the opener of an empty pair we closed: the closer goes too.
  if (text === '') {
    const gone = before.find(p => p.open === at && p.openLength === rangeLength && p.close === at + rangeLength)
    if (gone && textAt(doc, at, gone.closer.length) === gone.closer) {
      await edit(editor, doc, rangeAt(doc, at, gone.closer.length), '')
    }
    return
  }

  // A symbol has just been completed, by its last `>` or all at once.
  if (text !== '>' && !isSymbolText(text)) return
  const from = Math.max(0, end - LOOKBEHIND)
  const head = textAt(doc, from, end - from)
  const symbol = symbolBefore(head, head.length)
  if (!symbol) return

  // A closer typed, completed or written by a shorthand in front of one of ours: the typed
  // one ends the pair.
  if (after.some(p => p.close === end && p.closer === symbol) && textAt(doc, end, symbol.length) === symbol) {
    await edit(editor, doc, rangeAt(doc, end, symbol.length), '')
    return
  }

  const closing = closingFor(symbol, table.get(symbol)?.argument)
  if (!closing) return
  const pos = doc.positionAt(end)
  const rest = doc.lineAt(pos.line).text.slice(pos.character)
  const setting = vscode.workspace.getConfiguration('editor', doc)
    .get<string>('autoClosingBrackets', 'languageDefined')
  if (!mayClose(closing, rest, setting) || inComment(doc.getText(), end - symbol.length)) return

  const version = doc.version
  const inside = end + closing.caret
  pending = {
    doc, version: version + 1, at: end, text: closing.text,
    pair: { open: inside - closing.open.length, openLength: closing.open.length, close: inside, closer: closing.close },
  }
  if (!await edit(editor, doc, new vscode.Range(pos, pos), closing.text) || doc.version !== version + 1) return

  // The text went in where the caret was; whether the caret moved along differs, and where
  // it sat before depends on what completed the symbol. Put it between the halves, unless
  // it was moved elsewhere in the meantime.
  const sel = editor.selection
  const now = doc.offsetAt(sel.active)
  if (sel.isEmpty && now >= end && now <= end + closing.text.length) {
    const caret = doc.positionAt(inside)
    editor.selection = new vscode.Selection(caret, caret)
  }
}

/** Replace `range`, merged into the keystroke's undo step; false if the edit lost a race. */
async function edit(editor: vscode.TextEditor, doc: vscode.TextDocument,
                    range: vscode.Range, text: string): Promise<boolean> {
  if (editor.document !== doc) return false
  inFlight++
  try {
    return await editor.edit(b => b.replace(range, text), { undoStopBefore: false, undoStopAfter: false })
  } finally {
    inFlight--
  }
}
