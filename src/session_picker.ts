/* Choosing the session the language server boots with.
 *
 * The server's heap image is fixed for the life of the process: session_name and
 * session_requirements are constructor fields of Language_Server, read once in init(),
 * LSP `initialize` happens once per process, and shutdown() clears the session with no
 * path back. So changing session means restarting the server, which is what this does.
 *
 * Why it matters: an import already in the heap resolves to a nodeless name
 * (Resources.import_name) and is never re-checked; anything else becomes a live node and
 * is elaborated from source on every start. That is the whole of Isabelle's "caching" --
 * there is no on-disk cache of checked theories, here or in jEdit. Booting with the stock
 * default `-l HOL` therefore re-checks every theory in a project workspace, every start.
 *
 * Which session to pick is *not* "the one owning the file you have open". `-R S` bakes
 * S's whole import closure into an immutable heap, so if you later edit something down
 * there, your edit is checked in isolation while everything above keeps the stale copy.
 * The frontier has to sit below everything you intend to edit -- hence the recommendation
 * is the lowest session currently open, not the focused one. See sessions.ts.
 */

import * as path from 'path'
import * as vscode from 'vscode'
import type { ImageOverride } from './isabelle'
import { Session, isUnder, readSessions, sessionDirsFor, stalenessWarning } from './sessions'
import { IconKind, PickItem, pickItems, openSessions } from './session_items'

export { PickItem, IconKind, pickItems, openSessions, statusText, statusTooltip }
  from './session_items'

/**
 * Icon for a row.
 *
 * A gold star marks the recommended session, the pattern VS Code itself uses for a
 * preferred entry in a quick pick. The colour is `extensionIcon.starForeground`, the
 * theme colour defined for exactly this star, so it tracks the theme rather than being a
 * hardcoded yellow.
 *
 * Caveat worth knowing: the API documents ThemeIcon.color as "currently only used in
 * TreeItem" (vscode.d.ts), so a build that honours it only there will draw the star in
 * the default foreground. The star itself still renders, so the marker survives either
 * way -- only its colour is at the editor's discretion.
 */
export function icon(kind: IconKind): vscode.ThemeIcon {
  switch (kind) {
    case 'recommended':
      return new vscode.ThemeIcon(
        'star-full', new vscode.ThemeColor('extensionIcon.starForeground'))
    case 'current': return new vscode.ThemeIcon('check')
    case 'uncached': return new vscode.ThemeIcon('circle-slash')
    default: return new vscode.ThemeIcon('library')
  }
}

/** Attach real icons to the pure rows. */
export function withIcons(items: PickItem[]): PickItem[] {
  return items.map(i => ({ ...i, iconPath: icon(i.icon) }))
}

const additionalRoots = new Set<string>()

/** Include generated project folders such as the tutorial alongside workspace roots. */
export function registerSessionRoot(root: string): void {
  additionalRoots.add(root)
}

export function workspaceRoots(): string[] {
  return [
    ...(vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath),
    ...additionalRoots,
  ]
}

/** A ROOT file, by name: Isabelle accepts no other spelling. */
export function isRootFile(file: string): boolean {
  return path.basename(file) === 'ROOT'
}

/** ROOT files open in an editor, with their text as edited. */
export function openRootDocuments(): Array<{ file: string, text: string }> {
  return vscode.workspace.textDocuments
    .filter(d => d.uri.scheme === 'file' && isRootFile(d.fileName))
    .map(d => ({ file: d.fileName, text: d.getText() }))
}

/**
 * What happens before a new image is put in the settings: 'go' to write them and
 * restart, 'built' when its image was built in the background first (session_switch.ts),
 * 'stop' when that build failed or was cancelled and nothing is to change.
 */
export type Prebuild = (image: ImageOverride, label: string) => Promise<'go' | 'built' | 'stop'>

/* The status bar item that shows the session lives in status_bar.ts, which follows the
   settings this writes. */
export class SessionPicker implements vscode.Disposable {
  /* The last scan, and the folders it covered; undefined once a ROOT file changed. */
  private sessions: Session[] | undefined
  private scannedRoots = ''
  /** How many scans so far, for a test. */
  scans = 0
  /* Files already warned about, so the prompt appears once per server run. */
  private warned = new Set<string>()
  private readonly watcher = vscode.workspace.createFileSystemWatcher('**/ROOT')
  private readonly subscriptions: vscode.Disposable[] = []
  /** Set by extension.ts: builds the next image while the running server keeps working. */
  prebuild: Prebuild | undefined

  constructor(private readonly log: (msg: string) => void) {
    const forget = () => { this.sessions = undefined }
    this.watcher.onDidCreate(forget)
    this.watcher.onDidChange(forget)
    this.watcher.onDidDelete(forget)
    /* A ROOT open in an editor counts wherever it is, with its unsaved text, so opening,
       closing and editing one changes the sessions on offer too. */
    const forgetRoot = (d: vscode.TextDocument) => { if (isRootFile(d.fileName)) forget() }
    this.subscriptions.push(
      vscode.workspace.onDidOpenTextDocument(forgetRoot),
      vscode.workspace.onDidCloseTextDocument(forgetRoot),
      vscode.workspace.onDidChangeTextDocument(e => forgetRoot(e.document)))
  }

  dispose(): void {
    this.watcher.dispose()
    for (const d of this.subscriptions) d.dispose()
  }

  /** What a scan covers: the workspace folders, and the ROOT files open in editors. */
  private scanKey(roots: string[]): string {
    return [...roots, '', ...openRootDocuments().map(d => d.file)].join('\n')
  }

  /** Re-scan ROOT files, for when it is asked for. */
  scan(): Session[] {
    const roots = workspaceRoots()
    const open = openRootDocuments()
    this.scans++
    this.sessions = readSessions(roots, 4, open)
    this.scannedRoots = this.scanKey(roots)
    this.log(`session scan: ${this.sessions.length} session(s) in ${roots.length} folder(s)` +
      ` and ${open.length} open ROOT file(s)`)
    return this.sessions
  }

  /** The sessions a ROOT file defines, as the last scan read them. */
  sessionsIn(file: string): Session[] {
    const key = path.resolve(file).toLowerCase()
    return this.cachedSessions().filter(s => path.resolve(s.root).toLowerCase() === key)
  }

  /**
   * The sessions of the last scan, while no ROOT file and no folder has changed. Checked
   * on every edit, so it must not walk the workspace each time -- which it did whenever
   * that found no session at all, an empty list having looked like no scan yet.
   */
  private cachedSessions(): Session[] {
    if (this.sessions === undefined || this.scannedRoots !== this.scanKey(workspaceRoots())) {
      return this.scan()
    }
    return this.sessions
  }

  /**
   * Warn when an edit lands on a theory that is inside the current heap image.
   *
   * Fired on the first edit rather than on open: reading a heap theory is a normal thing
   * to do and warning about it would be noise. Editing one is the case with no other
   * signal -- the file checks as usual and only the results above it go stale.
   *
   * Once per file per server run. The condition cannot change without a restart, so
   * repeating it would be nagging about something the user has already answered.
   */
  async checkStaleEdit(file: string): Promise<void> {
    if (this.warned.has(file.toLowerCase())) return
    const cfg = vscode.workspace.getConfiguration('isabelle')
    const logic = cfg.get<string>('logic')?.trim() || 'HOL'
    const requirements = cfg.get<boolean>('logicRequirements') === true

    const stale = stalenessWarning(
      this.cachedSessions(),
      file, logic, requirements, this.editingSessions())
    if (stale === undefined) return

    this.warned.add(file.toLowerCase())
    this.log(`stale edit: ${file} is in session ${stale.session}, inside image ${logic}`)
    const switchTo = `Switch to ${stale.suggested}`
    const answer = await vscode.window.showWarningMessage(
      stale.message, switchTo, 'Keep ' + logic)
    if (answer === switchTo) await this.apply(stale.suggested, true)
  }

  private editingSessions(): string[] {
    const files = vscode.workspace.textDocuments
      .filter(d => d.languageId === 'isabelle' || d.fileName.endsWith('.thy'))
      .map(d => d.fileName)
    return openSessions(this.cachedSessions(), files)
  }

  async pick(): Promise<void> {
    const sessions = this.scan()
    if (sessions.length === 0) {
      void vscode.window.showInformationMessage(
        'No Isabelle ROOT files found in this workspace or open in an editor, so there are ' +
        'no project sessions to choose from. The server keeps using the configured logic image.')
      return
    }

    const cfg = vscode.workspace.getConfiguration('isabelle')
    const current = cfg.get<string>('logic')?.trim() || 'HOL'
    const chosen = await vscode.window.showQuickPick(
      withIcons(pickItems(sessions, this.editingSessions(), current,
        openRootDocuments().map(d => d.file).filter(f => !isUnder(f, workspaceRoots())))),
      {
        title: 'Isabelle session image',
        placeHolder: 'Imports of the chosen session load from a heap instead of being re-checked',
        matchOnDescription: true,
        matchOnDetail: true,
      })
    if (chosen?.session === undefined) return

    await this.apply(chosen.session, chosen.requirements)
  }

  async apply(logic: string, requirements: boolean): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('isabelle')
    /* Workspace rather than Global: which session to boot is a property of the project in
       front of you, unlike checkWholeTheory which is a property of how you work. A window
       without a folder has no workspace settings, and writing them fails -- the
       walkthrough's tutorial is such a window, its theory living in global storage -- so
       there the choice goes where VS Code's own Settings editor puts it: the user's. */
    const global = vscode.workspace.workspaceFolders === undefined
    const target = global ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace
    /* A ROOT in the workspace is not automatically visible to Isabelle -- it must be a
       registered component, listed in a ROOTS catalogue, or passed with -d. Register the
       chosen session's own directory so every session the picker offers actually starts. */
    const existing = cfg.get<string[]>('sessionDirs') ?? []
    const dirs = sessionDirsFor(this.cachedSessions(), logic, existing)
    /* With a server running, build the new image beside it first, so that the restart
       below only loads it; the settings change only once it is there. */
    const label = `${logic}${requirements ? ' (requirements)' : ''}`
    const prebuilt = this.prebuild
      ? await this.prebuild({ logic, requirements, sessionDirs: dirs }, label)
      : 'go'
    if (prebuilt === 'stop') return
    if (dirs.length !== existing.length) {
      await cfg.update('sessionDirs', dirs, target)
    }
    await cfg.update('logic', logic, target)
    await cfg.update('logicRequirements', requirements, target)
    // A new frontier makes every previous verdict obsolete, so ask again where it applies.
    this.warned.clear()
    await vscode.commands.executeCommand('isabelle.restartServer')
    /* Deliberately not predicting whether a heap build follows. `-R S` needs the image
       Sessions.background computes, a synthetic S_requirements(PARENT) whenever S imports
       beyond its parent, and nothing short of loading the whole session structure says
       whether that heap exists -- measured at ~20s per Isabelle invocation, which a
       picker cannot spend. The server reports its own build via build_started, which is
       the honest source. */
    const saved = global ? ', saved in your user settings since no folder is open' : ''
    void vscode.window.showInformationMessage(prebuilt === 'built'
      ? `Isabelle session: ${logic}${saved}. Its image is built; the server restarts on it.`
      : `Isabelle session: ${logic}${saved}. ` +
        'Restarting the server; if its heap image is missing it will be built first, ' +
        'which can take a while.')
  }
}
