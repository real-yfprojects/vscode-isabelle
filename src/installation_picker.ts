/* Choosing which Isabelle distribution runs, and saying when $ISABELLE_HOME is not it.
 *
 * isabelle.home always existed, but nothing pointed at it: a developer who exported
 * ISABELLE_HOME to a repository clone saw the release run anyway -- a setting made long
 * ago wins over the variable, silently -- and concluded the choice could not be made.
 * Hence a picker over every distribution the lookup can reach, a warning when the variable
 * is passed over, and the installation in the status bar's tooltip (status_items.ts).
 *
 * Registered first thing in activate(): with no Isabelle found, choosing one is exactly
 * what is needed, and nothing else is registered then.
 */

import * as vscode from 'vscode'
import { Candidate, distributionAt, distributionName, IgnoredEnv, listDistributions,
  Resolved, sameDirectory } from './discovery'
import { homeLookup } from './isabelle'
import type { Installation } from './status_items'

/** Set while this module writes isabelle.home, which then restarts the server itself. */
let writing = false

/**
 * Whether the isabelle.home change being delivered is this module's own write: the
 * listener that otherwise asks "restart to use it?" stays quiet, since choosing an
 * installation is already the answer. VS Code delivers the change event before the
 * update's promise settles, so the flag is up exactly while the event is handled.
 */
export function homeChangeIsOwn(): boolean { return writing }

/** What the status bar tooltip says about a resolved distribution. */
export function installationOf(resolved: Resolved): Installation {
  const { name, release } = distributionName(resolved.home)
  return { home: resolved.home, name, release, source: resolved.source, ignoredEnv: resolved.ignoredEnv }
}

/**
 * Write isabelle.home where it takes effect: the workspace when the workspace already
 * sets it (a user value would be overridden there), the user's settings otherwise, as
 * which Isabelle is installed is a property of the machine. `undefined` clears it at
 * every level, so that the lookup goes on to $ISABELLE_HOME and the scan.
 *
 * Returns whether the effective value changed.
 */
async function writeHome(value: string | undefined): Promise<boolean> {
  const cfg = () => vscode.workspace.getConfiguration('isabelle')
  const before = cfg().get<string>('home')?.trim() ?? ''
  const set = cfg().inspect<string>('home')
  writing = true
  try {
    if (value === undefined) {
      if (set?.workspaceValue !== undefined) {
        await cfg().update('home', undefined, vscode.ConfigurationTarget.Workspace)
      }
      if (set?.globalValue !== undefined) {
        await cfg().update('home', undefined, vscode.ConfigurationTarget.Global)
      }
    } else {
      const target = set?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global
      await cfg().update('home', value, target)
    }
  } finally {
    writing = false
  }
  return (cfg().get<string>('home')?.trim() ?? '') !== before
}

interface Row extends vscode.QuickPickItem {
  action: 'use' | 'browse' | 'auto'
  home?: string
}

function sourceText(c: Candidate): string {
  return c.sources.map(s =>
    'root' in s ? `found in ${s.root}` : s.kind === 'setting' ? 'isabelle.home' : '$ISABELLE_HOME')
    .join(' · ')
}

/**
 * The picker. `running` is the distribution the server was last started from, which is
 * marked; the server restarts on the new one at once, as choosing one is asking for it.
 */
export async function selectInstallation(running: string | undefined): Promise<void> {
  const lookup = homeLookup()
  const candidates = listDistributions(lookup)
  const rows: Row[] = candidates.map(c => {
    const { name, release } = distributionName(c.home)
    const current = running !== undefined && sameDirectory(running, c.home)
    return {
      action: 'use',
      home: c.home,
      label: `$(${current ? 'check' : release ? 'package' : 'git-branch'}) ${name}`,
      description: c.home,
      detail: (current ? 'In use · ' : '') + (release ? '' : 'development version · ') + sourceText(c),
    }
  })
  rows.push(
    { action: 'browse', label: '$(folder-opened) Browse…',
      detail: 'Another Isabelle folder, such as a repository clone' })
  if (lookup.configured?.trim()) {
    rows.push({ action: 'auto', label: '$(search) Find automatically',
      detail: 'Clear isabelle.home: use $ISABELLE_HOME if set, else the newest release in the usual places' })
  }

  const chosen = await vscode.window.showQuickPick(rows, {
    title: 'Isabelle installation',
    placeHolder: 'The Isabelle distribution the language server runs',
    matchOnDescription: true,
    matchOnDetail: true,
  })
  if (!chosen) return

  let value: string | undefined
  if (chosen.action === 'auto') {
    value = undefined
  } else if (chosen.action === 'use') {
    value = chosen.home
  } else {
    /* macOS shows an .app as a file, so files must be selectable for one to be; a picked
       bin/isabelle or bin folder is taken for the distribution it belongs to. */
    const picked = await vscode.window.showOpenDialog({
      title: 'Isabelle distribution (the folder containing bin/isabelle)',
      canSelectFolders: true,
      canSelectFiles: process.platform === 'darwin',
      canSelectMany: false,
      openLabel: 'Use this Isabelle',
    })
    if (!picked?.[0]) return
    value = distributionAt(picked[0].fsPath)
    if (value === undefined) {
      void vscode.window.showErrorMessage(
        `Isabelle: ${picked[0].fsPath} is not an Isabelle distribution ` +
        '(expected bin/isabelle and etc/symbols beneath it).')
      return
    }
  }

  const changed = await writeHome(value)
  if (!changed && running !== undefined && value !== undefined && sameDirectory(running, value)) {
    void vscode.window.showInformationMessage(`Isabelle: ${value} is already in use.`)
    return
  }
  await vscode.commands.executeCommand('isabelle.restartServer')
}

/** Warnings already shown in this window: each once, not on every restart. */
const warned = new Set<string>()
const DISMISSED = 'isabelle.ignoredEnvDismissed'

/**
 * Say so when $ISABELLE_HOME is set and yet another distribution runs (see IgnoredEnv in
 * discovery.ts). Once per window for each variable and distribution, and never again for
 * a pair the user dismissed.
 */
export async function warnIgnoredEnv(
  context: vscode.ExtensionContext, resolved: Resolved, log: (m: string) => void,
): Promise<void> {
  const ignored: IgnoredEnv | undefined = resolved.ignoredEnv
  if (!ignored) return
  const key = `${ignored.reason}\n${ignored.value}\n${resolved.home}`
  const dismissed = context.globalState.get<string[]>(DISMISSED) ?? []
  if (warned.has(key) || dismissed.includes(key)) return
  warned.add(key)

  const message = ignored.reason === 'overridden'
    ? `Isabelle: $ISABELLE_HOME is ${ignored.value}, but the isabelle.home setting takes ` +
      `precedence, so ${resolved.home} runs.`
    : `Isabelle: $ISABELLE_HOME is ${ignored.value}, which is not an Isabelle distribution ` +
      `(no bin/isabelle and etc/symbols), so ${resolved.home} runs instead.`
  log(message)
  const useEnv = 'Use $ISABELLE_HOME'
  const select = 'Select Installation…'
  const never = "Don't Show Again"
  const buttons = ignored.reason === 'overridden' ? [useEnv, select, never] : [select, never]
  const choice = await vscode.window.showWarningMessage(message, ...buttons)
  if (choice === useEnv) {
    // Clearing the setting rather than copying the path: the variable decides from now on.
    if (await writeHome(undefined)) await vscode.commands.executeCommand('isabelle.restartServer')
  } else if (choice === select) {
    await vscode.commands.executeCommand('isabelle.selectInstallation')
  } else if (choice === never) {
    await context.globalState.update(DISMISSED, [...dismissed, key])
  }
}
