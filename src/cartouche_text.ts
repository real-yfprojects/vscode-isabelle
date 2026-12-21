/* What closing a symbol decides from text alone -- no vscode import, so that plain node can
 * test it (suite78). src/cartouche_close.ts does the editing.
 *
 * A symbol is closed when it has been completed by typing its last `>`, by a completion or
 * by the rewriter. Two kinds close:
 *   - brackets: `\<open>` gets `\<close>`, `\<lbrakk>` gets `\<rbrakk>`, and so on;
 *   - symbols that take a cartouche, which etc/symbols says with `argument: cartouche` (as
 *     `\<^term>`) or `argument: space_cartouche` (`\<comment>`): they get a cartouche.
 */

export const OPEN = '\\<open>'
export const CLOSE = '\\<close>'

/** The symbols that bracket text, as the `\[[`-style shorthands pair them. */
const BRACKETS: [open: string, close: string][] = [
  [OPEN, CLOSE],
  ['\\<lbrakk>', '\\<rbrakk>'], ['\\<langle>', '\\<rangle>'], ['\\<lparr>', '\\<rparr>'],
  ['\\<lbrace>', '\\<rbrace>'], ['\\<lfloor>', '\\<rfloor>'], ['\\<lceil>', '\\<rceil>'],
  ['\\<guillemotleft>', '\\<guillemotright>'],
]
/** The opening symbols of the brackets, the cartouche first. */
export const BRACKET_SYMBOLS = BRACKETS.map(([open]) => open)
const CLOSER_OF = new Map(BRACKETS)
const WHOLE = new Map(BRACKETS.map(([open, close]) => [open + close, { open, close }]))

/** What etc/symbols says of a symbol when the table at hand does not carry the argument. */
const ARGUMENTS = new Map([['\\<comment>', 'space_cartouche']])

export interface Closing {
  /** Put in after the symbol that was just completed. */
  text: string
  /** Where the caret goes in it, counted from its start. */
  caret: number
  /** The pair that surrounds the caret then: the opener just before it, the closer after. */
  open: string
  close: string
  /** The symbol takes an argument, so one that is there already is not to be doubled. */
  argument: boolean
}

/** Whole text of a symbol: what a completion or the rewriter inserts in one go. */
const SYMBOL_ONLY = /^\\<\^?[A-Za-z][A-Za-z0-9_']*>$/
const SYMBOL_AT_END = /\\<\^?[A-Za-z][A-Za-z0-9_']*>$/

export function isSymbolText(text: string): boolean {
  return SYMBOL_ONLY.test(text)
}

/**
 * How `symbol` closes, or undefined if it does not. `argument` is what the symbol table says
 * (`cartouche`, `space_cartouche` or `plain`); without it, `\<comment>` is told by name.
 */
export function closingFor(symbol: string, argument?: string): Closing | undefined {
  const close = CLOSER_OF.get(symbol)
  if (close) return { text: close, caret: 0, open: symbol, close, argument: false }
  switch (argument ?? ARGUMENTS.get(symbol)) {
    case 'cartouche':
      return { text: OPEN + CLOSE, caret: OPEN.length, open: OPEN, close: CLOSE, argument: true }
    case 'space_cartouche':
      return { text: ` ${OPEN}${CLOSE}`, caret: 1 + OPEN.length, open: OPEN, close: CLOSE, argument: true }
    default:
      return undefined
  }
}

/** An opener and its closer written one after the other, as the shorthands insert a pair. */
export function pairOfText(text: string): { open: string; close: string } | undefined {
  return WHOLE.get(text)
}

/** How much text before `end` is enough to tell which symbol ends there. */
export const LOOKBEHIND = 40

/** The symbol that `text` has just before `end`, if it ends with one. */
export function symbolBefore(text: string, end: number): string | undefined {
  return SYMBOL_AT_END.exec(text.slice(Math.max(0, end - LOOKBEHIND), end))?.[0]
}

/** What VS Code's own `autoCloseBefore` lets a bracket be closed in front of. */
const CLOSE_BEFORE = ';:.,=}])> \t'

/**
 * Whether to close in front of `after`, the rest of the line, as VS Code does for its
 * brackets: not in front of a word, and so not in front of a closer already there either.
 * `setting` is `editor.autoClosingBrackets`. A symbol whose argument is there keeps it.
 */
export function mayClose(closing: Closing, after: string, setting: string): boolean {
  if (setting === 'never') return false
  const next = after[0]
  if (next !== undefined) {
    const ok = setting === 'beforeWhitespace' ? /\s/.test(next) : CLOSE_BEFORE.includes(next)
    if (!ok) return false
  }
  if (closing.argument && /^\s*(\\<open>|‹|")/.test(after)) return false
  return true
}
