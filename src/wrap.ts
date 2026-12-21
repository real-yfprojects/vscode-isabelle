/* Wrap the selection in a cartouche, a bracket symbol or a symbol that takes a cartouche.
 *
 *   - Typing `\` over a selection: `\` is a surrounding pair of the language (see
 *     language-configuration.json), so VS Code itself puts a backslash on each side and keeps
 *     the text selected -- `bar` becomes `\bar\`. A pick list then asks what to wrap in, and
 *     the two backslashes become `\<lbrakk>`...`\<rbrakk>`, `\<open>`...`\<close>`,
 *     `\<^term>\<open>`...`\<close>` or what was picked; Esc takes them away again. Typing a
 *     symbol's name instead cannot work: the first letter would replace the selection.
 *     `editor.autoSurround: never` turns this off, and `\` then replaces a selection.
 *   - "Wrap Selection in Cartouche" and "Wrap Selection in...", in the palette, the editor's
 *     context menu and the light bulb. With nothing selected they write an empty pair and
 *     put the caret in it.
 *
 * The text stays selected inside, so wrapping again nests. What is decided from offsets
 * alone is in wrap_text.ts.
 */

import * as vscode from 'vscode'
import { CLOSE, OPEN } from './cartouche_text'
import { SymbolTable } from './symbols'
import { WrapChoice, Replacement, surroundedRanges, wrapChoices, wrapped } from './wrap_text'

export const WRAP_COMMAND = 'isabelle.wrapInCartouche'
export const WRAP_IN_COMMAND = 'isabelle.wrapIn'

const CARTOUCHE: WrapChoice = { symbol: OPEN, before: OPEN, after: CLOSE }

/** Surrounds and wraps made but not finished; the tests wait for none. */
let inFlight = 0

export function wrapEditsInFlight(): number {
  return inFlight
}

/** For the tests, which cannot press keys in a pick list: the symbol it is to answer with
    (or `cancel`), and the labels it was shown. */
let testAnswer: string | undefined
let testItems: string[] = []

export function registerWrap(
  context: vscode.ExtensionContext,
  selector: vscode.DocumentSelector,
  table: SymbolTable,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(WRAP_COMMAND, () => wrapSelections(CARTOUCHE)),
    vscode.commands.registerCommand(WRAP_IN_COMMAND, async () => {
      const editor = vscode.window.activeTextEditor
      if (!editor || editor.document.languageId !== 'isabelle') return
      const choice = await choose(table)
      if (choice) await wrapSelections(choice)
    }),
    vscode.languages.registerCodeActionsProvider(selector, new WrapActions(),
      { providedCodeActionKinds: [vscode.CodeActionKind.RefactorRewrite] }),
    vscode.workspace.onDidChangeTextDocument(e => onSurround(e, table)),
    vscode.commands.registerCommand('isabelle.wrapTestAnswer', (answer: string | undefined) => { testAnswer = answer }),
    vscode.commands.registerCommand('isabelle.wrapTestItems', () => testItems),
  )
}

/** Ask what to wrap in; undefined if the pick list is dismissed. */
async function choose(table: SymbolTable): Promise<WrapChoice | undefined> {
  const choices = wrapChoices(table.entries)
  if (testAnswer !== undefined) {
    const answer = testAnswer
    testAnswer = undefined
    testItems = choices.map(c => c.symbol)
    return choices.find(c => c.symbol === answer)
  }
  const items = choices.map(c => ({
    label: `${table.decode(c.before)} … ${table.decode(c.after)}`,
    // The escapes, and the ways to type the symbol, so that `lbrakk` and `[|` both find it.
    description: [`${c.before} … ${c.after}`, ...(table.get(c.symbol)?.abbrevs ?? [])].join('   '),
    choice: c,
  }))
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Wrap in … (a name such as lbrakk or term, or an abbreviation)',
    matchOnDescription: true,
  })
  return picked?.choice
}

/** Replace each of `replacements`, keeping its text between `before` and `after`, and select
    that text. `merge` joins the edit with the one before it in the undo history. */
async function wrap(editor: vscode.TextEditor, replacements: Omit<Replacement, 'inner'>[],
                    choice: Pick<WrapChoice, 'before' | 'after'>, merge: boolean,
                    innerOf: (r: Omit<Replacement, 'inner'>) => string): Promise<boolean> {
  const doc = editor.document
  const { edits, selections } = wrapped(
    replacements.map(r => ({ ...r, inner: innerOf(r) })), choice.before, choice.after)
  const range = (start: number, end: number) => new vscode.Range(doc.positionAt(start), doc.positionAt(end))
  const ok = await editor.edit(b => { for (const e of edits) b.replace(range(e.start, e.end), e.text) },
    merge ? { undoStopBefore: false, undoStopAfter: false } : undefined)
  if (!ok) return false
  editor.selections = selections.map(s => new vscode.Selection(doc.positionAt(s.start), doc.positionAt(s.end)))
  return true
}

/** Wrap every selection of the active editor. */
async function wrapSelections(choice: WrapChoice): Promise<void> {
  const editor = vscode.window.activeTextEditor
  if (!editor || editor.document.languageId !== 'isabelle') return
  const doc = editor.document
  const selections = [...editor.selections]
    .map(s => ({ start: doc.offsetAt(s.start), end: doc.offsetAt(s.end) }))
    .sort((a, b) => a.start - b.start)
  inFlight++
  try {
    await wrap(editor, selections, choice, false, r => doc.getText(new vscode.Range(doc.positionAt(r.start), doc.positionAt(r.end))))
  } finally {
    inFlight--
  }
}

/** Only one surround is being answered at a time. */
let busy = false

function onSurround(event: vscode.TextDocumentChangeEvent, table: SymbolTable): void {
  const doc = event.document
  if (busy || doc.languageId !== 'isabelle' || event.reason !== undefined) return
  const inner = surroundedRanges(event.contentChanges.map(
    c => ({ offset: c.rangeOffset, length: c.rangeLength, text: c.text })))
  const editor = vscode.window.activeTextEditor
  if (!inner || !editor || editor.document !== doc) return
  void answerSurround(editor, inner, table)
}

/** The next change of the editor's selection, or a moment if there is none. */
function selectionSettled(editor: vscode.TextEditor): Promise<void> {
  return new Promise(resolve => {
    const done = () => { sub.dispose(); clearTimeout(timer); resolve() }
    const sub = vscode.window.onDidChangeTextEditorSelection(e => { if (e.textEditor === editor) done() })
    const timer = setTimeout(done, 150)
  })
}

async function answerSurround(editor: vscode.TextEditor, inner: { start: number; end: number }[],
                              table: SymbolTable): Promise<void> {
  const doc = editor.document
  busy = true
  inFlight++
  try {
    const version = doc.version
    await selectionSettled(editor)
    /* A surround leaves the text it surrounds selected. Typing `\` at several cursors makes
       the same edit and leaves a caret after each backslash: that is no surround. */
    const now = editor.selections
      .map(s => ({ start: doc.offsetAt(s.start), end: doc.offsetAt(s.end) }))
      .sort((a, b) => a.start - b.start)
    if (doc.version !== version || now.length !== inner.length ||
        now.some((n, i) => n.start !== inner[i].start || n.end !== inner[i].end)) return

    const choice = await choose(table)
    // The text changed while the list was open: leave it alone rather than guess.
    if (doc.version !== version) return
    /* Wrapping or dismissing, the backslashes are replaced. VS Code ends the undo step of a
       surround, so this is a step of its own: undo goes back to `\bar\` (and the undo is no
       surround, so nothing is asked again), and once more to before it. */
    const slashes = inner.map(r => ({ start: r.start - 1, end: r.end + 1 }))
    await wrap(editor, slashes, choice ?? { before: '', after: '' }, true,
      r => doc.getText(new vscode.Range(doc.positionAt(r.start + 1), doc.positionAt(r.end - 1))))
  } finally {
    busy = false
    inFlight--
  }
}

class WrapActions implements vscode.CodeActionProvider {
  provideCodeActions(doc: vscode.TextDocument, range: vscode.Range): vscode.CodeAction[] {
    if (range.isEmpty) return []
    const cartouche = new vscode.CodeAction('Wrap in a cartouche \\<open>…\\<close>', vscode.CodeActionKind.RefactorRewrite)
    cartouche.edit = new vscode.WorkspaceEdit()
    cartouche.edit.replace(doc.uri, range, OPEN + doc.getText(range) + CLOSE)
    const other = new vscode.CodeAction('Wrap in …', vscode.CodeActionKind.RefactorRewrite)
    other.command = { command: WRAP_IN_COMMAND, title: 'Wrap Selection in…' }
    return [cartouche, other]
  }
}
