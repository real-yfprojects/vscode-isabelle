// Pure checks for closing a symbol (src/cartouche_text.ts, src/theory_lexer.ts) -- no
// prover, no editor. The typing itself is suite35's.
//
// What is held down: which symbols close and with what, where the caret goes in it, which
// symbol a completed text ends with, when a closer is not put in (in front of a word, in
// front of a closer already there, an argument that is there, the setting that turns it
// off), that the symbols with `argument: cartouche` in etc/symbols are the ones that get a
// cartouche, and that a comment is told from a cartouche, where `\<open>` nests.
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const { closingFor, isSymbolText, symbolBefore, pairOfText, mayClose, OPEN, CLOSE, LOOKBEHIND } =
  require(path.join(__dirname, '..', 'out', 'cartouche_text.js'))
const { inComment, inLiteral } = require(path.join(__dirname, '..', 'out', 'theory_lexer.js'))
const { SymbolTable } = require(path.join(__dirname, '..', 'out', 'symbols.js'))

let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

async function run() {
  // --- what closes ----------------------------------------------------------------------------
  assert.deepStrictEqual(closingFor('\\<open>'),
    { text: '\\<close>', caret: 0, open: '\\<open>', close: '\\<close>', argument: false })
  assert.deepStrictEqual(closingFor('\\<lbrakk>'),
    { text: '\\<rbrakk>', caret: 0, open: '\\<lbrakk>', close: '\\<rbrakk>', argument: false })
  for (const [o, c] of [['langle', 'rangle'], ['lparr', 'rparr'], ['lbrace', 'rbrace'],
                        ['lfloor', 'rfloor'], ['lceil', 'rceil'], ['guillemotleft', 'guillemotright']]) {
    assert.strictEqual(closingFor(`\\<${o}>`).text, `\\<${c}>`, o)
  }
  assert.strictEqual(closingFor('\\<close>'), undefined, 'a closer closes nothing')
  assert.strictEqual(closingFor('\\<rbrakk>'), undefined)
  assert.strictEqual(closingFor('\\<forall>'), undefined)
  assert.strictEqual(closingFor('\\<forall>', 'plain'), undefined, 'an argument of another kind')
  pass('brackets close with their closers, the caret between')

  const comment = closingFor('\\<comment>')
  assert.deepStrictEqual(comment,
    { text: ' \\<open>\\<close>', caret: 8, open: '\\<open>', close: '\\<close>', argument: true },
    '\\<comment> is told by name when the table does not say')
  assert.strictEqual(comment.text.slice(0, comment.caret), ' \\<open>', 'the caret sits after the opener')
  assert.deepStrictEqual(closingFor('\\<^term>', 'cartouche'),
    { text: '\\<open>\\<close>', caret: 7, open: '\\<open>', close: '\\<close>', argument: true })
  assert.strictEqual(closingFor('\\<^term>'), undefined, 'a control symbol takes one only when the table says')
  assert.strictEqual(closingFor('\\<comment>', 'cartouche').text, '\\<open>\\<close>', 'the table wins')
  pass('\\<comment> and the symbols with a cartouche argument get a cartouche')

  // --- the table decides which symbols take a cartouche --------------------------------------
  const table = SymbolTable.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'pide', 'symbols'), 'utf8'))
  const taking = table.entries.filter(e => closingFor(e.name, e.argument)?.argument)
  assert.ok(taking.length >= 60, `many symbols take an argument, saw ${taking.length}`)
  for (const name of ['\\<comment>', '\\<^term>', '\\<^typ>', '\\<^emph>', '\\<^cancel>', '\\<^theory>']) {
    assert.ok(taking.some(e => e.name === name), name + ' takes a cartouche')
  }
  for (const name of ['\\<^sub>', '\\<^sup>', '\\<forall>', '\\<open>', '\\<alpha>']) {
    const e = table.get(name)
    assert.ok(e, name + ' is in the table')
    assert.ok(!closingFor(e.name, e.argument)?.argument, name + ' takes none')
  }
  assert.strictEqual(closingFor('\\<comment>', table.get('\\<comment>').argument).text, ' \\<open>\\<close>')
  assert.strictEqual(closingFor('\\<^term>', table.get('\\<^term>').argument).text, '\\<open>\\<close>',
    'without a blank, unlike \\<comment>')
  pass('what etc/symbols says: argument: cartouche and space_cartouche')

  // --- which symbol a completed text ends with -----------------------------------------------
  const ends = s => symbolBefore(s, s.length)
  assert.strictEqual(ends('lemma x \\<open>'), '\\<open>')
  assert.strictEqual(ends('\\<open>'), '\\<open>', 'at the very start')
  assert.strictEqual(ends('x \\<comment>'), '\\<comment>')
  assert.strictEqual(ends('x \\<^term>'), '\\<^term>', 'a control symbol')
  assert.strictEqual(ends('\\<lbrakk>'), '\\<lbrakk>')
  assert.strictEqual(ends('\\<open'), undefined, 'not yet complete')
  assert.strictEqual(ends('a ==>'), undefined, 'a > that ends no symbol')
  assert.strictEqual(ends(''), undefined)
  assert.strictEqual(symbolBefore('\\<open> x', 7), '\\<open>', 'at an offset inside the text')
  assert.ok(LOOKBEHIND >= Math.max(...table.entries.map(e => e.name.length)), 'the lookbehind holds any symbol')
  assert.ok(isSymbolText('\\<open>') && isSymbolText('\\<^term>') && !isSymbolText('>') && !isSymbolText('x\\<open>'))
  pass('the symbol a text ends with')

  assert.deepStrictEqual(pairOfText('\\<lbrakk>\\<rbrakk>'), { open: '\\<lbrakk>', close: '\\<rbrakk>' })
  assert.deepStrictEqual(pairOfText('\\<open>\\<close>'), { open: '\\<open>', close: '\\<close>' })
  assert.strictEqual(pairOfText('\\<open>'), undefined)
  assert.strictEqual(pairOfText('\\<lbrakk>\\<close>'), undefined, 'only the halves that belong together')
  pass('a pair written whole is told from one half')

  // --- when not to close ---------------------------------------------------------------------
  const open = closingFor('\\<open>')
  const may = (closing, after, setting = 'languageDefined') => mayClose(closing, after, setting)
  assert.ok(may(open, ''), 'at the end of a line')
  assert.ok(may(open, ' foo'), 'in front of a blank')
  assert.ok(may(open, ')'), 'in front of a closing bracket')
  assert.ok(may(open, ', x'), 'in front of a comma')
  assert.ok(!may(open, 'foo'), 'not in front of a word')
  assert.ok(!may(open, '"x"'), 'not in front of a string')
  assert.ok(!may(open, '\\<close>'), 'not in front of a closer that is there already')
  assert.ok(!may(closingFor('\\<lbrakk>'), 'A; B\\<rbrakk>'), 'a \\<lbrakk> in front of what it brackets')
  assert.ok(!may(open, '', 'never'), 'editor.autoClosingBrackets: never')
  assert.ok(may(open, '', 'always'), 'editor.autoClosingBrackets: always')
  assert.ok(may(open, ' x', 'beforeWhitespace') && may(open, '', 'beforeWhitespace'))
  assert.ok(!may(open, ')', 'beforeWhitespace'), 'beforeWhitespace: only a blank allows it')
  assert.ok(may(comment, ''))
  assert.ok(!may(comment, ' \\<open>old\\<close>'), 'a \\<comment> that has its cartouche keeps it')
  assert.ok(!may(comment, '\\<open>old\\<close>'))
  assert.ok(!may(comment, ' ‹old›'), '... also written as glyphs')
  assert.ok(!may(comment, ' "old"'), '... or as a string')
  assert.ok(may(comment, ' x'), 'a \\<comment> in front of other text still gets one')
  assert.ok(!may(closingFor('\\<^term>', 'cartouche'), '\\<open>x\\<close>'), 'so does \\<^term>')
  pass('no closer in front of a word, one that is there, or an argument that is there')

  // --- comment or cartouche ------------------------------------------------------------------
  const at = (text, marker = '|') => [text.replace(marker, ''), text.indexOf(marker)]
  const inC = (s) => inComment(...at(s))
  assert.ok(inC('(* a | b *)'), 'in a comment')
  assert.ok(inC('(* a (* b | *) c *)'), 'in a nested comment')
  assert.ok(inC('{* a | *}'), 'in a verbatim block')
  assert.ok(!inC('(* a *) |'), 'after a comment')
  assert.ok(!inC('(* a (* b *) *) |'), 'after a nested comment')
  assert.ok(!inC('text \\<open>a | b\\<close>'), 'a cartouche is no comment')
  assert.ok(!inC('text \\<open>(* a *) b |\\<close>') && !inC('lemma "x" |'))
  assert.ok(inLiteral(...at('text \\<open>a | b\\<close>')), 'but it is a literal, as before')
  assert.ok(OPEN === '\\<open>' && CLOSE === '\\<close>')
  pass('inComment: comments and verbatim blocks, not cartouches')

  // --- proof / qed and begin / end -----------------------------------------------------------
  const { openBlock } = require(path.join(__dirname, '..', 'out', 'block_text.js'))
  const block = (lines, line) => openBlock(lines.join('\n'), line)

  assert.deepStrictEqual(block(['lemma "P"', 'proof -'], 1), { closer: 'qed', indented: true },
    'a proof nothing closes')
  assert.deepStrictEqual(block(['  have "P"', '  proof (induct n)'], 1), { closer: 'qed', indented: true },
    'with a method, indented')
  assert.strictEqual(block(['lemma "P"', 'proof -', '  show ?thesis by simp', 'qed'], 1), undefined,
    'one that is closed')
  assert.strictEqual(block(['lemma "P"', 'proof -', '  have Q', '  proof -', '    show Q by simp', '  qed', 'qed'], 1),
    undefined, 'closed after a nested one')
  assert.strictEqual(block(['lemma "P"', 'proof -', '  have Q', '  proof -', '    show Q by simp', '  qed'], 1),
    undefined, 'the outer one is open, but its body is written below: the qed would go above it')
  assert.strictEqual(block(['lemma "P"', 'proof -', '  have Q', '  proof -', '    show Q by simp', '  qed'], 3),
    undefined, 'the inner one is')
  assert.deepStrictEqual(block(['lemma "P"', 'proof -', '', 'lemma "Q"', 'proof -', 'qed'], 1),
    { closer: 'qed', indented: true }, 'a later proof that is closed does not close this one')
  assert.deepStrictEqual(block(['lemma "P"', 'proof -', '(* qed *)', 'text \\<open>qed\\<close>', 'have "qed"'], 1),
    { closer: 'qed', indented: true }, 'a qed in a comment, a cartouche or a string closes nothing')
  assert.strictEqual(block(['lemma "P"', 'proof - qed'], 1), undefined, 'closed on its own line')
  assert.deepStrictEqual(block(['lemma "P"', 'proof -', 'lemma "Q"', 'by simp'], 1),
    { closer: 'qed', indented: true }, 'a new lemma below is no body')
  assert.strictEqual(block(['lemma "P"', 'proof -', '', '  show P by simp'], 1), undefined,
    'text further in below is the body, also after a blank line')
  assert.deepStrictEqual(block(['  lemma "P"', '  proof -', '  lemma "Q"'], 1), { closer: 'qed', indented: true },
    'compared with the opener\'s indentation, not the left edge')
  assert.strictEqual(block(['lemma "P"', 'have "P" proof -'], 1), undefined, 'proof not at the start of the line')
  assert.strictEqual(block(['lemma "P"', 'by simp'], 1), undefined, 'no block')
  assert.strictEqual(block(['lemma proof_x: "P"'], 0), undefined, 'a name that starts with proof')
  pass('proof: closed by the qed after it, nesting, comments and strings')

  assert.deepStrictEqual(block(['theory T imports Main begin'], 0), { closer: 'end', indented: false },
    'a theory header with no end')
  assert.deepStrictEqual(block(['theory T', '  imports Main', 'begin'], 2), { closer: 'end', indented: false },
    'begin on a line of its own')
  assert.strictEqual(block(['theory T imports Main begin', '', 'end'], 0), undefined, 'a theory that ends')
  assert.strictEqual(block(['theory T imports Main begin', 'context c begin', 'end'], 0), undefined,
    'a theory with a body already below gets no end above it')
  assert.strictEqual(block(['theory T imports Main begin', 'lemma "P"'], 0), undefined)
  assert.deepStrictEqual(block(['theory T imports Main begin', '', '   '], 0), { closer: 'end', indented: false },
    'blank lines below do not count')
  assert.strictEqual(block(['theory T imports Main begin', 'context c begin', 'end', 'end'], 0), undefined)
  assert.strictEqual(block(['theory T imports Main begin', '', 'end'], 0), undefined, 'closed')
  assert.deepStrictEqual(block(['context c begin (* open *)'], 0), { closer: 'end', indented: false },
    'a comment after begin')
  assert.strictEqual(block(['theory T imports Main'], 0), undefined)
  assert.strictEqual(block([], 0), undefined, 'an empty text')
  pass('begin: closed by the end after it')

  // --- wrapping: what to wrap in, what a surround looks like, where the text ends up ---------
  const { wrapChoices, surroundedRanges, wrapped } = require(path.join(__dirname, '..', 'out', 'wrap_text.js'))

  const choices = wrapChoices(table.entries)
  const by = symbol => choices.find(c => c.symbol === symbol)
  assert.strictEqual(choices[0].symbol, '\\<open>', 'the cartouche first')
  assert.deepStrictEqual(choices.slice(0, 8).map(c => c.symbol),
    ['\\<open>', '\\<lbrakk>', '\\<langle>', '\\<lparr>', '\\<lbrace>', '\\<lfloor>', '\\<lceil>', '\\<guillemotleft>'],
    'then the brackets')
  assert.strictEqual(choices[8].symbol, '\\<comment>', 'then \\<comment>')
  assert.deepStrictEqual(by('\\<open>'), { symbol: '\\<open>', before: '\\<open>', after: '\\<close>' })
  assert.deepStrictEqual(by('\\<lbrakk>'), { symbol: '\\<lbrakk>', before: '\\<lbrakk>', after: '\\<rbrakk>' })
  assert.deepStrictEqual(by('\\<comment>'), { symbol: '\\<comment>', before: '\\<comment> \\<open>', after: '\\<close>' })
  assert.deepStrictEqual(by('\\<^term>'), { symbol: '\\<^term>', before: '\\<^term>\\<open>', after: '\\<close>' })
  assert.ok(!by('\\<forall>') && !by('\\<^sub>') && !by('\\<close>') && !by('\\<rbrakk>'), 'only what wraps')
  assert.strictEqual(new Set(choices.map(c => c.symbol)).size, choices.length, 'each once')
  assert.ok(choices.length >= 70, `the symbols with a cartouche argument are there, saw ${choices.length}`)
  pass('what to wrap in: brackets, \\<comment> and every symbol that takes a cartouche')

  // What VS Code did, measured in an editor: `bar` of `foo bar baz` surrounded by `\`, and in
  // two selections `bar` and `x` of `foo bar baz\nlemma x y z\n`. Changes come last first.
  const slash = offset => ({ offset, length: 0, text: '\\' })
  assert.deepStrictEqual(surroundedRanges([slash(7), slash(4)]), [{ start: 5, end: 8 }],
    'the text between the backslashes, as it stands after the edit')
  assert.deepStrictEqual(surroundedRanges([slash(19), slash(18), slash(7), slash(4)]),
    [{ start: 5, end: 8 }, { start: 21, end: 22 }], 'one range for each selection, shifted by those before')
  assert.strictEqual(surroundedRanges([]), undefined)
  assert.strictEqual(surroundedRanges([slash(4)]), undefined, 'one backslash typed')
  assert.strictEqual(surroundedRanges([slash(4), slash(7), slash(9)]), undefined, 'an odd number')
  assert.strictEqual(surroundedRanges([slash(4), { offset: 7, length: 0, text: '(' }]), undefined, 'another character')
  assert.strictEqual(surroundedRanges([slash(4), { offset: 7, length: 1, text: '\\' }]), undefined, 'a replacement')
  assert.strictEqual(surroundedRanges([slash(4), slash(4)]), undefined, 'nothing between them')
  pass('the shape of a surround by backslashes')

  const w = wrapped([{ start: 4, end: 9, inner: 'bar' }, { start: 20, end: 23, inner: 'x' }], '\\<lbrakk>', '\\<rbrakk>')
  assert.deepStrictEqual(w.edits, [
    { start: 4, end: 9, text: '\\<lbrakk>bar\\<rbrakk>' },
    { start: 20, end: 23, text: '\\<lbrakk>x\\<rbrakk>' }])
  // The first edit replaces 5 characters by `\<lbrakk>bar\<rbrakk>`, so the text after it moves
  // along by the difference; each inner text starts after the 9 characters of `\<lbrakk>`.
  const grew = '\\<lbrakk>bar\\<rbrakk>'.length - 5
  assert.deepStrictEqual(w.selections, [
    { start: 4 + 9, end: 4 + 9 + 3 },
    { start: 20 + grew + 9, end: 20 + grew + 9 + 1 }], 'the texts, where the edits leave them')
  assert.deepStrictEqual(wrapped([{ start: 4, end: 9, inner: 'bar' }], '', '').edits,
    [{ start: 4, end: 9, text: 'bar' }], 'wrapping in nothing takes the backslashes away')
  assert.deepStrictEqual(wrapped([{ start: 2, end: 2, inner: '' }], '\\<open>', '\\<close>').selections,
    [{ start: 9, end: 9 }], 'an empty selection: the caret goes between')
  pass('the edits that wrap, and the selections they leave')

  console.log(`${passed} checks passed`)
  console.log('SUITE78_OK')
}

run().catch(e => { console.error(e); process.exit(1) })
