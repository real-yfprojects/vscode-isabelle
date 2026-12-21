/* Enter after `proof` or `begin` puts in the `qed` or `end` that nothing closes yet, so
 *
 *     proof -|            becomes          proof -
 *                                            |
 *                                          qed
 *
 * Off unless `isabelle.autoCloseBlocks` is on: a closing command is not something every
 * author wants written for them. What counts as an unclosed block is src/block_text.ts's.
 */

import * as vscode from 'vscode'
import { openBlock } from './block_text'

/** Edits made but not yet applied; the tests wait for none. */
let inFlight = 0

export function blockEditsInFlight(): number {
  return inFlight
}

export function registerBlockClosing(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e => void onChange(e)))
}

/** One level of indentation in `editor`, as the editor is set to write it. */
function indentUnit(editor: vscode.TextEditor): string {
  const { insertSpaces, tabSize } = editor.options
  return insertSpaces === false ? '\t' : ' '.repeat(typeof tabSize === 'number' ? tabSize : 2)
}

async function onChange(event: vscode.TextDocumentChangeEvent): Promise<void> {
  const doc = event.document
  if (doc.languageId !== 'isabelle' || event.reason !== undefined || event.contentChanges.length !== 1) return
  const change = event.contentChanges[0]
  // Enter: a line break and the indentation of the new line, typed where nothing was selected.
  if (change.rangeLength !== 0 || !/^\r?\n[ \t]*$/.test(change.text)) return
  if (!vscode.workspace.getConfiguration('isabelle', doc).get<boolean>('autoCloseBlocks', false)) return

  const editor = vscode.window.activeTextEditor
  if (!editor || editor.document !== doc || editor.selections.length !== 1) return
  const line = change.range.start.line
  // Only at the end of the line: Enter in the middle of one splits it and opens nothing.
  if (line + 1 >= doc.lineCount || doc.lineAt(line + 1).text.trim() !== '') return
  const opener = doc.lineAt(line).text
  if (!/\b(proof|begin)\b/.test(opener)) return

  const block = openBlock(doc.getText(), line)
  if (!block) return

  const base = /^[ \t]*/.exec(opener)![0]
  const inner = block.indented ? base + indentUnit(editor) : base
  const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
  const newLine = doc.lineAt(line + 1).range
  inFlight++
  try {
    const ok = await editor.edit(b => b.replace(newLine, inner + eol + base + block.closer),
      { undoStopBefore: false, undoStopAfter: false })
    if (!ok) return
    const caret = new vscode.Position(line + 1, inner.length)
    editor.selection = new vscode.Selection(caret, caret)
  } finally {
    inFlight--
  }
}
