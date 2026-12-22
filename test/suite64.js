// The tools for AI agents against the prover: isabelle_check, _state, _try,
// _sledgehammer and _find_theorems on the extended server (PIDE/agent_*, vscode_agent.ML),
// called as an agent calls them -- through isabelle.agentCall, and once over the MCP
// endpoint with its token.
//
// The theory is never opened in an editor: an agent edits files on disk, so the tools
// have to get the prover to load and check it themselves (PIDE/check_theories).
//
// Runs against the stock distribution with the extended server; see test/server_target.js.
// Skips itself without one, so it is safe in any run.
const vscode = require('vscode')
const target_ = require('./server_target')
const assert = require('assert')
const fs = require('fs')
const http = require('http')
const { spawn } = require('child_process')
const path = require('path')

const wait = ms => new Promise(r => setTimeout(r, ms))
let passed = 0
const pass = m => { passed++; console.log('PASS: ' + m) }

async function until(what, seconds, probe, interval = 3000) {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) return value
    if (what) console.log(`  ...${what} (${Math.round((deadline - Date.now()) / 1000)}s left)`)
    await wait(interval)
  }
  return undefined
}

const LINES = [
  'theory Agent_Tools',
  '  imports Main',
  'begin',
  '',
  'definition loopy :: "nat \\<Rightarrow> nat" where "loopy n = n"',
  'lemma loopy_loop: "loopy n = loopy (loopy n)" by (simp add: loopy_def)',
  '',
  'definition f :: "nat \\<Rightarrow> nat" where "f n = 0"',
  'lemma f_cond: "n > 5 \\<Longrightarrow> f n = 0" by (simp add: f_def)',
  '',
  '(* a comment with a literal ∀ *)',
  'lemma rr: "rev (rev xs) = xs"',
  '  by blast',
  '',
  'lemma in_proof:',
  '  fixes x :: nat',
  '  assumes "x > 3"',
  '  shows "x \\<noteq> 0"',
  'proof -',
  '  show ?thesis using assms by simp',
  'qed',
  '',
  'lemma app: "length (xs @ ys) = length ys + length xs"',
  '  apply (induct xs)',
  '   apply simp',
  '  apply simp',
  '  done',
  '',
  'fun dbl :: "nat \\<Rightarrow> nat" where',
  '  "dbl 0 = 0"',
  '| "dbl (Suc n) = Suc (Suc (dbl n))"',
  'lemma dbl_add: "dbl n = n + n"',
  '  by (induct n) auto',
  '',
  'end',
]
/** 1-based, as an agent counts. */
const at = prefix => LINES.findIndex(l => l.startsWith(prefix)) + 1

/** ML that sleeps for `seconds`, in Isabelle2025-2 and Isabelle2026 alike: OS.Process, which
    the first sleeps with, is no longer visible to Isabelle/ML in the second, and Time.sleep,
    which replaced it, is new there. Method.sleep is in both, and sleeps once applied -- to
    a theorem that is not a closure state (Drule.dummy_thm is one: RUNTIME skips it).
    In steps of 50 ms up to a deadline from the clock: on the macOS runners one sleep of
    1 s sometimes returned at once, and the slow step it stood for came back under 100 ms. */
const SLEEP = seconds =>
  `(let val d = Time.+ (Time.now (), Time.fromSeconds ${seconds}) in ` +
  'while Time.< (Time.now (), d) do ' +
  'ignore (Method.sleep (Time.fromMilliseconds 50) (\\<^context>, Drule.asm_rl)) end)'

/** A theory whose second command takes the prover `seconds` to run, as a loop would, then
    ends. The sleep is on line 5, the lemma after it on line 7. */
const slowTheory = (name, seconds) => [`theory ${name}`, '  imports Main', 'begin', '',
  `ML \\<open>${SLEEP(seconds)}\\<close>`, '',
  'lemma "rev (rev xs) = xs"', '  by simp', '', 'end', ''].join('\n')

/** Starts an MCP stdio server as Claude Code does, and returns a call function. */
function stdioServer(command, args, cwd, env) {
  const clean = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !k.startsWith('ELECTRON_') && !k.startsWith('VSCODE_')))
  const child = spawn(command, args, { cwd, env: { ...clean, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const waiting = new Map()
  const notes = []
  let buffer = ''
  let stderr = ''
  child.stderr.on('data', c => { stderr += c })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    let i
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      if (msg.id === undefined) { notes.push(msg); continue }
      waiting.get(msg.id)?.(msg)
      waiting.delete(msg.id)
    }
  })
  let next = 1
  const call = (method, params, seconds = 120) => new Promise((resolve, reject) => {
    const id = next++
    const timer = setTimeout(() => reject(new Error(`no answer to ${method}: ${stderr}`)), seconds * 1000)
    waiting.set(id, msg => { clearTimeout(timer); resolve(msg) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  /** The notifications it sent, progress among them. */
  return { call, notes, close: () => child.stdin.end() }
}

async function run() {
  const target = target_.resolve()
  if (!target) {
    console.log('SKIP: ' + target_.skipReason())
    console.log('SUITE64_SKIPPED')
    return
  }
  console.log(target.label)

  const ext = vscode.extensions.getExtension('yfprojects.vscode-isabelle')
  await ext.activate()

  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath
  const file = path.join(ws, 'Agent_Tools.thy')
  const text = LINES.join('\n') + '\n'
  fs.writeFileSync(file, text, 'utf8')

  await target_.apply(target)
  await vscode.workspace.getConfiguration('isabelle').update('agents.enabled', true,
    vscode.ConfigurationTarget.Global)
  await vscode.commands.executeCommand('isabelle.restartServer')
  const server = await until('starting the extended server', 240, async () => {
    const s = await vscode.commands.executeCommand('isabelle.serverState')
    return s && s.state === 'Running' ? s : undefined
  })
  assert.ok(server && target_.matches(server, target), 'must be talking to the extended server')
  pass('language server runs against the extended server')

  const call = async (name, args) => {
    const started = Date.now()
    const result = await vscode.commands.executeCommand('isabelle.agentCall', name, args)
    console.log(`--- ${name} ${JSON.stringify(args).slice(0, 120)} (${((Date.now() - started) / 1000).toFixed(1)} s)` +
      `${result.isError ? ' [error]' : ''}\n${result.text}`)
    return result
  }

  // --- check: by relative path, never opened ---
  // `file`, as the argument was called before: a client may still have the old tool list
  const checked = await call('isabelle_check', { file: 'Agent_Tools.thy', timeout_s: 240 })
  assert.ok(!checked.isError, 'check should answer')
  assert.match(checked.text, /checked, with errors/)
  assert.match(checked.text, /1 error\b/)
  assert.match(checked.text, new RegExp(`error at line ${at('  by blast')}:`))
  assert.match(checked.text, /goal[\s\S]*rev \(rev xs\) = xs/)
  assert.match(checked.text, new RegExp(`line ${at('(* a comment')}: literal Unicode; write it as[\\s\\S]*\\\\<forall>`))
  assert.ok(!vscode.workspace.textDocuments.some(d => d.uri.fsPath === file),
    'the theory is checked without being opened')
  pass('isabelle_check loads a theory nobody opened, and reports its error with the goal, in ASCII')

  // --- check: a theory being written has no end yet, and only an end consolidates ---
  /* The ML command writes an x to Agent_Draft.runs each time it runs, so "not checked again"
     is a count rather than a time; the sleep makes the first check wait. */
  const draft = path.join(ws, 'Agent_Draft.thy')
  const runs = path.join(ws, 'Agent_Draft.runs')
  fs.rmSync(runs, { force: true })
  fs.writeFileSync(draft, ['theory Agent_Draft', '  imports Main', 'begin', '',
    'ML_val \\<open>(File.append (Path.append \\<^master_dir> (Path.basic "Agent_Draft.runs")) "x";' +
      ` ${SLEEP(6)})\\<close>`, '',
    'lemma "rev (rev xs) = xs"', '  by simp', ''].join('\n'), 'utf8')
  const ranTimes = () => fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').length : 0
  const timed = async args => {
    const started = Date.now()
    const result = await call('isabelle_check', args)
    return { result, seconds: (Date.now() - started) / 1000 }
  }
  const first = await timed({ path: 'Agent_Draft.thy', timeout_s: 120 })
  assert.match(first.result.text, /Agent_Draft\.thy: checked in/)
  assert.match(first.result.text, /has no end/)
  assert.ok(first.seconds >= 6, 'the first check waits for the theory')
  assert.strictEqual(ranTimes(), 1, 'the first check ran the theory once')
  const again = await timed({ path: 'Agent_Draft.thy', timeout_s: 120 })
  assert.match(again.result.text, /checked in/)
  assert.strictEqual(ranTimes(), 1, `a checked theory is not checked again (${again.seconds} s)`)
  pass('a theory without end is checked once its commands are, and says it has no end')

  const opened = await vscode.window.showTextDocument(vscode.Uri.file(draft))
  /* Room for a wrong second run to start before the check looks: nothing marks the moment
     PIDE has taken in the editor's copy, and without this a regression would pass. */
  await wait(1000)
  const inEditor = await timed({ path: draft, timeout_s: 120 })
  assert.match(inEditor.result.text, /checked in/)
  assert.strictEqual(ranTimes(), 1, `opening a checked theory does not check it again (${inEditor.seconds} s)`)
  assert.strictEqual(vscode.window.activeTextEditor?.document, opened.document)
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
  pass('opening the checked theory in an editor does not check it again')

  // --- check: a command that takes long is named, and a check need not wait for it ---
  const slow = path.join(ws, 'Agent_Slow.thy')
  /* 300 s, longer than any check below waits: a call that waited for the command instead of
     answering would come back with another text than the one asserted, so none of these
     needs a bound on how long it took -- which a loaded CI machine broke. */
  fs.writeFileSync(slow, slowTheory('Agent_Slow', 300), 'utf8')
  const started = await timed({ path: 'Agent_Slow.thy', wait: false })
  assert.ok(!started.result.isError, 'asking for a theory nobody loaded is no error')
  assert.match(started.result.text, /being checked \(\d+% done\)/, `wait false answers at once (${started.seconds} s)`)
  const early = await timed({ path: 'Agent_Slow.thy', timeout_s: 8 })
  assert.match(early.result.text, /still being checked \(\d+%\) when the timeout passed/)
  assert.match(early.result.text, /Running now:\n\s+line 5: ML \\<open>/, 'the slow command is named')
  assert.match(early.result.text, /Waiting for the prover: \d+ commands? \(.*\), the first at line 7: lemma/)
  assert.match(early.result.text, /same command is still running/)
  assert.ok(early.seconds >= 7, `it waits for the timeout (${early.seconds} s)`)
  const peek = await timed({ path: 'Agent_Slow.thy', wait: false })
  assert.match(peek.result.text.split('\n')[0], /^Agent_Slow\.thy: being checked \(\d+% done\): 0 errors/)
  assert.match(peek.result.text, /Running now:\n\s+line 5: ML \\<open>/)
  assert.ok(!/same command is still running/.test(peek.result.text), 'no verdict on a command that just runs')
  /* What the report advises: editing the command that runs ends its run, so the check
     ends with the edit. Had it not, the check would come back with the command still
     running -- as stuck after 30 s -- and not "checked". */
  const slowDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(slow))
  const shorten = new vscode.WorkspaceEdit()
  shorten.replace(slowDoc.uri, slowDoc.lineAt(4).range,
    `ML \\<open>${SLEEP(1)}\\<close>`)
  assert.ok(await vscode.workspace.applyEdit(shorten))
  const slowDone = await timed({ path: 'Agent_Slow.thy', timeout_s: 120 })
  assert.match(slowDone.result.text, /Agent_Slow\.thy: checked in/)
  assert.ok(!/Running now/.test(slowDone.result.text), `the edit ended the run (${slowDone.seconds} s)`)
  await slowDoc.save()
  const after = await timed({ path: 'Agent_Slow.thy', wait: false })
  assert.match(after.result.text, /Agent_Slow\.thy: checked in/, 'a checked theory is the result, whatever wait says')
  pass('a check at its timeout names the command that runs; wait false answers with the progress at once')

  /* A theory whose start fails never runs the rest of it, and stays below 100% for good: the
     check says so, instead of waiting out its timeout and calling the theory unfinished. */
  const badName = path.join(ws, 'Agent_BadName.thy')
  fs.writeFileSync(badName, ['theory Other', '  imports Main', 'begin', 'lemma "True" by simp', 'end', ''].join('\n'), 'utf8')
  const named = await timed({ path: 'Agent_BadName.thy', timeout_s: 120 })
  assert.match(named.result.text, /Agent_BadName\.thy: not checked in/)
  assert.match(named.result.text, /did not run the theory: \d+ commands? never started/)
  assert.match(named.result.text, /Bad theory name "Other"/)
  assert.ok(!/has no end|its commands are checked/.test(named.result.text), 'its commands were not checked')
  const badImport = path.join(ws, 'Agent_BadImport.thy')
  fs.writeFileSync(badImport, ['theory Agent_BadImport', '  imports Main Nonexistent_Theory', 'begin',
    'lemma "True" by simp', 'end', ''].join('\n'), 'utf8')
  const imported = await timed({ path: 'Agent_BadImport.thy', timeout_s: 120 })
  assert.match(imported.result.text, /Agent_BadImport\.thy: not checked in/)
  assert.match(imported.result.text, /did not run the theory/)
  assert.match(imported.result.text, /Bad theory import "[\w.]*Nonexistent_Theory"/)
  // Waiting out the timeout would say "still being checked", not "not checked".
  const glimpse = await timed({ path: 'Agent_BadImport.thy', wait: false })
  assert.match(glimpse.result.text, /being checked \(\d+% done\)/)
  assert.match(glimpse.result.text, /A command has failed and none runs/, 'the hint for the next call')
  pass('a theory whose start fails is reported as not checked, without waiting out the timeout')

  /* A proof method that does not end -- here a tactic that sleeps past the test -- runs
     until its command is edited, and the theory stays at 99%: the check answers once the
     same command has run for 30 s with nothing else moving, not at its timeout. */
  const stuckFile = path.join(ws, 'Agent_Stuck.thy')
  fs.writeFileSync(stuckFile, ['theory Agent_Stuck', '  imports Main', 'begin', '',
    'lemma "True"',
    `  by (tactic \\<open>fn st => (${SLEEP(300)}; all_tac st)\\<close>)`,
    '', 'lemma "rev (rev xs) = xs"', '  by simp', '', 'end', ''].join('\n'), 'utf8')
  const stuck = await timed({ path: 'Agent_Stuck.thy', timeout_s: 110 })
  assert.match(stuck.result.text, /^Agent_Stuck\.thy: no progress for \d+ s \(\d+% done\)/)
  assert.match(stuck.result.text, /probably stuck/)
  assert.match(stuck.result.text, /Running now:\n\s+line 6: by \(tactic/, 'the stuck command is named')
  assert.ok(!/same command is still running/.test(stuck.result.text), 'no second verdict')
  // At its timeout the check would say "still being checked", not "no progress".
  assert.ok(stuck.seconds >= 30, `the command ran 30 s before it was called stuck (${stuck.seconds} s)`)
  const stuckAt = Date.now()
  const stuckState = await call('isabelle_state', { path: 'Agent_Stuck.thy', line: 6 })
  const stuckStateSeconds = (Date.now() - stuckAt) / 1000
  assert.match(stuckState.text, /\[running\]/)
  assert.match(stuckState.text, /still running this command/)
  // Had state waited for the command (300 s), it would not say that it still runs.
  /* As the report advises: the edit ends the run. */
  const stuckDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(stuckFile))
  const unstick = new vscode.WorkspaceEdit()
  unstick.replace(stuckDoc.uri, stuckDoc.lineAt(5).range, '  by simp')
  assert.ok(await vscode.workspace.applyEdit(unstick))
  await stuckDoc.save()
  const unstuck = await timed({ path: 'Agent_Stuck.thy', timeout_s: 120 })
  assert.match(unstuck.result.text, /Agent_Stuck\.thy: checked in/)
  pass(`a command that runs on is named after ${stuck.seconds.toFixed(0)} s, not at the timeout; state answers in ${stuckStateSeconds.toFixed(0)} s`)

  // --- state ---
  const state = await call('isabelle_state', { path: file, line: at('   apply simp') })
  assert.match(state.text, /apply simp/)
  assert.match(state.text, /goal \(1 subgoal\)/)
  assert.match(state.text, /length \(\(a # xs\) @ ys\)|length \(xs @ ys\)/)
  const inner = await call('isabelle_state', { path: file, line: at('  show ?thesis') })
  assert.match(inner.text, /enclosing goal/, 'the goal of the lemma around the show')
  pass('isabelle_state gives the goals at a line and the enclosing ones')

  // --- try: the file's goal ---
  const before = fs.readFileSync(file, 'utf8')
  const tried = await call('isabelle_try', { path: file, line: at('  by blast'),
    candidates: ['by simp', 'by blast', 'apply (induct xs)', 'thm rev_rev_ident', 'sorry'] })
  assert.match(tried.text, /PROVED \(\d+ ms\): by simp/)
  assert.match(tried.text, /ERROR \(\d+ ms\): by blast/)
  assert.match(tried.text, /GOALS_LEFT \(\d+ ms\): apply \(induct xs\)[\s\S]*2 subgoals/)
  assert.match(tried.text, /OUTPUT \(\d+ ms\): thm rev_rev_ident\n\s+rev \(rev \?xs\) = \?xs/)
  assert.match(tried.text, /PROVED WITH 1 SORRY, an outline and not yet a proof \(\d+ ms\): sorry\n\s+hole 1, goals:\n\s+[\s\S]*rev \(rev xs\) = xs/)
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'the file is not touched')
  const onLemma = await call('isabelle_try', { path: file, line: at('lemma rr'), candidates: ['by simp'] })
  assert.match(onLemma.text, /PROVED/, 'the line of a lemma means its goal')
  pass('isabelle_try tries candidates on the goal at a line, without editing the file')

  // --- try: a simp loop, and a watched rule ---
  const loop = await call('isabelle_try', { path: file, line: at('lemma rr'), goal: 'loopy 3 = 3',
    candidates: ['by (simp add: loopy_loop)'], timeout_s: 3 })
  assert.match(loop.text, /TIMEOUT/)
  assert.match(loop.text, /loopy_loop x\d+/)
  assert.match(loop.text, /cycle: loopy_loop/)
  pass('a simp loop comes back as a timeout with its rule and cycle')

  const watched = await call('isabelle_try', { path: file, line: at('lemma rr'), goal: 'f m = 0',
    candidates: ['by (simp add: f_cond)'], watch_rules: ['f_cond'] })
  assert.match(watched.text, /f_cond \[condition failed\]/)
  assert.match(watched.text, /5 < m \\<Longrightarrow> f m \\<equiv> 0/)
  assert.match(watched.text, /premises as simp saw them:\n\s+5 < m/)
  pass('a watched conditional rule shows its instance, its premise and that the condition failed')

  // --- try: goals of one's own ---
  const own = await call('isabelle_try', { path: file, line: at('  show ?thesis'), goal: 'x > 1',
    candidates: ['using assms by simp', 'by simp'] })
  assert.match(own.text, /goal tried:[\s\S]*(x > 1|1 < x)/)
  assert.match(own.text, /PROVED \(\d+ ms\): using assms by simp/, 'the proof\'s fixes and assumptions are there')
  assert.match(own.text, /ERROR \(\d+ ms\): by simp/)
  const helper = await call('isabelle_try', { path: file, line: at('lemma app'),
    goal: 'rev (xs @ ys) = rev ys @ rev xs', candidates: ['by simp'] })
  assert.match(helper.text, /PROVED/)
  const badGoal = await call('isabelle_try', { path: file, line: at('lemma app'),
    goal: 'True \\<and>', candidates: ['by simp'] })
  assert.ok(badGoal.isError && /could not be stated/.test(badGoal.text))
  pass('isabelle_try states goals of one\'s own, in a proof and at the theory level')

  // --- try: outlines with sorry, and the time of each step ---
  const outline = await call('isabelle_try', { path: file, line: at('lemma app'), candidates: [
    'proof (induct xs)\n  case Nil\n  show ?case sorry\nnext\n  case (Cons x xs)\n  then show ?case sorry\nqed',
    'oops',
    `apply (induct xs)\n ML_val \\<open>${SLEEP(1)}\\<close>\n apply simp_all\n done`,
  ] })
  assert.match(outline.text, /PROVED WITH 2 SORRY, an outline and not yet a proof \(\d+ ms\): proof \(induct xs\)/)
  assert.match(outline.text, /hole 1, the sorry at line 3 of the candidate, goals:\n[\s\S]*length \(\[\] @ ys\)/)
  assert.match(outline.text, /hole 2, the sorry at line 6 of the candidate, goals:\n[\s\S]*length \(\(x # xs\) @ ys\)/)
  assert.match(outline.text, /ERROR \(\d+ ms\): oops\n\s+gives the proof up/)
  // The step sleeps until a second has passed (SLEEP). It need not head the list: a macOS
  // runner once took 2 s over `apply simp_all`, which then came first. On a failure, the
  // candidate's own block: the runner's log shows only the first lines of the whole answer.
  const sleeper = outline.text.slice(Math.max(0, outline.text.indexOf('apply (induct xs)') - 60))
  assert.match(outline.text, /PROVED \(\d+ ms(, slow: prefer a faster proof)?\): apply \(induct xs\)[\s\S]*slowest steps:\n(?:\s+\d+ ms, line \d+: .*\n)*?\s+\d{4,} ms, line 2: ML_val/,
    'the slow step is not named:\n' + sleeper.slice(0, 1200))
  pass('an outline with sorry comes back with the goal of each hole; a slow step is named')

  /* Each hole is a handle of its own: its goal stated with what the outline assumed there (the
     induction hypothesis, chained by `then`), and a proof tried from it replaces the sorry.
     The handle of the whole outline is the theory after it, with no goal. */
  const hole2 = outline.text.slice(outline.text.indexOf('hole 2'), outline.text.indexOf('ERROR'))
  assert.match(hole2, /stated on its own, with what the outline assumed there[^\n]*\n\s+1\. [\s\S]*length \(xs @ ys\) = length ys \+ length xs \\<Longrightarrow>\s+length \(\(x # xs\) @ ys\)/,
    'the hole stated with its hypothesis:\n' + hole2)
  assert.match(hole2, /a proof `by M` of it goes in place of the sorry as: (using .* )?by M/)
  const holeId = (/handle (h\d+): try proofs for this hole/.exec(hole2) || [])[1]
  assert.ok(holeId, 'the hole has a handle:\n' + hole2)
  const filled = await call('isabelle_try', { from: holeId, candidates: ['by simp'] })
  assert.match(filled.text, /PROVED \(\d+ ms\): by simp/, 'a proof of the hole from its handle:\n' + filled.text)
  assert.match(filled.text, /the steps so far[^\n]*\n[\s\S]*then show \?case\n\s+by simp/,
    'the steps: the outline up to the sorry, then the proof in its place')
  const outlineEnd = /PROVED WITH 2 SORRY[\s\S]*?handle (h\d+): the theory after this closed proof, with no goal[^\n]*use their handles above/.exec(outline.text)
  assert.ok(outlineEnd, 'the outline\'s own handle says it has no goal')
  const noGoal = await call('isabelle_try', { from: outlineEnd[1], candidates: ['by simp'] })
  assert.match(noGoal.text, new RegExp(`${outlineEnd[1]} is the theory after a closed proof: there is no goal`))
  pass('each hole of an outline is a handle, with its goal stated on its own; a proof from it fills the hole')

  /* Induction on a goal under \<And>: the hypothesis is a fact with a schematic variable,
     length (xs @ ?ys) = ..., which no literal can name. It is a premise for all ys, and the
     using names it. */
  const general = await call('isabelle_try', { path: file, line: at('lemma app'),
    goal: '\\<And>ys. length (xs @ ys) = length ys + length xs',
    candidates: ['proof (induct xs)\n  case Nil\n  show ?case sorry\nnext\n  case (Cons x xs)\n  show ?case sorry\nqed'] })
  const ghole = general.text.slice(general.text.indexOf('hole 2'))
  assert.match(ghole, /stated on its own[^\n]*\n\s+1\. [\s\S]*\(\\<And>ys\.\s+length \(xs @ ys\) = length ys \+ length xs\) \\<Longrightarrow>/,
    'the schematic hypothesis as a premise for all ys:\n' + ghole)
  // Once: the case has it both as an assumption and as Cons.hyps, with ?ys.
  assert.strictEqual(ghole.split('(\\<And>ys. length (xs @ ys)').length, 2, 'the hypothesis once:\n' + ghole)
  const gusing = /goes in place of the sorry as: (using .+?) by M/.exec(ghole)
  assert.ok(gusing, 'a using for the hypothesis:\n' + ghole)
  const gid = /handle (h\d+): try proofs for this hole/.exec(ghole)[1]
  const gfilled = await call('isabelle_try', { from: gid, candidates: [`${gusing[1]} by simp`] })
  assert.match(gfilled.text, /PROVED/, 'the hint\'s using proves the hole:\n' + gfilled.text)
  const gctx = await call('isabelle_context', { from: gid, relevant: false })
  assert.match(gctx.text, /local facts:[\s\S]*Cons\.\w+:/, gctx.text)
  assert.ok(!/unnamed/.test(gctx.text), 'no unnamed facts:\n' + gctx.text)
  assert.ok(!/prems:\s*\n\s*\S+:/.test(gctx.text) && !/prems:\s*$/m.test(gctx.text), 'no empty prems:\n' + gctx.text)
  pass('a hole under an induction hypothesis with a schematic variable is stated for all its values')

  const counter = await call('isabelle_try', { path: file, line: at('lemma rr'), goal: 'rev xs = xs',
    candidates: ['quickcheck', 'nitpick'], timeout_s: 60 })
  assert.match(counter.text, /OUTPUT \(\d+ ms\): quickcheck\n[\s\S]*Quickcheck found a counterexample/)
  assert.match(counter.text, /OUTPUT \(\d+ ms\): nitpick\n[\s\S]*Nitpick found a counterexample/)
  pass('quickcheck and nitpick as candidates give their counterexamples')

  // --- try: handles, to go on from a state ---
  /** The handle of a candidate: the first after its header. */
  const handleOf = (result, text) => {
    const start = result.text.indexOf(`): ${text}`)
    const m = start >= 0 && /handle (h\d+): go on from this state/.exec(result.text.slice(start))
    assert.ok(m, `a handle for ${text}`)
    return m[1]
  }
  const induct = await call('isabelle_try', { path: file, line: at('  apply (induct xs)'),
    candidates: ['apply (induct xs)'] })
  assert.match(induct.text, /GOALS_LEFT[\s\S]*each goal left, stated on its own[\s\S]*1\. length \(\[\] @ ys\)/)
  assert.match(induct.text, /stated on its own[\s\S]*2\. \\<And>\w+ xs\.\s+length \(xs @ ys\) = length ys \+ length xs \\<Longrightarrow>/)
  const h1 = handleOf(induct, 'apply (induct xs)')
  const nil = await call('isabelle_try', { from: h1, candidates: ['apply simp'] })
  assert.match(nil.text, /GOALS_LEFT[\s\S]*1 subgoal/)
  assert.match(nil.text, new RegExp(`the steps so far, from line ${at('  apply (induct xs)')}:\\n\\s+apply \\(induct xs\\)\\n\\s+apply simp`))
  const h2 = handleOf(nil, 'apply simp')
  const cons = await call('isabelle_try', { from: h2, candidates: ['apply simp', 'done'] })
  assert.match(cons.text, /NO_SUBGOALS \(\d+ ms\): apply simp/)
  assert.match(cons.text, /ERROR \(\d+ ms\): done/)
  const finished = await call('isabelle_try', { from: handleOf(cons, 'apply simp'), candidates: ['done'] })
  assert.match(finished.text, /PROVED \(\d+ ms\): done[\s\S]*apply \(induct xs\)\n\s+apply simp\n\s+apply simp\n\s+done/)
  const branch = await call('isabelle_try', { from: h1, candidates: ['apply simp_all'] })
  assert.match(branch.text, /NO_SUBGOALS/, 'an earlier handle still works: a branch')
  /* An apply proof takes no `have`: a goal of one's own there, as a restated goal of a handle
     is, goes after `proof -`. */
  const inApply = await call('isabelle_try', { path: file, line: at('  apply (induct xs)'),
    goal: 'length ([] @ ys) = length ys + length []', candidates: ['by simp'] })
  assert.match(inApply.text, /PROVED/, 'a goal of one\'s own in an apply proof')
  const gone = await call('isabelle_try', { from: 'h99999', candidates: ['done'] })
  assert.ok(gone.isError && /There is no handle h99999/.test(gone.text))
  pass('handles go on from a state step by step, branch from an earlier one, and give the steps so far')

  /* What obtain adds is a premise of the goal stated on its own; proved there, the proof goes
     on from the handle with those facts. */
  const showLine = at('  show ?thesis')
  const obtained = await call('isabelle_try', { path: file, line: showLine,
    candidates: ['proof -\n  obtain y where "x = Suc y" using assms by (cases x) auto'] })
  const stated = /1\. (\\<And>y\. x = Suc y \\<Longrightarrow> x \\<noteq> 0)/.exec(obtained.text)
  assert.ok(stated, 'the goal left after obtain, with y bound and its fact as a premise')
  assert.match(obtained.text, /goes on from h\d+ as: show \?thesis using \\<open>x = Suc y\\<close> by M/)
  const alone = await call('isabelle_try', { path: file, line: showLine, goal: stated[1], candidates: ['by simp'] })
  assert.match(alone.text, /PROVED/, 'the statement reads at the line the chain started at')
  const back = await call('isabelle_try', { from: handleOf(obtained, 'proof -'),
    candidates: ['show ?thesis using \\<open>x = Suc y\\<close> by simp\nqed'] })
  assert.match(back.text, /PROVED/)
  pass('a goal left after obtain is stated on its own, and its proof goes on from the handle')

  const handlesFile = path.join(ws, 'Agent_Handles.thy')
  const handlesText = ['theory Agent_Handles', '  imports Main', 'begin', '(* one *)', '',
    'lemma "rev (rev xs) = xs"', '  by simp', '', 'end', ''].join('\n')
  fs.writeFileSync(handlesFile, handlesText, 'utf8')
  const fresh = await call('isabelle_try', { path: 'Agent_Handles.thy', line: 7, candidates: ['apply simp'] })
  const h3 = handleOf(fresh, 'apply simp')
  const unchanged = await call('isabelle_try', { from: h3, candidates: ['done'] })
  assert.ok(!/The theory changed/.test(unchanged.text))
  fs.writeFileSync(handlesFile, handlesText.replace('(* one *)', '(* two *)'), 'utf8')
  const stale = await call('isabelle_try', { from: h3, candidates: ['done'] })
  assert.match(stale.text, /^The theory changed above line 7 since h\d+'s chain started there/)
  assert.match(stale.text, /PROVED/, 'a stale handle still answers')
  pass('a handle whose theory changed above its chain says so')

  // --- a call that takes longer than its wait goes on in the background, as a job ---
  /* The lemma on line 7 comes after an ML command that runs for minutes, so every call that
     needs the prover at that line waits for it: the case that held an agent up. Editing the ML
     command ends its run. */
  const jobFile = path.join(ws, 'Agent_Job.thy')
  fs.writeFileSync(jobFile, slowTheory('Agent_Job', 300), 'utf8')
  const handedOver = await call('isabelle_try', { path: 'Agent_Job.thy', line: 7,
    candidates: ['apply (induct xs)'], wait_s: 3 })
  assert.ok(!handedOver.isError, 'a call that goes on in the background is no error')
  const jobId = /isabelle_try goes on in the background as job (j\d+) \(trying apply \(induct xs\) at line 7; \d+ s so far\)/
    .exec(handedOver.text)?.[1]
  assert.ok(jobId, 'the answer names the job')
  assert.match(handedOver.text, /Agent_Job\.thy is still being checked \(\d+%\)/, 'and where the prover is')
  assert.match(handedOver.text, /Running now:\n\s+line 5: ML \\<open>/)
  assert.match(handedOver.text, new RegExp(`isabelle_job with job: "${jobId}"`), 'and how to collect it')
  const looked = await call('isabelle_job', { job: jobId, wait_s: 0 })
  assert.ok(!looked.isError)
  assert.match(looked.text, new RegExp(`^Job ${jobId} is still running`))
  const noJob = await call('isabelle_job', { job: 'j9999' })
  assert.ok(noJob.isError)
  assert.match(noJob.text, /There is no job j9999/)
  assert.match((await call('isabelle_job', {})).text, /No job given/)

  // The other tools that can take long hand over alike; wait_s 0 starts each as a job at once.
  const others = {
    isabelle_state: { path: 'Agent_Job.thy', line: 8 },
    isabelle_context: { path: 'Agent_Job.thy', line: 7, relevant: false },
    isabelle_sledgehammer: { path: 'Agent_Job.thy', line: 7, timeout_s: 20 },
    isabelle_find_theorems: { path: 'Agent_Job.thy', line: 7, query: '"rev (rev _)"' },
    isabelle_profile: { path: 'Agent_Job.thy' },
  }
  const ids = {}
  for (const [tool, args] of Object.entries(others)) {
    const started = await call(tool, { ...args, wait_s: 0 })
    assert.ok(!started.isError, started.text)
    const m = new RegExp(`^${tool} goes on in the background as job (j\\d+)`).exec(started.text)
    assert.ok(m, `${tool} answers with a job: ${started.text}`)
    ids[tool] = m[1]
  }
  assert.strictEqual(new Set([jobId, ...Object.values(ids)]).size, 6, 'each job has an id of its own')

  const jobDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(jobFile))
  const endIt = new vscode.WorkspaceEdit()
  endIt.replace(jobDoc.uri, jobDoc.lineAt(4).range, `ML \\<open>${SLEEP(1)}\\<close>`)
  assert.ok(await vscode.workspace.applyEdit(endIt))
  const collected = await call('isabelle_job', { job: jobId, wait_s: 120 })
  assert.ok(!collected.isError, collected.text)
  assert.match(collected.text, /GOALS_LEFT \(\d+ ms\): apply \(induct xs\)[\s\S]*2 subgoals/)
  const fromJob = await call('isabelle_try', { from: handleOf(collected, 'apply (induct xs)'),
    candidates: ['apply simp'] })
  assert.match(fromJob.text, /GOALS_LEFT/, 'the handles of a job are kept, whoever waited for it')
  const twice = await call('isabelle_job', { job: jobId, wait_s: 0 })
  assert.strictEqual(twice.text, collected.text, 'a job that has ended answers again as it did')
  const answers = {}
  for (const tool of Object.keys(others)) {
    answers[tool] = await call('isabelle_job', { job: ids[tool], wait_s: 120 })
    assert.ok(!answers[tool].isError, `${tool}: ${answers[tool].text}`)
  }
  assert.match(answers.isabelle_state.text, /^line 8: by simp {2}\[finished\]/)
  assert.match(answers.isabelle_context.text, /goal:[\s\S]*rev \(rev xs\) = xs/)
  assert.match(answers.isabelle_sledgehammer.text, /Sledgehammer/)
  assert.match(answers.isabelle_find_theorems.text, /found \d+ theorem\(s\)[\s\S]*rev \(rev \?xs\) = \?xs/)
  assert.match(answers.isabelle_profile.text, /^Agent_Job\.thy: /)
  // An agent that wants no waiting starts a try as a job at once.
  const atOnce = await call('isabelle_try', { path: 'Agent_Job.thy', line: 7,
    candidates: ['by simp'], wait_s: 0 })
  const startedId = /as job (j\d+)/.exec(atOnce.text)?.[1]
  assert.ok(startedId, atOnce.text)
  assert.match((await call('isabelle_job', { job: startedId, wait_s: 120 })).text, /PROVED \(\d+ ms\): by simp/)
  // A call that is done within its wait answers as always, and leaves no job.
  const quick = await call('isabelle_try', { path: 'Agent_Job.thy', line: 7, candidates: ['by simp'] })
  assert.match(quick.text, /PROVED/)
  assert.ok(!/job/.test(quick.text))
  pass('a call that outlasts its wait goes on as a job, collected with isabelle_job with its handles')

  // --- context: definitions, facts, relevant facts ---
  const ofRr = await call('isabelle_context', { path: file, line: at('lemma rr') })
  assert.match(ofRr.text, /goal:[\s\S]*rev \(rev xs\) = xs/)
  assert.match(ofRr.text, /rev :: [^\n]*\n\s+by rev\.simps:\n\s+rev \[\] = \[\]/, 'a primrec, by its simps')
  assert.match(ofRr.text, /variables: xs :: 'a list/)
  assert.match(ofRr.text, /relevance filter \(MePo\), best first:\n\s+\S+:\n/, 'some relevant facts')
  // Each statement once, whatever its variables are called.
  const statementsOf = text => text.slice(text.indexOf('relevance filter')).split('\n')
    .filter(l => /^ {6}\S/.test(l)).map(l => {
      const names = new Map()
      return l.trim().replace(/\?[A-Za-z][\w']*(\.\d+)?/g, v => {
        if (!names.has(v)) names.set(v, `?${names.size}`)
        return names.get(v)
      })
    })
  const rrFacts = statementsOf(ofRr.text)
  assert.strictEqual(new Set(rrFacts).size, rrFacts.length, 'a relevant fact twice:\n' + ofRr.text)
  const ofDbl = await call('isabelle_context', { path: file, line: at('lemma dbl_add'), relevant: false })
  assert.match(ofDbl.text, /dbl :: nat \\<Rightarrow> nat\n\s+by dbl\.simps:\n\s+dbl 0 = 0/,
    'a fun of this theory, by its simps (its spec rules have no name)')
  const ofF = await call('isabelle_context', { path: file, line: at('lemma f_cond'), goal: 'f m = 0',
    relevant: false })
  assert.match(ofF.text, /f :: nat \\<Rightarrow> nat\n\s+by f_def:\n\s+f \?n = 0/, 'a definition, by its _def')
  assert.ok(!/zero_finite|Zero_nat_def/.test(ofF.text), 'not the instances of a type class operation')
  assert.ok(!/relevance filter/.test(ofF.text), 'relevant: false leaves them out')
  const inProof = await call('isabelle_context', { path: file, line: at('  show ?thesis'), relevant: false })
  assert.match(inProof.text, /variables: x :: nat/)
  assert.match(inProof.text, /assms:[\s\S]*3 < x/, 'the assumptions of the proof')
  const ofHandle = await call('isabelle_context', { from: h1 })
  assert.match(ofHandle.text, /goal:[\s\S]*length \(\[\] @ ys\)/)
  assert.match(ofHandle.text, /relevance filter \(MePo\), best first:\n\s+\S+:\n/, 'relevant facts of a handle\'s goal')
  pass('isabelle_context gives the definitions in a goal, the facts of the proof, and relevant facts')

  // --- profile, and the proofs a check finds left out ---
  const profiled = path.join(ws, 'Agent_Profile.thy')
  fs.writeFileSync(profiled, ['theory Agent_Profile', '  imports Main', 'begin', '',
    'lemma slow_one: "True"',
    `  apply (tactic \\<open>fn st => (${SLEEP(2)}; Seq.single st)\\<close>)`,
    '  by simp', '',
    'lemma quick: "rev (rev xs) = xs"', '  by simp', '',
    'lemma skipped: "length (xs @ ys) = length ys + length xs"', '  sorry', '',
    'end', ''].join('\n'), 'utf8')
  const prof = await call('isabelle_profile', { path: 'Agent_Profile.thy' })
  assert.match(prof.text, /^Agent_Profile\.thy: [\d.]+ s in all, over \d+ commands; checked\./)
  assert.match(prof.text, /slowest proofs[^\n]*\n\s+[2-9]\.\d\d s {2}slow_one \(line 5\); slowest: line 6, apply \(tactic/)
  assert.match(prof.text, /not counted: \d+ commands outside proofs/)
  const without = await call('isabelle_profile', { path: 'Agent_Profile.thy', exclude: ['slow_one'] })
  assert.ok(!/ slow_one \(line/.test(without.text))
  assert.match(without.text, /excluded: \d+ commands?, [2-9]\.\d\d s \(exclude: slow_one\)/)
  const only = await call('isabelle_profile', { path: 'Agent_Profile.thy', match: ['quick'], min_s: 0 })
  assert.match(only.text, / quick \(line 9\)/)
  assert.ok(!/slow_one \(line/.test(only.text))
  const commandsAll = await call('isabelle_profile', { path: 'Agent_Profile.thy', by: 'command', kinds: 'all' })
  assert.match(commandsAll.text, /slowest commands:\n\s+[2-9]\.\d\d s {2}line 6: apply \(tactic[^\n]*\(in slow_one\)/)
  assert.ok(!/not counted/.test(commandsAll.text))
  pass('isabelle_profile names the slowest lemma and its command, and leaves out what is excluded')

  const skippedCheck = await call('isabelle_check', { path: 'Agent_Profile.thy' })
  assert.match(skippedCheck.text, /1 sorry/)
  assert.match(skippedCheck.text, /Proofs left out, with the goals each skips:\n\s+line 13: sorry\n[\s\S]*length \(xs @ ys\) = length ys \+ length xs/)
  pass('isabelle_check lists each sorry with the goal it skips')

  // --- find_theorems ---
  const found = await call('isabelle_find_theorems', { path: file, query: '"rev (rev _)"' })
  // The theory's own rr states the library's rev_rev_ident again, which find_theorems drops
  assert.match(found.text, /found \d+ theorem\(s\)[\s\S]*rev \(rev \?xs\) = \?xs/)
  pass('isabelle_find_theorems searches the facts at the end of the theory')

  // --- sledgehammer ---
  const hammered = await call('isabelle_sledgehammer', { path: file, line: at('  by blast'), timeout_s: 20 })
  if (/that check:/.test(hammered.text)) {
    assert.match(hammered.text, /by /)
    assert.ok(!/premises included/.test(hammered.text), 'no note on a goal without premises')
    // A goal with premises, as a hole is stated: its proofs need the hole's using there.
    const premised = await call('isabelle_sledgehammer', { path: file, line: at('lemma rr'),
      goal: '(x::nat) > 3 \\<Longrightarrow> x \\<noteq> 0', timeout_s: 20 })
    if (/that check:/.test(premised.text)) {
      assert.match(premised.text, /premises included[\s\S]*write the `using` isabelle_try gave/)
    }
    pass('isabelle_sledgehammer finds proofs and checks them')
  } else {
    console.log('NOTE: Sledgehammer found nothing that checks here (provers missing?)')
  }

  /* A job of its own (vscode_sledgehammer.ML): editing the command it runs on, which ended
     the old query, leaves it running. The lemma's statement is written differently a moment
     into the run -- a new command for the prover, with the same goal. */
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file))
  const appLine = at('lemma app') - 1
  const restate = async (from, to) => {
    const col = doc.lineAt(appLine).text.indexOf(from)
    const we = new vscode.WorkspaceEdit()
    we.replace(doc.uri, new vscode.Range(appLine, col, appLine, col + from.length), to)
    assert.ok(await vscode.workspace.applyEdit(we))
  }
  const editedRun = call('isabelle_sledgehammer', { path: file, line: at('lemma app'), timeout_s: 20 })
  await wait(1500)
  await restate('length ys + length xs"', 'length ys + length (xs)"')
  const edited = await editedRun
  await restate('length ys + length (xs)"', 'length ys + length xs"')
  assert.ok(!edited.isError, 'the run should not end with the edit')
  assert.ok(!/changed at this position/.test(edited.text))
  if (/that check:/.test(edited.text)) pass('isabelle_sledgehammer goes on while its command is edited')
  else console.log('NOTE: no proof that checks after the edit (provers missing?)')

  /* A call the agent cancels cancels its job: the two calls after it, at once, run side by
     side rather than one of them waiting for the cancelled run's slot until its timeout. */
  const hard = '(x::nat) ^ 3 + y ^ 3 \\<noteq> z ^ 3 \\<or> x * y * z = 0'
  const cancelledAt = Date.now()
  const cancelled = await vscode.commands.executeCommand('isabelle.agentCall', 'isabelle_sledgehammer',
    { path: file, line: at('lemma app'), goal: hard, timeout_s: 40 }, 4000)
  assert.ok(cancelled.isError && /Cancelled/.test(cancelled.text), 'the call should be cancelled')
  // A call that ignored the cancellation would come back with Sledgehammer's answer instead.
  /* The server runs two jobs at a time and says "queued" of one that waits for a slot.
     Checked by what it said, not by how long the calls took: the bound this replaced (both
     within 30 s) is also what one run after the other takes on a slow machine, and failed on
     a loaded macOS runner. A run cancelled before it started frees its slot only when it
     would have started, so a call may queue briefly then; that case is told apart. */
  const updates = async () =>
    ((await vscode.commands.executeCommand('isabelle.sledgehammerState')) || {}).updates || []
  const agentUpdates = async () =>
    (await updates()).filter(u => u.id.startsWith('agent-') && u.at >= cancelledAt)
  const cancelledId = ((await agentUpdates()).find(u => u.status === 'starting' || u.status === 'queued') || {}).id
  /* The call answers the moment it is cancelled; the server's "cancelled" comes after. */
  let ofCancelled = []
  for (const deadline = Date.now() + 15000; Date.now() < deadline; await wait(200)) {
    ofCancelled = (await agentUpdates()).filter(u => u.id === cancelledId)
    if (ofCancelled.some(u => u.status === 'cancelled')) break
  }
  const ranBeforeCancel = ofCancelled.some(u => u.status === 'running')
  const twoAt = Date.now()
  const [one, two] = await Promise.all([
    call('isabelle_sledgehammer', { path: file, line: at('lemma rr'), timeout_s: 15 }),
    call('isabelle_sledgehammer', { path: file, line: at('lemma app'), timeout_s: 15 }),
  ])
  const both = (Date.now() - twoAt) / 1000
  assert.ok(!one.isError && !two.isError, 'both calls should answer')
  const queued = (await updates()).filter(u => u.id.startsWith('agent-') && u.at >= twoAt && u.status === 'queued')
  if (ranBeforeCancel) {
    assert.strictEqual(queued.length, 0,
      `side by side, and no slot held by the cancelled run: ${JSON.stringify(queued)} (${both.toFixed(1)} s)`)
  } else {
    console.log(`NOTE: the cancelled run (${cancelledId}) had not started, so a call may queue until it would have`)
  }
  pass(`a cancelled call frees its slot, and two calls run at once (${both.toFixed(1)} s)`)

  // --- the endpoint, as Copilot or the relay reach it ---
  const endpoint = await vscode.commands.executeCommand('isabelle.agentEndpoint')
  assert.ok(endpoint.url && endpoint.token, 'the endpoint runs while the setting is on')
  assert.ok(fs.existsSync(endpoint.relay), 'the relay is installed in global storage')
  const reply = await new Promise((resolve, reject) => {
    const req = http.request(endpoint.url, { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.token}` } }, res => {
      let data = ''
      res.on('data', c => { data += c })
      res.on('end', () => resolve(JSON.parse(data)))
    })
    req.on('error', reject)
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'isabelle_state', arguments: { path: file, line: at('  done') } } }))
  })
  assert.match(reply.result.content[0].text, /done/)
  pass('the MCP endpoint answers a tool call')

  // --- Claude Code's way in: the .mcp.json the setup writes, and the relay it starts ---
  const mcpFile = path.join(ws, '.mcp.json')
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { other: { command: 'other-server' } } }))
  await vscode.commands.executeCommand('isabelle.agentSetUpFiles', ws, ['mcp', 'copilot'])
  await vscode.commands.executeCommand('isabelle.agentSetUpFiles', ws, ['copilot'])
  const mcp = JSON.parse(fs.readFileSync(mcpFile, 'utf8'))
  assert.deepStrictEqual(mcp.mcpServers.other, { command: 'other-server' }, 'other servers are kept')
  const entry = mcp.mcpServers.isabelle
  assert.strictEqual(entry.type, 'stdio')
  assert.strictEqual(entry.args[0], endpoint.relay, '.mcp.json names the installed relay')
  const instructions = fs.readFileSync(path.join(ws, '.github', 'copilot-instructions.md'), 'utf8')
  assert.strictEqual(instructions.split('<!-- isabelle-vscode:agents -->').length, 2,
    'the guide is in the Copilot instructions once, however often the setup runs')
  assert.match(instructions, /isabelle_check/)
  pass('the setup merges its server into .mcp.json and its guide into the Copilot instructions')

  const relay = stdioServer(entry.command, entry.args, ws, entry.env)
  const init = await relay.call('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'suite64', version: '0' } })
  assert.strictEqual(init.result.serverInfo.name, 'isabelle')
  assert.match(init.result.instructions, /isabelle_check/)
  const tools = await relay.call('tools/list', {})
  assert.strictEqual(tools.result.tools.length, 8, 'the eight isabelle_* tools')
  const viaRelay = await relay.call('tools/call',
    { name: 'isabelle_check', arguments: { path: 'Agent_Tools.thy' } })
  console.log('--- via the relay:\n' + viaRelay.result.content[0].text)
  assert.ok(!viaRelay.result.isError, 'the relay answered with an error: ' + viaRelay.result.content[0].text)
  assert.match(viaRelay.result.content[0].text, /1 error\b/)
  pass(`the relay that .mcp.json starts (${path.basename(entry.command)}) reaches this window's prover`)

  /* The agent goes on while a check runs: through the relay, a call made while another is
     under way is answered at once, not after it. */
  /* By order, not by time: the call is answered before the check ends. The check's command
     sleeps 300 s, so a call held up behind it could not come first, however slow the
     machine; once answered, an edit of that command ends the check, as above. */
  const slow2 = path.join(ws, 'Agent_Slow2.thy')
  fs.writeFileSync(slow2, slowTheory('Agent_Slow2', 300), 'utf8')
  let longEnded = false
  const longCheck = relay.call('tools/call', { name: 'isabelle_check',
    arguments: { path: 'Agent_Slow2.thy', timeout_s: 120 }, _meta: { progressToken: 'slow2' } })
  void longCheck.then(() => { longEnded = true })
  assert.ok(await until(undefined, 60, async () => relay.notes.some(n => n.method === 'notifications/progress' &&
    n.params.progressToken === 'slow2' && /running line 5: ML/.test(n.params.message)), 200),
    'the check gets under way, and says it runs line 5')
  const meanwhileAt = Date.now()
  const meanwhile = await relay.call('tools/call',
    { name: 'isabelle_state', arguments: { path: file, line: at('  done') } })
  const meanwhileSeconds = (Date.now() - meanwhileAt) / 1000
  assert.match(meanwhile.result.content[0].text, /done/)
  assert.ok(!longEnded, `answered while the check runs (${meanwhileSeconds.toFixed(1)} s)`)
  const slow2Doc = await vscode.workspace.openTextDocument(vscode.Uri.file(slow2))
  const shorten2 = new vscode.WorkspaceEdit()
  shorten2.replace(slow2Doc.uri, slow2Doc.lineAt(4).range, `ML \\<open>${SLEEP(1)}\\<close>`)
  assert.ok(await vscode.workspace.applyEdit(shorten2))
  await slow2Doc.save()
  const longDone = await longCheck
  assert.match(longDone.result.content[0].text, /Agent_Slow2\.thy: checked in/)
  /* What Claude Code shows with the running call: how far the check is, and what runs. */
  const reported = relay.notes.filter(n => n.method === 'notifications/progress' &&
    n.params.progressToken === 'slow2')
  console.log('--- progress:\n' + reported.map(n => `${n.params.progress}/${n.params.total}: ${n.params.message}`)
    .join('\n'))
  assert.ok(reported.length >= 2, 'the check reports as it goes')
  assert.ok(reported.every(n => /^checking Agent_Slow2\.thy/.test(n.params.message) && n.params.total === 100))
  assert.ok(reported.some(n => /running line 5: ML/.test(n.params.message)),
    'the command the prover runs is named')
  pass(`a check through the relay reports its progress as it goes (${reported.length} reports)`)
  relay.close()
  pass(`through the relay, a call is answered while a check runs (${meanwhileSeconds.toFixed(1)} s)`)
  fs.rmSync(mcpFile, { force: true })
  fs.rmSync(path.join(ws, '.github'), { recursive: true, force: true })

  await vscode.workspace.getConfiguration('isabelle').update('agents.enabled', undefined,
    vscode.ConfigurationTarget.Global)
  assert.ok(await until(undefined, 10, async () =>
    !(await vscode.commands.executeCommand('isabelle.agentEndpoint')).url, 500),
    'turning the setting off stops the endpoint')
  pass('the endpoint stops with the setting')

  await target_.reset(target)
  fs.rmSync(file, { force: true })
  fs.rmSync(draft, { force: true })
  fs.rmSync(slow, { force: true })
  fs.rmSync(slow2, { force: true })
  fs.rmSync(badName, { force: true })
  fs.rmSync(badImport, { force: true })
  fs.rmSync(stuckFile, { force: true })

  console.log(`\n${passed} checks passed`)
  console.log('SUITE64_OK')
}

module.exports = { run }
