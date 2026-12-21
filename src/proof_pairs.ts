/* Which `qed` closes which `proof`, by a scan of the text alone -- no prover, no vscode
 * import, so that plain node can test it (suite80). src/proof_highlight.ts shows the pair
 * under the caret.
 *
 * The same pairing as src/block_text.ts uses to decide whether a proof is closed: the words
 * in nested pairs, found the way the outline does, so one in a comment, a string or a
 * cartouche counts for nothing. Unlike there, a `proof` need not start its line, since
 * `have "P" proof -` opens a proof as well.
 *
 * A `qed` with no `proof` open, and a `proof` that nothing closes yet (a proof being typed,
 * or one that `oops` abandoned), belong to no pair.
 */

import { scanWords, Word } from './theory_lexer'

/** A word of the text: where it starts, how long it is, and its line (counted from 0). */
export interface Span {
  offset: number
  length: number
  line: number
}

export interface ProofPair {
  proof: Span
  qed: Span
}

const spanOf = (w: Word): Span => ({ offset: w.offset, length: w.word.length, line: w.line })

/** Every `proof` of `text` that a `qed` closes, with that `qed`, in the order of the `qed`s. */
export function proofPairs(text: string): ProofPair[] {
  const open: Span[] = []
  const pairs: ProofPair[] = []
  for (const w of scanWords(text)) {
    if (w.word === 'proof') {
      open.push(spanOf(w))
    } else if (w.word === 'qed') {
      const proof = open.pop()
      if (proof) pairs.push({ proof, qed: spanOf(w) })
    }
  }
  return pairs
}

export interface PairAt {
  pair: ProofPair
  /** Which of the two words `offset` is on. */
  on: 'proof' | 'qed'
}

/**
 * The pair that has a word on `offset`. The caret rests between two characters, so it counts
 * as on a word also right after it (`closed: true`); a mouse points at one character, and
 * the one after the word is no part of it.
 */
export function pairAt(pairs: readonly ProofPair[], offset: number, closed: boolean): PairAt | undefined {
  const touches = (s: Span) => offset >= s.offset && (closed ? offset <= s.offset + s.length : offset < s.offset + s.length)
  for (const pair of pairs) {
    if (touches(pair.proof)) return { pair, on: 'proof' }
    if (touches(pair.qed)) return { pair, on: 'qed' }
  }
  return undefined
}
