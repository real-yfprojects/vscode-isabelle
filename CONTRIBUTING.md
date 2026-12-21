# Contributing

You need Node.js, VS Code and an Isabelle2026 or Isabelle2025-2.

```sh
npm install
npm run build        # compiles the extension and brings the extended server's jar up to date
```

`npm run build` is `npm run compile` (or `watch`, for the extension alone) plus a check of
the jar: a second when the server's source hasn't changed since its last build, a few
minutes of Isabelle/Scala compile when it has. An installation of the extension that runs
from this folder, like a link in `~/.vscode/extensions`, picks up both: the extension on
**Developer: Reload Window**, the server on **Isabelle: Restart Server**.

## Trying your changes

Press **F5** in VS Code, or run `npm run dev`. Both compile the extension and open an
Extension Development Host on [test/workspace](test/workspace), using a separate profile
in `.dev-profile/`. Your normal VS Code settings and extensions are left alone. That
profile turns on the extended server and the experimental panels.

The launcher uses the Isabelle the extension would find (`ISABELLE_HOME`, or the newest one
in `~/Isabelle`), with the extended server for that release, `server/Isabelle2026.jar`
or `server/Isabelle2025-2.jar` (see
[Getting Started, step 2](README.md#2-turn-on-the-extended-server-optional-recommended)).
It rebuilds that jar first whenever the server's source has changed since the last build,
which takes a few minutes; otherwise it starts right away. The source is your checkout of
the server for that release, `../mirror-2026` or `../mirror-2025-2`, if you have one (or
wherever `ISABELLE_SERVER_SOURCE` points), else the commit in `server/<release>.ref`. To
use a hand-patched Isabelle instead, set `ISABELLE_PATCHED_HOME`.

## Tests

The tests drive a real VS Code, and most of them a real Isabelle too. They find Isabelle
the same way the extension does. VS Code is taken from its usual install location, or
downloaded into `.vscode-test/` if it isn't installed.

```sh
npm run test:unit                   # suites without a prover, fast
node test/runAll.js                 # the full regression set, 3 at a time
node test/runAll.js suite4 suite16  # only these
npm test -- suite6.js               # one suite, output straight to the terminal
```

Set `ISABELLE_TEST_JOBS` to change how many suites `runAll.js` runs at once. Each suite
starts its own VS Code and, usually, its own Isabelle, so more than 3 at a time tends to
cause timeouts.

The suites for the experimental panels (`suite15`, `17`, `30`, `33`, `36`), for the
infoview's pins (`suite45`), for indentation (`suite37`), for inner-syntax colours
(`suite39`), for find references (`suite51`, `suite52`), for checking while
Sledgehammer runs (`suite53`), for completion previews (`suite65`) and for freeing the
prover's memory (`suite82`) run against the extended server when its jar is built, and skip themselves otherwise. Setting
`ISABELLE_PATCHED_HOME` points them at a hand-patched Isabelle instead.

Some suites are not in the regression set:

| Suites | What they need |
|---|---|
| `suite24` | The extended server, plus a project with two sessions in `ISABELLE_TEST_PROJECT` |
| `suite3`, `7`, `10`, `11`, `13`, `20`, `22` | Nothing, but they only keep a window open for screenshots. They check nothing on their own. |
| `suite8` | A performance measurement, not a pass/fail test |

The Get Started walkthrough's images (`media/walkthrough/*.png`) show the tutorial theory
as the extension draws it. After changing how symbols or colours look, or
`media/walkthrough/Tutorial.thy`, run `node scripts/walkthrough-shots.js`. It drives VS Code
through Playwright and screenshots the editor's own page, never the screen, in a light and
a dark theme. `suite46` checks that the images and everything else the walkthrough refers
to exist.

CI ([.github/workflows](.github/workflows)) runs the unit suites, builds the extended
server for each supported release, then runs the regression set against each of those
releases with its jar on Linux, macOS and Windows, and builds the `.vsix` with the same
jars in it.

The tests and the launcher use the newest Isabelle in `~/Isabelle`. To test against the
other release, set `ISABELLE_HOME` to it.

The infoview formats Isabelle2026's output itself (`src/pretty.ts`, `src/pide_html.ts`).
`suite70` holds that against what Isabelle/Scala makes of the same output, recorded in
`test/fixtures/pide`; `scripts/gen-pide-fixtures.sh <ISABELLE_HOME>` records it again.
`suite71` clicks what the infoview shows: it answers a dialog and takes a `try0` proof,
on the stock server and then the extended one, through the message the page's click
handler posts (`isabelle.infoviewClickActive`). It skips on Isabelle2025-2, which has
no clickable output. `suite77` does the same for go to definition (`isabelle.infoviewClickDefinition`):
a name of the theory and a name of the library, which on Isabelle2025-2 only the extended
server links; `suite76` checks the page's Ctrl/Cmd handling without a prover.

## Changing the language server

The extended server is one branch of
[mirror-isabelle](https://github.com/real-yfprojects/mirror-isabelle) per supported
release: `vscode-2026`, the Isabelle2026 release plus our changes, and `vscode-2025-2` for
Isabelle2025-2. Work in a checkout of the branch beside this repository
(`git worktree add ../mirror-2026 vscode-2026` in your mirror-isabelle clone, likewise
`../mirror-2025-2`): the dev launcher then builds the jar from it, uncommitted changes
included. The tests use whatever jar is there, so after changing the server run
`npm run build` or the launcher once, or build by hand:

```sh
scripts/build-server-jar.sh ~/Isabelle/Isabelle2026 ../mirror-2026
```

To ship a change, commit and push it there, then put the new commit in
`server/Isabelle2026.ref` (or `server/Isabelle2025-2.ref`). CI builds the packaged jars from
those commits. A change meant for both releases goes onto both branches.

Two kinds of change can't ship this way, because the jar carries only compiled code: new
system options (read them with a fallback, as the completion options do) and new Scala
services. [docs/building.md](docs/building.md) has the details, and how the branch relates
to the ones proposed upstream.

## Packaging

```sh
npm run package      # writes vscode-isabelle.vsix
```

## The README's demo

`docs/demo.gif` is recorded by a script, so it can be redone after the extension changes:

```sh
node scripts/demo/record.js               # package, record, write docs/demo.gif
node scripts/demo/record.js --encode-only # re-encode the last take, e.g. with --gif-width
```

It packages the extension as a release would, installs it into a throwaway profile, and
types the storyboard in [scripts/demo/record.js](scripts/demo/record.js) into a copy of
`scripts/demo/Demo.thy`. It needs a stock Isabelle2026 or Isabelle2025-2
with its HOL image, and `ffmpeg` on the `PATH` (or in `$FFMPEG`). A separate VS Code window
opens for three to four minutes, most of it Sledgehammer, which the GIF shows as a
time-lapse with the real time on a clock. Frames come from that window's renderer, not the
screen, but keep your mouse and keyboard off it: a real pointer over it still opens hovers,
and the window comes to the front, so keys typed elsewhere can land in the take. When a
step does not appear in time the take stops, says which one, and saves the page as it was
then to `.demo-recording/failure.png`.

## Releasing

Versions are dates: `YYYY.M.N`, the year and month of the release and a counter that
starts at 0 each month (`2026.9.0`, `2026.9.1`, `2026.10.0`). From an up-to-date `main`
with nothing uncommitted:

```sh
npm run release -- --dry-run            # which version it would be
npm run release                         # commit "Release 2026.9.0", tag v2026.9.0
git push --atomic origin main v2026.9.0
```

Pushing the tag starts [release.yml](.github/workflows/release.yml). It runs all of CI on
the tagged commit, then publishes the `.vsix` that CI built to the Marketplace, to
[Open VSX](https://open-vsx.org/extension/yfprojects/vscode-isabelle) and to a GitHub
release. A release is never packaged on your machine, so it can't pick up a stale `out/`
or ship without the extended server's jar.

- Neither store needs a secret. `release.yml` is registered with each as a trusted
  publisher, [on the Marketplace](https://marketplace.visualstudio.com/manage) (publisher
  `yfprojects`, tab Trusted Publishing) and
  [on Open VSX](https://open-vsx.org/user-settings/trusted-publishers), and each upload
  trades the run's GitHub identity for a credential that lasts minutes. A registration
  names the repository and the file name `release.yml`, so renaming either means
  registering the new name (Open VSX can't edit a registration, only delete and recreate
  it). There is no fallback to a token: don't add a `VSCE_PAT` or `OVSX_PAT` secret, which
  would break the upload or take precedence over it.
- The two uploads and the GitHub release are jobs of their own, so one failing doesn't hold
  up the others, and both uploads skip a version the store already has: "Re-run failed
  jobs" after one of them went through is safe.
- `vsce` and `ovsx` for those jobs are pinned in `.github/publish-tools/`, with a lockfile
  of its own because they need Node 22 and the rest of the repository does not. `vsce` is
  there because `--oidc` exists from 4.x on, while the extension is packaged with the 3.x
  in `devDependencies`. To bump them, edit the versions there and run
  `npm install --package-lock-only --ignore-scripts` in that directory.

## Generated files

Two files are generated from an Isabelle distribution rather than written by hand. Rerun
the scripts when moving to a new Isabelle release:

- `syntaxes/isabelle-grammar.json` comes from Isabelle's keyword and symbol tables:
  `echo ':load scripts/gen_grammar.scala' | isabelle scala`, from the repository root.
  The outer half matches upstream's grammar. What it adds is inner syntax, so terms in
  `"…"` and `‹…›` are not one string. `suite38` checks the result.
- `src/colors.ts` comes from the colour palette of the official Isabelle/VSCode:
  `node scripts/gen_colors.js <isabelle-dir> src/colors.ts`

## Further reading

[docs/](docs/) has the notes on how things work and why:
[GAPS.md](docs/GAPS.md) compares the extension with the official Isabelle/VSCode and jEdit,
[building.md](docs/building.md) covers the extended server and its branches,
[sessions.md](docs/sessions.md) explains session images,
[panels.md](docs/panels.md) covers the panel design, and
[troubleshooting.md](docs/troubleshooting.md) lists behaviour that looks like a bug but isn't.
