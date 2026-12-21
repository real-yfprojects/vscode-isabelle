/* Which block a line opens that nothing closes, by a scan of the text alone -- no prover, no
 * vscode import, so that plain node can test it (suite78). src/block_close.ts puts the
 * closing command in when Enter is pressed after such a line.
 *
 * Two blocks: `proof ... qed`, opened by a line that starts with `proof` (and goes on with
 * a method, `proof -`), and `begin ... end`, opened by a line that ends with `begin`
 * (`theory T imports Main begin`, `context c begin`, `locale l = ... begin`). Whether the
 * block is closed is read from the commands after it: the same words in nested pairs, found
 * the way the outline does, so one in a comment, a string or a cartouche counts for nothing.
 *
 * The closing command goes right below the opener, so it is written only where that is
 * where the block ends: for a proof, when the next line with text below is no further in
 * than the opener (a new lemma, say), not when it looks like the body (`show P by simp`),
 * which would be left outside; for `begin`, when nothing but blank lines follows, because
 * the body of a theory or a context is not told by its indentation.
 */

import { scanWords } from './theory_lexer'

export interface OpenBlock {
  /** The command that closes it. */
  closer: 'qed' | 'end'
  /** Its body is written one level in from the opener, as a proof is. */
  indented: boolean
}

const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].length

/** The block that line `line` (counted from 0) of `text` opens, if nothing closes it. */
export function openBlock(text: string, line: number): OpenBlock | undefined {
  const words = scanWords(text)
  const first = words.findIndex(w => w.line === line)
  if (first < 0) return undefined
  let last = first
  while (last + 1 < words.length && words[last + 1].line === line) last++

  // `proof` starts its line; `begin` ends it. The commands after the opener, on its line or
  // below, close it.
  const isProof = words[first].word === 'proof' && words[first].atLineStart
  if (!isProof && words[last].word !== 'begin') return undefined
  const [opener, closer, at] = isProof ? ['proof', 'qed', first] as const : ['begin', 'end', last] as const
  let depth = 1
  for (const w of words.slice(at + 1)) {
    if (w.word === opener) depth++
    else if (w.word === closer && --depth === 0) return undefined
  }

  const lines = text.split('\n')
  const next = lines.findIndex((l, i) => i > line && l.trim() !== '')
  if (next >= 0 && (!isProof || indentOf(lines[next]) > indentOf(lines[line]))) return undefined
  return { closer, indented: isProof }
}
