// Pure checks for which `qed` closes which `proof` (src/proof_pairs.ts) -- no prover, no
// editor. The highlight and the hover in an editor are suite81's.
//
// What is held down: nesting, a proof that does not start its line, a proof or a qed with no
// partner, words in comments, strings and cartouches, a name that merely starts with `proof`,
// and what counts as being on a word for a caret (also right after it) and for a mouse (not).
const assert = require('assert')
const path = require('path')

const { proofPairs, pairAt } = require(path.join(__dirname, '..', 'out', 'proof_pairs.js'))

let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

/** The pairs of `lines` as [line of the proof, line of the qed]. */
const linesOf = lines => proofPairs(lines.join('\n')).map(p => [p.proof.line, p.qed.line])

async function run() {
  assert.deepStrictEqual(linesOf(['lemma "P"', 'proof -', '  show P by simp', 'qed']), [[1, 3]], 'one proof')
  assert.deepStrictEqual(linesOf(['lemma "P"', 'by simp']), [], 'no proof')
  assert.deepStrictEqual(linesOf([]), [], 'no text')
  pass('a proof and its qed')

  // Nested: the qed of the inner proof comes first and closes the inner one.
  assert.deepStrictEqual(
    linesOf(['lemma "P"', 'proof -', '  have Q', '  proof -', '    show Q by simp', '  qed', 'qed']),
    [[3, 5], [1, 6]], 'the inner qed closes the inner proof, the outer qed the outer')
  assert.deepStrictEqual(
    linesOf(['proof -', '  have A proof -', '    have B proof -', '    qed', '  qed', 'qed']),
    [[2, 3], [1, 4], [0, 5]], 'three deep')
  assert.deepStrictEqual(
    linesOf(['proof -', '  have A proof -', '  qed', '  have B proof -', '  qed', 'qed']),
    [[1, 2], [3, 4], [0, 5]], 'two proofs one after the other inside a third')
  assert.deepStrictEqual(
    linesOf(['lemma "P"', 'proof -', 'qed', 'lemma "Q"', 'proof -', 'qed']), [[1, 2], [4, 5]], 'one after the other')
  pass('nested proofs pair from the inside out')

  // The pair is found on the word, not the line.
  const text = 'lemma "P" proof - show P by simp qed'
  const [only] = proofPairs(text)
  assert.deepStrictEqual([only.proof.offset, only.proof.length], [text.indexOf('proof'), 5], 'a proof in the middle of a line')
  assert.deepStrictEqual([only.qed.offset, only.qed.length], [text.indexOf('qed'), 3], 'and its qed')
  assert.deepStrictEqual(linesOf(['have "P" proof -', '  show P by simp', 'qed simp']), [[0, 2]],
    'a proof that does not start its line, a qed that goes on')
  pass('a proof need not start its line')

  // One that has no partner pairs with nothing; the others are not thrown off.
  assert.deepStrictEqual(linesOf(['lemma "P"', 'proof -']), [], 'a proof nothing closes yet')
  assert.deepStrictEqual(linesOf(['qed']), [], 'a qed with no proof')
  assert.deepStrictEqual(linesOf(['lemma "P"', 'proof -', '  have Q', '  proof -', 'qed']), [[3, 4]],
    'of two open proofs the inner one is closed first, the outer stays open')
  assert.deepStrictEqual(linesOf(['qed', 'lemma "P"', 'proof -', 'qed']), [[2, 3]], 'a stray qed first')
  pass('a proof or a qed with no partner pairs with nothing')

  // Comments, strings and cartouches.
  assert.deepStrictEqual(
    linesOf(['lemma "P"', 'proof -', '(* qed *)', 'text \\<open>qed\\<close>', 'have "qed"', 'qed']), [[1, 5]],
    'a qed in a comment, a cartouche or a string closes nothing')
  assert.deepStrictEqual(linesOf(['(* proof - *)', 'text \\<open>proof -\\<close>', 'have "proof"', 'lemma "P"']), [],
    'nor does a proof there open one')
  assert.deepStrictEqual(linesOf(['text \\<open>(* proof *) \\<close>', 'proof -', 'qed']), [[1, 2]], 'a comment in a cartouche')
  assert.deepStrictEqual(linesOf(['lemma proof_x: "P"', 'proof -', 'qed', 'thm qed_y']), [[1, 2]],
    'a name that starts with proof or qed is another word')
  assert.deepStrictEqual(linesOf(['lemma "P"', 'proof -', 'qed', 'thm Foo.proof Bar.qed']), [[1, 2]],
    'a qualified name is another word')
  pass('comments, strings, cartouches and names that only look alike')

  // On a word: a caret rests between characters, a mouse points at one.
  const t = 'lemma "P"\nproof -\n  show P by simp\nqed\n'
  const pairs = proofPairs(t)
  const proofAt = t.indexOf('proof'), qedAt = t.indexOf('qed')
  const on = (offset, closed) => pairAt(pairs, offset, closed)?.on
  assert.strictEqual(on(proofAt, true), 'proof', 'caret before the word')
  assert.strictEqual(on(proofAt + 2, true), 'proof', 'inside it')
  assert.strictEqual(on(proofAt + 5, true), 'proof', 'caret right after it')
  assert.strictEqual(on(proofAt + 6, true), undefined, 'one further, in the space')
  assert.strictEqual(on(proofAt - 1, true), undefined, 'caret in front of the line break before it')
  assert.strictEqual(on(qedAt, true), 'qed')
  assert.strictEqual(on(qedAt + 3, true), 'qed', 'right after the last word, at the line break')
  assert.strictEqual(on(proofAt + 5, false), undefined, 'a mouse on the character after the word is not on the word')
  assert.strictEqual(on(proofAt + 4, false), 'proof', 'a mouse on its last character')
  assert.strictEqual(on(qedAt + 2, false), 'qed')
  assert.strictEqual(on(t.indexOf('show'), true), undefined, 'on another word')
  assert.strictEqual(pairAt(pairs, proofAt, true).pair, pairAt(pairs, qedAt, true).pair, 'the same pair from both words')
  assert.strictEqual(pairAt(proofPairs('proof -'), 0, true), undefined, 'a proof with no qed is on no pair')
  pass('the pair a caret or a mouse is on')

  // A file with Windows line ends: the offsets are the editor's, the lines are counted by \n.
  const crlf = 'lemma "P"\r\nproof -\r\n  show P by simp\r\nqed\r\n'
  const [win] = proofPairs(crlf)
  assert.deepStrictEqual([win.proof.line, win.proof.offset, win.qed.line, win.qed.offset],
    [1, crlf.indexOf('proof'), 3, crlf.indexOf('qed')], 'CRLF')
  assert.strictEqual(crlf.slice(win.qed.offset, win.qed.offset + win.qed.length), 'qed')
  pass('Windows line ends')

  // A theory the size of a real one, to see that the scan is not the slow part.
  const big = Array.from({ length: 2000 }, (_, i) =>
    `lemma l${i}: "P ${i}"\nproof -\n  have "Q" proof -\n    show Q by simp\n  qed\n  show ?thesis by simp\nqed\n`).join('\n')
  const started = Date.now()
  const many = proofPairs(big)
  assert.strictEqual(many.length, 4000, 'two pairs in each of 2000 lemmas')
  assert.ok(Date.now() - started < 1000, `14000 lines scanned in ${Date.now() - started} ms`)
  pass('a large theory')

  console.log(`${passed} checks passed`)
  console.log('SUITE80_OK')
}

run().catch(e => { console.error(e); process.exit(1) })
