# AI agents: Claude Code, GitHub Copilot and other MCP clients

The extension can give AI agents access to the prover of your VS Code window, as
[MCP](https://modelcontextprotocol.io) tools. An agent can then check a theory, read the
goals at a line, try proofs and run Sledgehammer, all without starting a prover of its
own.

This matters because of how agents check proofs otherwise. Without these tools they run
`isabelle build` or `isabelle process_theories`, and each such run starts a new prover and
loads the session image again. That takes a minute or more per check, and the `poly`
processes of an interrupted run keep using the CPU. The window's prover already has the
image loaded and checks only what changed, so the same check takes seconds.

## Setting it up

1. Turn on the extended server (**Isabelle: Extended Server** in the settings). The tools
   need it.
2. Open your project folder and run **Isabelle: Set Up AI Agents**. It turns on
   `isabelle.agents.enabled` and offers to write:
   - `.mcp.json`, with an `isabelle` server for **Claude Code**. That server is a small
     relay script that connects Claude Code, whether it runs in the VS Code panel or in a
     terminal, to the window that has the project open.
   - `.claude/skills/isabelle/SKILL.md`, a short guide for Claude: the ASCII notation of
     theory files, the order to use the tools in, and common pitfalls.
   - A section in `.github/copilot-instructions.md` with the same guide for **Copilot**.

   An existing `.mcp.json` keeps its other servers; files that exist are never
   overwritten without asking.
3. Start a new Claude Code session in the project folder. Claude Code asks once whether
   to use the servers of the project's `.mcp.json`; approve `isabelle`. `/mcp` then
   lists it as connected. In Copilot's agent mode, the tools appear in the tools picker under
   *Isabelle* without any file, as long as the setting is on (VS Code 1.101 or newer).

The window has to stay open: the tools use its prover. If the language server hasn't
started yet, because no theory is open, the first tool call starts it.

## The tools

All lines are 1-based, as in a file read. Goals and messages are in the ASCII notation of
theory files (`\<forall>`, `\<Longrightarrow>`), so an agent can copy them into a file
as they are. Goals and candidates that an agent passes with Unicode glyphs are converted
to that notation.

| Tool | What it does |
|---|---|
| `isabelle_check` | Checks a theory and returns its errors and warnings. Each error comes with the goal the failing command worked on. Also reports the counts of `sorry` and `oops`, and lines with literal Unicode. The theory doesn't have to be open in an editor. It waits for the prover; with `wait: false` it answers at once with how far the prover is ([long checks](#long-checks)). |
| `isabelle_state` | The goals at a line, the goals of the enclosing proof levels, and the messages there, as the infoview shows them. |
| `isabelle_try` | Tries up to 12 proof candidates at once on the goal at a line, or [from a handle](#going-on-from-a-state), without editing the file. Candidates can be `by ...`, `apply ...`, a `proof ... qed` block, [an outline with `sorry`](#outlines), or `thm`, `term`, `value`, `find_theorems`, `quickcheck` and `nitpick`. Each candidate reports `proved`, `proved_with_sorry`, `goals_left`, `no_subgoals`, `error`, `timeout` or `output`, with its time. A try that takes longer than `wait_s` (20 s) goes on as a [job](#long-calls). |
| `isabelle_sledgehammer` | Runs Sledgehammer and returns the proofs it found, after checking each one again. |
| `isabelle_context` | The definitions of the constants in a goal, each with the fact to unfold it by; the variables and facts of the proof; and the library facts Sledgehammer's relevance filter ranks highest for the goal. |
| `isabelle_profile` | The slowest lemmas of a theory, or its slowest commands. |
| `isabelle_find_theorems` | `find_theorems` in the context of a line. |
| `isabelle_job` | The answer of a call to one of the tools above that [went on in the background](#long-calls). |

`isabelle_check` also lists every `sorry` and `oops` with the goals it skips.

### Long checks

`isabelle_check` waits until the theory is checked, or until `timeout_s` passes (45 s by
default). It then answers, with the messages so far if the prover isn't done, and with where
the prover is:

```
Slow.thy: still being checked (14%) when the timeout passed in 45.1 s: 0 errors, 0 warnings, 0 sorry.
Messages so far are below; call isabelle_check again to wait longer.
Running now:
  line 57: by (simp add: loopy_def)
Waiting for the prover: 41 commands (not started, or their proofs still being checked), the first at line 70: lemma bar: ...
```

The same command on the next call means that it is slow or stuck, as a simplifier loop is.
Nothing interrupts it: the prover goes on until the command ends or the agent edits it,
which makes the prover drop that run. `isabelle_try` on its goal, with a timeout, shows
the rule cycle of a loop.

Isabelle gives a proof method no time limit, so a `metis`, `auto` or `smt` that doesn't end
runs for good, and the theory never gets past 99%. The check doesn't wait out its timeout
for that: once the same commands have run for 30 s and nothing else has moved, it answers
with `no progress`, names them, and says to edit them or put `sorry` there. A proof that is
only slow costs one more call. `isabelle_state` on such a line waits 10 s for the command,
then answers with what it has, marked `[running]`.

Some theories never finish in PIDE's sense, and the check doesn't wait for them:

- **A theory without an `end`** stays at 99%, because only an `end` consolidates a theory.
  That includes a draft, a theory whose `end` closes a `context` or `locale ... begin`
  instead, and one whose `end` sits inside an unclosed comment or text. The check calls it
  checked as soon as its commands are, and adds that the theory has no end.
- **A theory whose start fails**, with a theory name that isn't the file's or an import that
  can't be found, never runs the rest of the file and stays at a low percentage. The check
  answers `not checked`, says how many commands never started, and gives the error, as soon
  as it sees that no command runs and none will (about 6 s for an import).
- **Proofs, and diagnostic commands like `ML_val`, still running in the background** also
  show as 99%: the prover has gone past them, so no command is left waiting. The report
  then lists the running commands.

An agent that has other work doesn't have to wait. `wait: false` answers at once with the
percentage, the messages so far and the running commands, or with the result if the theory
is checked already, and the agent asks again later. The other tools work meanwhile, on the
commands that are checked. The relay that Claude Code starts passes calls on as they come,
so a call made during a check isn't held up behind it. Claude Code also moves a tool call
that has run for two minutes to a background task by itself and tells the agent when it
ends; `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` sets that time in milliseconds. That timer is
the client's, the same for every tool; the tools below hand over sooner on their own, as
[described next](#long-calls).

### Long calls

`isabelle_state`, `isabelle_try`, `isabelle_sledgehammer`, `isabelle_context`,
`isabelle_profile` and `isabelle_find_theorems` are over in a second or two when the prover
has the line. One that takes longer is waiting for the prover to reach its line, as after an
edit or behind a slow command (on a big theory, minutes), or runs a search or candidates with
long timeouts. The call waits `wait_s` seconds (20 by default); then the work goes on without
it, as a job, and the call answers with the job's id and where the prover is:

```
isabelle_try goes on in the background as job j3 (trying 12 candidates at line 57, 10 s each; 20 s so far).
Slow.thy is still being checked (14%); the call may be waiting for the prover to reach its line.
Running now:
  line 5: ML \<open>...\<close>
Waiting for the prover: 3 commands (not started, or their proofs still being checked), the first at line 7: lemma ...
Call isabelle_job with job: "j3" for its answer, waiting up to wait_s seconds (20 by default; 0 only looks), ...
```

The agent does other work, then calls `isabelle_job` with `job: "j3"`. That waits up to
`wait_s` for the answer and returns it as the original call would have, or says that the job
still runs. `wait_s: 0` starts a call as a job at once, and with `isabelle_job` only looks.

`isabelle_check` keeps its own way: it waits `timeout_s` and answers with how far the prover
is, or answers at once with `wait: false`, as [described above](#long-checks); the prover
keeps the state of a check, so asking again costs nothing.

The job is not tied to the call. A call cancelled before the hand-over cancels its work, as
before; after it, nothing does, and the work runs to its end or its deadline (four minutes
and more; Sledgehammer to its timeout). The handles of a try's candidates are made when it
ends, whether or not anyone waits. The extension keeps the newest 16 jobs, those that have
ended going first, until the window reloads; an ended job answers again as often as it is
asked.

### Goals of the agent's own

`isabelle_try` and `isabelle_sledgehammer` take an optional `goal`, so an agent can try out
a step before writing it into the file:

- **Inside a proof**, the goal is stated as `have <goal>`. It sees the proof's fixed
  variables, its assumptions and its named facts. Use it to test an intermediate step or
  a case split.
- **Outside a proof**, the goal is stated as `lemma <goal>`, in the locale or context at
  that line. Use it to try a helper lemma.

A plain proposition is quoted automatically. Structured statements such as
`"A x" if "B x" for x` or `fixes x assumes "..." shows "..."` are passed on as they are.

### Outlines

A candidate may leave steps out with `sorry`, to test the outline of a bigger proof
before its steps:

```
proof (induct xs)
  case Nil
  show ?case sorry
next
  case (Cons x xs)
  then show ?case sorry
qed
```

It comes back `proved_with_sorry`, with the goals each `sorry` skips: the holes to fill in
next. Each hole has a [handle](#going-on-from-a-state) of its own, the state at its
`sorry`: a proof tried `from` it is a proof in place of that `sorry`, with the facts the
outline has there, such as the induction hypothesis that `then` chains. Each hole is also
stated on its own, with those facts as premises, for Sledgehammer, and the `using ... by M`
that a proof found that way becomes in place of the `sorry`. The handle of the outline as a
whole is the theory after it, where there is no goal left. `oops` is refused, since it
gives up the proof.

Each candidate reports its time. A proof that takes a second or more is marked slow, a
candidate of several steps names its slowest steps, and of several proofs the fastest
is named, so that a slow proof is replaced before it goes into the file.

### Going on from a state

Each candidate that reaches a state comes back with a handle, like `h7`. Passed as `from`
instead of `path` and `line`, the next candidates run on that state: an agent can go
through an `apply` proof a step or two at a time, go back to an earlier handle and try
another way, or try several ways from one handle at once. The answer shows the steps from
the line the chain started at, ready to write into the file.

The prover keeps the 256 newest handles, until it restarts. If the theory changed above the
line a chain started at, a call with its handle says that its state is from before the edit.

Goals left in a handle's state also come back stated on their own, as a goal at the line
the chain started at: variables fixed since then are bound with `\<And>`, and facts added
since then (by `obtain`, `assume`, `case`, `have`) become premises. Each statement is
printed so that it reads back as the same goal. Sledgehammer does not take a handle; it
takes such a statement as its `goal`, and the proof it finds is then tried from the
handle, with a `using` for those facts that the answer suggests.

### Context

`isabelle_context` answers what an agent otherwise guesses at, for the goal at a line or
of a handle:

- **Definitions**: the constants in the goal that have a specification, the theory's own
  first, each with its rules and the fact to use: `foo_def` for a definition, `foo.simps`
  for a `fun` or `primrec`, `foo.intros` for an inductive predicate.
- **Facts of the proof**: the variables of the goal with their types, and the facts in
  scope: assumptions, `this`, named facts.
- **Relevant facts**: the facts that Sledgehammer's relevance filter (MePo) ranks highest
  for the first goal, with their statements (20 by default, `limit`; `relevant: false`
  leaves them out). This needs a logic with Sledgehammer, such as HOL.

### Profiling

`isabelle_profile` waits until a theory is checked, as `isabelle_check` does (`timeout_s`, 120 s
by default: it goes on as a [job](#long-calls) after 20 s, so the wait holds nobody up), and lists the
lemmas that took longest, each with its slowest command; `by: "command"` lists commands
instead. It counts the commands of proofs, which an agent can make faster; `kinds: "all"`
adds imports, definitions, packages and the like. Times are per command, so proofs that
run in parallel add up to more than the time the theory took.

`exclude` leaves out what an agent judged cannot be made faster, and `match` keeps only what
it names, to check a lemma again after a change. Both take lemma names, matched exactly,
or other text, matched in the first line of a command; never line numbers, which move
with every edit. What `exclude` and `kinds` leave out is summed up at the end.

### The simplifier

The full simplifier trace is far too long for an agent to read, so `isabelle_try` reports
a summary of it instead:

- **When a candidate times out**, it is traced again for up to 5 s. The result lists the
  rewrite rules applied most, and the cycle of rules that repeats at the end of the run.
  For a loop, that names the rule to remove with `simp del:`.
- **`simp_stats: true`** gives the same counts for a candidate that doesn't time out.
- **`watch_rules: ["foo"]`** and **`watch_patterns: ["f (Suc _)"]`** work like breakpoints,
  except that they record each matching step instead of stopping there. For each step
  they show:
  - the instance of the rule;
  - for a conditional rule, the premises as the simplifier tried them, and the rules it
    applied to them;
  - whether the condition was proved or failed.

  This answers "why didn't this rule fire". Interactive stepping isn't offered: each step
  would be a full turn of the agent, and the prover would wait for it the whole time.

### Where they run

The tools never edit the theory. Candidates run in threads of their own on the state of the
document, and their output goes to the agent, not to your infoview. Sledgehammer runs at a
lower priority than the checking of your edits, as with the Sledgehammer panel, and as a
job of its own: it goes on while you or the agent edit the theory, and calls on different
goals run side by side, sharing the panel's limit (`isabelle.sledgehammer.maxParallel`).
It stops at its first proof, and it also looks for a falsification, which tells the agent
that the goal is false as stated.

### While a tool runs

The tools report what they're doing as MCP progress notifications. Clients that show
them display a line with the running call:

- `isabelle_check`: the percentage and the command the prover runs, for example
  `checking Foo.thy, running line 57: by (simp add: loopy_def) (42%)`.
- `isabelle_state`: whether the prover has reached the line yet.
- `isabelle_try`, `isabelle_sledgehammer`, `isabelle_context` and `isabelle_find_theorems`:
  what they try or search, at which line or from which handle, and the seconds taken so far.
- `isabelle_profile`: how far the check is, as `isabelle_check` reports it.

Claude Code in a terminal shows this line under the running call. The Claude Code panel
in VS Code shows no progress for any tool, but labels a running call with its `path`
argument, so agents are asked to pass the theory's path relative to the workspace. The
panel shortens the label to 40 characters.

## Security

The endpoint listens on `127.0.0.1` only, and every request has to carry the window's
random token. Requests from web pages are refused. The token is in
`~/.isabelle-vscode/agents/<pid>.json`, which only your user can read, and the file is
removed when the window closes. Turning `isabelle.agents.enabled` off stops the endpoint.

The tools give an agent the prover of your window. Isabelle theories can run ML code, so
only connect agents you would also let run commands in your project.

## Without the setup command

A `.mcp.json` entry for Claude Code looks like this, with the path that **Set Up AI
Agents** puts there:

```json
{
  "mcpServers": {
    "isabelle": {
      "type": "stdio",
      "command": "node",
      "args": ["<VS Code global storage>/yfprojects.vscode-isabelle/agent/mcp_stdio.js"]
    }
  }
}
```

The relay finds the window whose workspace contains the directory Claude Code runs in. Set
`ISABELLE_VSCODE_WORKSPACE` in its `env` to use the window of another folder. Any MCP
client that can start a stdio server can use the same entry.
