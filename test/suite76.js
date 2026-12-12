// Pure checks for go to definition in a panel's page (src/definition_links.ts) -- no
// prover, no editor.
//
// The page script the infoview embeds is run here against a small stand-in for the DOM, so
// what is held down is what the reader sees and does:
//
//   - a plain click on a name does nothing, and Ctrl or Cmd makes it go;
//   - a button, a sendback or a path acts on a plain click, as before;
//   - a name inside a sendback is the sendback's on a plain click and its own with the key;
//   - the name under the mouse is underlined while Ctrl or Cmd is down, and only that one,
//     also when the key comes before the mouse moves or after the mouse has stopped.
const assert = require('assert')
const path = require('path')
const vm = require('vm')

const { clickActs, DEFINITION_CSS, DEFINITION_SCRIPT } =
  require(path.join(__dirname, '..', 'out', 'definition_links.js'))

let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

/* The part of the DOM the script touches: elements with a data-command, their parents,
   closest() for the two selectors it uses, and a class list. */
class El {
  constructor(command, parent) {
    this.command = command
    this.parentElement = parent ?? null
    this.isConnected = true
    this.classes = new Set()
    this.classList = {
      add: c => this.classes.add(c),
      remove: c => this.classes.delete(c),
      contains: c => this.classes.has(c),
    }
  }
  getAttribute(name) { return name === 'data-command' ? this.command ?? null : null }
  closest(selector) {
    const wanted = [...selector.matchAll(/\[data-command="(\w+)"\]/g)].map(m => m[1])
    const any = selector === '[data-command]'
    for (let e = this; e; e = e.parentElement) {
      if (e.command !== undefined && (any || wanted.includes(e.command))) return e
    }
    return null
  }
}

function page() {
  const handlers = {}
  const on = target => (type, fn) => { (handlers[target + ':' + type] ??= []).push(fn) }
  const context = {
    document: { addEventListener: on('document'), documentElement: { addEventListener: on('root') } },
    window: { addEventListener: on('window') },
  }
  vm.runInNewContext(DEFINITION_SCRIPT, context)
  const fire = (target, type, event = {}) => (handlers[target + ':' + type] ?? []).forEach(fn => fn(event))
  return { clickedCommand: context.clickedCommand, fire }
}

const plain = {}
const ctrl = { ctrlKey: true }
const cmd = { metaKey: true }

async function run() {
  // --- the policy ------------------------------------------------------------------
  for (const command of ['gotoSource', 'gotoCommand']) {
    assert.strictEqual(clickActs(command, false), false, `a plain click on ${command}`)
    assert.strictEqual(clickActs(command, true), true, `Ctrl or Cmd and ${command}`)
  }
  for (const command of ['markupAction', 'gotoFile', 'openUrl', 'pin', 'togglePause', 'reveal', null]) {
    assert.strictEqual(clickActs(command, false), true, `a plain click on ${command}`)
    assert.strictEqual(clickActs(command, true), true, `Ctrl or Cmd and ${command}`)
  }
  pass('only a definition link waits for Ctrl or Cmd')

  // --- the element a click acts on -------------------------------------------------
  const { clickedCommand, fire } = page()
  const goal = new El(undefined)
  const name = new El('gotoCommand', goal)
  const word = new El(undefined, name)
  assert.strictEqual(clickedCommand({ target: word, ...plain }), null, 'a plain click on a name')
  assert.strictEqual(clickedCommand({ target: word, ...ctrl }), name, 'Ctrl+click on a name')
  assert.strictEqual(clickedCommand({ target: word, ...cmd }), name, 'Cmd+click on a name')
  assert.strictEqual(clickedCommand({ target: goal, ...ctrl }), null, 'Ctrl+click beside a name')
  pass('a plain click on a name does nothing; Ctrl+click and Cmd+click on it go')

  const button = new El('pin', goal)
  assert.strictEqual(clickedCommand({ target: button, ...plain }), button, 'a button')
  assert.strictEqual(clickedCommand({ target: button, ...ctrl }), button, 'a button, with Ctrl')
  const file = new El('gotoFile', goal)
  assert.strictEqual(clickedCommand({ target: file, ...plain }), file, 'a path')
  pass('buttons and paths act on a plain click')

  const sendback = new El('markupAction', goal)
  const inside = new El('gotoSource', sendback)
  const text = new El(undefined, inside)
  assert.strictEqual(clickedCommand({ target: text, ...plain }), sendback,
    'a name in a sendback is part of it for a plain click')
  assert.strictEqual(clickedCommand({ target: text, ...ctrl }), inside,
    'and its own with the key')
  pass('a name inside a sendback is the sendback on a plain click, itself with Ctrl')

  // --- the underline ---------------------------------------------------------------
  const marked = el => el.classList.contains('def-follow')
  const other = new El('gotoSource', goal)

  fire('document', 'mouseover', { target: word, ...plain })
  assert.ok(!marked(name), 'not without the key')
  fire('document', 'keydown', ctrl)
  assert.ok(marked(name), 'the key pressed over a name marks it')
  fire('document', 'keyup', plain)
  assert.ok(!marked(name), 'released, it is not')

  fire('document', 'mousemove', ctrl)
  assert.ok(marked(name), 'a mouse moved with the key down marks the name under it')
  fire('document', 'mouseover', { target: other, ...ctrl })
  assert.ok(!marked(name) && marked(other), 'only the name under the mouse')
  fire('document', 'mouseover', { target: goal, ...ctrl })
  assert.ok(!marked(other), 'none beside a name')
  fire('document', 'mouseover', { target: button, ...ctrl })
  assert.ok(!marked(button), 'a button is not a name')
  pass('Ctrl or Cmd underlines the name under the mouse, and only that one')

  fire('document', 'mouseover', { target: other, ...cmd })
  assert.ok(marked(other))
  fire('window', 'blur')
  assert.ok(!marked(other), 'the window losing the focus drops the key')
  fire('document', 'mouseover', { target: other, ...ctrl })
  assert.ok(marked(other))
  fire('root', 'mouseleave')
  assert.ok(!marked(other), 'the mouse leaving the page drops the mark')
  fire('document', 'mouseover', { target: other, ...ctrl })
  other.isConnected = false
  fire('document', 'keydown', ctrl)
  assert.ok(!marked(other), 'a name that a new body took off the page is let go')
  pass('the mark follows the key, the window and the page')

  assert.match(DEFINITION_CSS, /def-follow/, 'the stylesheet marks a name')
  assert.match(DEFINITION_CSS, /border-bottom: none/, 'and takes the link look off a name that is only text')

  console.log(`\n${passed} checks passed`)
  console.log('SUITE76_OK')
}

module.exports = { run }

if (require.main === module) {
  run().catch(err => { console.error(err); process.exit(1) })
}
