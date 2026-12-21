/* Wrapping text in a symbol and its closer, decided from text and offsets alone -- no vscode
 * import, so that plain node can test it (suite78). src/wrap.ts does the editing.
 *
 * Typing `\` over a selection surrounds it, because `\` is a surrounding pair of the
 * language: `bar` becomes `\bar\`, with `bar` still selected. That edit is told from other
 * typing by its shape, and the two backslashes are then replaced by the symbol that is
 * picked. What the choices are comes from etc/symbols, as for auto-closing.
 */

import { BRACKET_SYMBOLS, closingFor } from './cartouche_text'

/** One way to wrap: `before` goes in front of the text, `after` behind it. */
export interface WrapChoice {
  /** The symbol that names it: `\<lbrakk>`, `\<^term>`. */
  symbol: string
  before: string
  after: string
}

/**
 * Every way to wrap text: the brackets, the cartouche first, then `\<comment>`, then the
 * symbols that take a cartouche as their argument, as the table says. The symbol goes in
 * front and the cartouche after it, so `\<^term>` wraps `x` as `\<^term>\<open>x\<close>`.
 */
export function wrapChoices(entries: { name: string; argument?: string }[]): WrapChoice[] {
  const out: WrapChoice[] = []
  const seen = new Set<string>()
  const add = (symbol: string, argument?: string) => {
    const closing = seen.has(symbol) ? undefined : closingFor(symbol, argument)
    if (!closing) return
    seen.add(symbol)
    out.push({
      symbol,
      before: symbol + closing.text.slice(0, closing.caret),
      after: closing.text.slice(closing.caret),
    })
  }
  for (const symbol of BRACKET_SYMBOLS) add(symbol)
  add('\\<comment>')
  for (const e of entries) add(e.name, e.argument)
  return out
}

export interface TextChange { offset: number; length: number; text: string }

/**
 * Where the text lies that a surround has put backslashes around, in the text as it is after
 * the edit; undefined if the changes are anything else. A surround of N selections is N
 * pairs of insertions of a single `\`, one in front of each selection and one behind it. The
 * same edit comes from typing `\` at several cursors, which leaves a caret after each: only
 * the selection that is left tells them apart, and the caller looks at that.
 */
export function surroundedRanges(changes: TextChange[]): { start: number; end: number }[] | undefined {
  if (changes.length === 0 || changes.length % 2 !== 0) return undefined
  if (changes.some(c => c.text !== '\\' || c.length !== 0)) return undefined
  const sorted = [...changes].sort((a, b) => a.offset - b.offset)
  const out: { start: number; end: number }[] = []
  for (let i = 0; i < sorted.length; i += 2) {
    const open = sorted[i], close = sorted[i + 1]
    if (close.offset <= open.offset) return undefined
    // Each insertion before has made the text 1 longer; the opener's own backslash is one more.
    out.push({ start: open.offset + i + 1, end: close.offset + i + 1 })
  }
  return out
}

export interface Replacement {
  /** What is replaced, in the text before the edit; in ascending order, not overlapping. */
  start: number
  end: number
  /** The text that stays, between `before` and `after`. */
  inner: string
}

/** The edits that wrap, and the ranges of the inner texts once they are made. */
export function wrapped(replacements: Replacement[], before: string, after: string):
    { edits: { start: number; end: number; text: string }[]; selections: { start: number; end: number }[] } {
  const edits: { start: number; end: number; text: string }[] = []
  const selections: { start: number; end: number }[] = []
  let shift = 0
  for (const r of replacements) {
    const text = before + r.inner + after
    const start = r.start + shift + before.length
    selections.push({ start, end: start + r.inner.length })
    edits.push({ start: r.start, end: r.end, text })
    shift += text.length - (r.end - r.start)
  }
  return { edits, selections }
}
