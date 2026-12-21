import * as cp from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import * as vscode from 'vscode'
import { CloseAction, ErrorAction, ErrorHandler, LanguageClient, LanguageClientOptions,
  ServerOptions, State } from 'vscode-languageclient/node'
import { isRunning, killTree } from './process_tree'
import { buildServerOptions, checkWholeTheory, cygwinUninitialized, extendedServer, serverExitHint,
  initCygwin, IsabelleNotFound, resolveHome, serverArguments, stageExtendedJar } from './isabelle'
import { SessionSwitch } from './session_switch'
import { registerRootLens } from './root_lens'
import { homeChangeIsOwn, installationOf, selectInstallation, warnIgnoredEnv } from './installation_picker'
import { caretPerspective, checkingExtent } from './status_items'
import { SymbolTable } from './symbols'
import { SymbolRenderer } from './decorations'
import { AbbrevStore, dropDuplicateSymbols, registerAbbreviations } from './abbrev'
import { registerCommentClosing } from './comment_close'
import { registerCartoucheClosing } from './cartouche_close'
import { registerBlockClosing } from './block_close'
import { proofPairHighlights, registerProofPairs } from './proof_highlight'
import { registerWrap } from './wrap'
import { registerNormalizer } from './normalize'
import { registerAtomicMotion } from './atomic'
import { PideDecorations } from './pide_decorations'
import { Infoview } from './infoview'
import { SymbolsPanel } from './symbols_panel'
import { SledgehammerPanel } from './sledgehammer_panel'
import { SledgehammerJobs, supportsJobs } from './sledgehammer_jobs'
import { shareCommonData, supportsShareCommonData } from './memory'
import { registerSpellChecker } from './spell_checker'
import { DocumentationPanel } from './doc_panel'
import { PreviewPanels } from './preview_panel'
import { QueryPanel } from './query_panel'
import { registerCaretUpdates, isApplyingCaretUpdate } from './caret'
import { TheoriesPanel } from './theories_panel'
import { SimplifierTracePanel } from './simplifier_trace_panel'
import { GraphviewPanel } from './graphview_panel'
import { registerOutline } from './outline'
import { registerSkeletons, retitleSendbacks } from './skeleton_provider'
import { registerDocumentEdits } from './markup_action'
import { registerSemanticTokens } from './semantic_tokens'
import { SessionPicker } from './session_picker'
import { IsabelleStatus } from './status_bar'
import { HeapWatch } from './heap_watch'
import { stalenessWarning } from './sessions'
import { BuildProgress } from './build_progress'
import { registerTerminal } from './terminal'
import { closeVerdict } from './restart_policy'
import { refreshExtendedServer, registerWalkthrough, setHomeFound } from './walkthrough'
import { registerDependents } from './dependents'
import { Agents } from './agent/agents'

const buildProgress = new BuildProgress()

/**
 * A client that stopClient() can silence. Stopping one mid-start fails its `initialize`,
 * and the client reports that with a notification it forces past every option. The
 * lines still reach the output channel; only the pop-up about a stop we asked for goes.
 */
class IsabelleClient extends LanguageClient {
  quiet = false
  override error(message: string, data?: unknown, showNotification: boolean | 'force' = true): void {
    super.error(message, data, this.quiet ? false : showNotification)
  }
}

let client: IsabelleClient | undefined
/** Starts the server when the first theory opens, if activation found none. */
let startOnTheory: vscode.Disposable | undefined
let output: vscode.OutputChannel
let isabelleHome: string | undefined
let table: SymbolTable | undefined
let renderer: SymbolRenderer | undefined
let lastError: string | undefined
/** What the last server process's exit says about its cause, if anything (serverExitHint). */
let exitHint: string | undefined
/* Panels and PIDE decorations subscribe to a specific LanguageClient, so their
   registrations live and die with it rather than with the extension. */
let clientScope: vscode.Disposable[] = []
/* The server process, held here because the language client will not hand it back: with
   the function form of ServerOptions it never records the child at all, and even the
   Executable form only ever kills the process it spawned, which is the outer Cygwin bash
   rather than the JVM below it. See process_tree.ts. */
let serverProcess: cp.ChildProcess | undefined
let serverOwnsGroup = false
let pide: PideDecorations | undefined
let infoview: Infoview | undefined
let sledgehammer: SledgehammerPanel | undefined
let docPanel: DocumentationPanel | undefined
let previews: PreviewPanels | undefined
let queryPanel: QueryPanel | undefined
let theoriesPanel: TheoriesPanel | undefined
let simplifierTrace: SimplifierTracePanel | undefined
let graphview: GraphviewPanel | undefined
let sessionPicker: SessionPicker | undefined
let sessionSwitch: SessionSwitch | undefined
let status: IsabelleStatus | undefined
let heapWatch: HeapWatch | undefined
let extensionPath = ''
let globalStoragePath = ''
let extensionContext: vscode.ExtensionContext | undefined
let extendedJar: string | undefined
let runningJar: string | undefined
const abbrevs = new AbbrevStore()

export const ISABELLE_SELECTOR: vscode.DocumentSelector =
  [{ scheme: 'file', language: 'isabelle' }]

/** Output channels are not readable from tests, so mirror to stdout of the host process. */
function log(message: string): void {
  output.appendLine(message)
  console.log('[isabelle] ' + message)
}

/**
 * Find the distribution to run, as findIsabelleHome does, and also show it in the status
 * bar's tooltip and warn when $ISABELLE_HOME is set and yet not what runs. Throws
 * IsabelleNotFound as the lookup does.
 */
function lookUpHome(): string {
  let resolved
  try {
    resolved = resolveHome()
  } catch (err) {
    status?.setInstallation(undefined)
    throw err
  }
  status?.setInstallation(installationOf(resolved))
  if (extensionContext) void warnIgnoredEnv(extensionContext, resolved, log)
  return resolved.home
}

/**
 * PIDE only *processes* the part of a theory inside the caret perspective
 * (see the vscode_caret_perspective option, default 50 lines around the caret).
 * Without these notifications the server accepts didOpen and then reports nothing
 * at all, which looks exactly like a broken language server.
 */
function sendCaretUpdate(editor: vscode.TextEditor | undefined): void {
  if (!client || client.state !== State.Running) return
  // Do not echo a caret the server itself just asked us to move to.
  if (isApplyingCaretUpdate()) return
  if (!editor || editor.document.languageId !== 'isabelle') return
  const pos = editor.selection.active
  client.sendNotification('PIDE/caret_update', {
    uri: client.code2ProtocolConverter.asUri(editor.document.uri),
    line: pos.line,
    character: pos.character,
    focus: true,
  }).catch(err => output.appendLine(`caret_update failed: ${err}`))
}

/** Session named in settings, for the progress title. */
function logicLabel(): string {
  const cfg = vscode.workspace.getConfiguration('isabelle')
  const logic = cfg.get<string>('logic')?.trim() || 'HOL'
  return cfg.get<boolean>('logicRequirements') ? `${logic} (requirements)` : logic
}

/**
 * How long the prover gets to stop on its own before the tree is killed.
 *
 * The client's own default is 2s, which is short for a session that has to bring down a
 * Poly/ML process. Overrunning this is not a disaster -- an interactive session writes no
 * build results, so there is nothing half-written to lose -- but it is worth waiting for.
 */
const SHUTDOWN_TIMEOUT_MS = 5000

let cygwinSetup: Promise<void> | undefined

/**
 * On Windows, set up the distribution's bundled Cygwin if nothing has yet: the server and
 * the Isabelle terminal both run in it (see cygwinUninitialized). Once per distribution,
 * and shared by whoever asks while it runs.
 */
async function prepareCygwin(home: string): Promise<void> {
  if (!cygwinUninitialized(home)) return
  cygwinSetup ??= Promise.resolve(vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: 'Isabelle: setting up its Cygwin, once after installing...',
  }, () => initCygwin(home, path.join(globalStoragePath, 'cygwin-init'), log)))
    .finally(() => { cygwinSetup = undefined })
  await cygwinSetup
}

async function startClient(): Promise<void> {
  // Whatever started this, the start that was waiting for a theory is no longer needed.
  startOnTheory?.dispose()
  startOnTheory = undefined
  lastError = undefined
  // Re-resolve on every start rather than reusing the value cached at activation:
  // otherwise changing isabelle.home and restarting the server silently keeps using
  // the old distribution.
  const home = lookUpHome()
  if (home !== isabelleHome) {
    if (isabelleHome !== undefined) log(`Isabelle home changed to ${home}, reloading symbols`)
    isabelleHome = home
    table = SymbolTable.load(home)
  }
  const extended = extendedServer(home, extensionPath)
  extendedJar = extended.kind === 'on' ? extended.jar : undefined
  // The server runs a copy, so rebuilding or updating the jar cannot break it; see there.
  const stagedJar = extended.kind === 'on'
    ? stageExtendedJar(extended.jar, path.join(globalStoragePath, 'server'))
    : undefined
  runningJar = stagedJar
  if (stagedJar) log(`Extended server: ${extended.kind === 'on' ? extended.jar : ''}, running ${stagedJar}`)
  if (extended.kind === 'unavailable') {
    log(`Extended server unavailable: ${extended.reason}`)
    void vscode.window.showWarningMessage(
      `Isabelle: ${extended.reason} Starting the standard language server instead.`)
  }
  await prepareCygwin(home)
  const executable = buildServerOptions(home, process.platform, stagedJar)
  log(`Launching: ${executable.command} ${(executable.args ?? []).join(' ')}`)
  status?.setLaunchArgs(executable.args ?? [])

  /* Spawn the server ourselves rather than handing the client an Executable, for the one
     reason that we need its pid: the process to kill is a tree, and neither the client's
     `checkProcessDied` nor closing the pipe brings the prover down (process_tree.ts).
     Everything else the Executable form does -- pipe stdio, relay stderr to the output
     channel -- the client still does with a ChildProcess, minus the "server process
     exited" line, which is re-added below so a crash still says so. */
  serverOwnsGroup = executable.options?.detached === true
  const serverOptions: ServerOptions = async () => {
    /* The client restarts itself on CloseAction.Restart without going through
       stopClient(), so this is the only place that sees the previous server. Usually it
       is already dead -- its connection closing is what triggered the restart -- but a
       connection can also close over a live process, and nothing else would ever come
       back for that one. */
    const previous = serverProcess
    serverProcess = undefined
    if (previous?.pid !== undefined && isRunning(previous.pid)) {
      log(`previous server ${previous.pid} outlived its connection; killing its tree`)
      await killTree(previous.pid, { ownGroup: serverOwnsGroup, log })
    }
    const child = cp.spawn(executable.command, executable.args ?? [], executable.options)
    // A failed spawn reports asynchronously, so an unhandled 'error' would take the
    // extension host down with it; pid is the synchronous half of the same news.
    child.on('error', err => log(`server process error: ${err}`))
    if (child.pid === undefined) {
      throw new Error(`Launching the Isabelle server using ${executable.command} failed.`)
    }
    exitHint = undefined
    child.on('exit', (code, signal) => {
      if (code !== null) log(`Server process exited with code ${code}.`)
      if (signal !== null) log(`Server process exited with signal ${signal}.`)
      exitHint = serverExitHint(code)
      if (exitHint) log(exitHint)
    })
    serverProcess = child
    return child
  }

  /* Restart policy. Without an errorHandler the client uses its default, which gives up
     only when five closes land inside three minutes -- a window a ~20 minute heap build
     never fits into, so a server that cannot start is restarted forever, rebuilding each
     time. See restart_policy.ts; `everRunning` is what separates "this will fail again"
     from "the prover died and should come back". */
  let everRunning = false
  let closes = 0
  /* A restart can land while this start is still in `initialize` -- the walkthrough's
     session button opens the tutorial, which starts HOL, and then picks a session.
     stopClient() then kills this server under us, and everything that reports on it
     afterwards is about a server nobody wants any more: its close would blame the *new*
     settings for a build that never ran, and its start would carry on into a client that
     is gone. From the moment `client` is someone else, this one leaves quietly. */
  const label = logicLabel()
  const superseded = () => client !== c
  const errorHandler: ErrorHandler = {
    error: (_error, _message, count) => ({
      action: count !== undefined && count <= 3 ? ErrorAction.Continue : ErrorAction.Shutdown,
    }),
    closed: () => {
      if (superseded()) return { action: CloseAction.DoNotRestart, handled: true }
      const verdict = closeVerdict({ everRunning, restarts: closes, logic: label })
      closes += 1
      if (verdict.restart) return { action: CloseAction.Restart }
      // A known cause says more than the policy's guess (a session build, for a first start).
      const message = exitHint ?? verdict.message
      log(message)
      status?.setServer('failed', message)
      return { action: CloseAction.DoNotRestart, message }
    },
  }

  const clientOptions: LanguageClientOptions = {
    documentSelector: ISABELLE_SELECTOR as any,
    outputChannel: buildProgress.channel(output),
    errorHandler,
    /* What the client does without one, minus the pop-up for a start that was cancelled
       on purpose. Returning false stops the client, as the default does. */
    initializationFailedHandler: error => {
      const message = error instanceof Error ? error.message : String(error)
      log(`Server initialization failed${superseded() ? ' (superseded by a restart)' : ''}: ${message}`)
      if (!superseded()) void vscode.window.showErrorMessage(message)
      return false
    },
    /* The extended server sends a hover as HTML when asked to: a <pre> block like the plain
       text, with each name that has a definition linked to it. Only a server that reads
       htmlHovers sends any; the stock one ignores it and keeps to plain text. */
    initializationOptions: { htmlHovers: true },
    markdown: { supportHtml: true },
    middleware: {
      /* There is no API for "the user is holding Ctrl", but VS Code asks for a definition
         exactly when it is deciding whether to draw the Ctrl+hover link -- so this is
         where we learn that a glyph is being offered as clickable, and can underline it.
         The request is passed through untouched. */
      provideDefinition: async (document, position, token, next) => {
        const result = await next(document, position, token)
        // Only mark what is actually navigable: the editor draws its link the same way,
        // so underlining on the mere *request* would promise a jump that is not there.
        const found = Array.isArray(result) ? result.length > 0 : !!result
        renderer?.markLink(document, position, found)
        return result
      },
      provideCompletionItem: async (document, position, context, token, next) =>
        dropDuplicateSymbols(document, await next(document, position, context, token)),
      provideCodeActions: async (document, range, context, token, next) =>
        retitleSendbacks(await next(document, range, context, token)),
      /* The server highlights the occurrences of a name and answers `proof` and `qed` with an
         empty list, which VS Code takes as the answer; the pair is ours (src/proof_highlight.ts). */
      provideDocumentHighlights: (document, position, token, next) =>
        proofPairHighlights(document, position) ?? next(document, position, token),
    },
  }

  const c = new IsabelleClient('isabelle', 'Isabelle/PIDE', serverOptions, clientOptions)
  client = c
  /* Registered before start() so the client's own restarts (CloseAction.Restart) show
     too; those never pass through stopClient/startClient. A close that gives up has
     already said 'failed' in errorHandler.closed, and the Stopped after it must not
     overwrite that with a plain 'off'. */
  clientScope.push(c.onDidChangeState(e => {
    if (superseded()) return // the status bar belongs to the client that replaced this one
    // initializeResult is set before the client says Running, so a restart is covered too.
    status?.setCanFreeMemory(e.newState === State.Running && supportsShareCommonData(c))
    if (e.newState === State.Starting) {
      status?.setServer('starting')
      /* Every start, including the client's own restarts: each one runs the server's
         build check, so each is a fresh image to compare against. */
      const cfg = vscode.workspace.getConfiguration('isabelle')
      void heapWatch?.capture(cfg.get<string>('logic')?.trim() || 'HOL',
        cfg.get<boolean>('logicRequirements') === true)
    } else if (e.newState === State.Running) status?.setServer('running')
    else {
      status?.setProgress(undefined)
      heapWatch?.clear()
      if (status?.phase !== 'failed') status?.setServer('off')
    }
  }))
  status?.setServer('starting')
  /* The server builds its heap image inside `initialize`, so client.start() does not
     resolve until any build has finished -- which is why a first start with a missing
     image looks like a hang. Wrapping the start is therefore all it takes to cover the
     build, and buildProgress relays the server's own progress lines into the notification
     so it says which session and how far, not just "working". */
  try {
    await buildProgress.during(label, () => c.start())
  } catch (err) {
    if (superseded()) { log(`superseded start of ${label} ended`); return }
    lastError = err instanceof Error ? (err.stack ?? err.message) : String(err)
    log(`client.start() threw: ${lastError}`)
    throw err
  }
  /* A start can also *succeed* after stopClient() let go of it, the server having got
     through `initialize` before the kill arrived. stopClient() has already dealt with
     its process; wiring panels to it would only fail on the cleared `client`. */
  if (superseded()) { log(`superseded start of ${label} ended`); return }
  // Only now is a later close worth restarting: the server got past `initialize`, so its
  // heap image exists and coming back does not mean rebuilding it.
  everRunning = true
  status?.setServer('running')
  log('Language server started.')

  pide = new PideDecorations(log)
  pide.register(clientScope, client)
  registerSemanticTokens(clientScope, ISABELLE_SELECTOR, pide)
  infoview?.bind(client,
    vscode.workspace.getConfiguration('isabelle').get<boolean>('extendedServer', false), clientScope)
  const jobs = supportsJobs(client)
    ? new SledgehammerJobs(client, log, text => table?.encode(text) ?? text, sledgehammerCache)
    : undefined
  jobs?.register(clientScope, ISABELLE_SELECTOR)
  sledgehammer = new SledgehammerPanel(client, log, jobs)
  sledgehammer.register(clientScope)
  docPanel = new DocumentationPanel(client, log)
  docPanel.register(clientScope)
  previews = new PreviewPanels(client, log)
  previews.register(clientScope)
  // Off by default: the PIDE/query_* messages exist only on the vscode-query-panel
  // branch of mirror-isabelle, so a stock distribution would show a dead view.
  if (panelEnabled('queryPanel')) {
    queryPanel = new QueryPanel(client, log)
    queryPanel.register(clientScope)
  }
  // Same reasoning as the Query panel: the PIDE/theories_* messages exist only on the
  // vscode-theories-panel branch, so the views stay hidden against a stock distribution
  // rather than showing two permanently empty trees.
  // Views live at extension scope (registered in activate); only the subscription is
  // per-client, so a restart that fails leaves the view present rather than provider-less.
  theoriesPanel?.bind(client, clientScope)
  /* Same reasoning as the Query panel: PIDE/simplifier_trace_* exists only on the
     vscode-simplifier-trace branch, so the view stays hidden against a stock
     distribution rather than sitting there permanently empty. */
  if (panelEnabled('simplifierTrace')) {
    simplifierTrace = new SimplifierTracePanel(client, log)
    simplifierTrace.register(clientScope)
  }
  if (panelEnabled('graphview')) {
    graphview = new GraphviewPanel(client, log)
    graphview.register(clientScope)
  }
  registerSpellChecker(clientScope, client, log)
  registerCaretUpdates(clientScope, client, log)
  // Isabelle2026: the edit a clicked sendback makes (markup_action.ts).
  registerDocumentEdits(clientScope, client, log)

  // Session abbreviations complement the static ones in etc/symbols.
  clientScope.push(client.onNotification('PIDE/abbrevs_response',
    (p: { abbrevs: [string, string][] }) => {
      abbrevs.set(p.abbrevs)
      log(`session abbreviations: ${abbrevs.size}`)
    }))
  void client.sendNotification('PIDE/abbrevs_request', {})

  sendCaretUpdate(vscode.window.activeTextEditor)
}

/**
 * The panels marked experimental need messages only the extended server answers, so
 * turning that on shows them all; each keeps its own setting for a server patched by
 * other means.
 */
/**
 * Where Sledgehammer keeps the answers of the external provers (its cache_dir), so that a
 * goal hammered again is answered without running them; undefined when that is off.
 */
function sledgehammerCache(): string | undefined {
  if (!globalStoragePath ||
      !vscode.workspace.getConfiguration('isabelle.sledgehammer').get<boolean>('cache', true)) {
    return undefined
  }
  const dir = path.join(globalStoragePath, 'sledgehammer-cache')
  try { fs.mkdirSync(dir, { recursive: true }) } catch { return undefined }
  return dir
}

function panelEnabled(setting: string): boolean {
  const cfg = vscode.workspace.getConfiguration('isabelle')
  return cfg.get<boolean>(setting, false) || cfg.get<boolean>('extendedServer', false)
}

async function stopClient(): Promise<void> {
  for (const d of clientScope.splice(0)) {
    try { d.dispose() } catch { /* a provider may already be gone */ }
  }
  pide = undefined
  sledgehammer = undefined
  docPanel = undefined
  previews = undefined
  queryPanel = undefined
  simplifierTrace = undefined
  graphview = undefined
  status?.setProgress(undefined)
  status?.setCanFreeMemory(false)
  status?.setServer('off')
  heapWatch?.clear()
  const c = client
  client = undefined
  const proc = serverProcess
  serverProcess = undefined
  if (c) {
    c.quiet = true
    try { await c.stop(SHUTDOWN_TIMEOUT_MS) } catch (err) {
      output.appendLine(`stop failed: ${err}`)
    }
  }
  /* `shutdown` + `exit` is what *should* end the server, and when it does this finds
     nothing to do. When it does not -- a wedged prover, a shutdown that outran the
     timeout, a client that never got as far as a handshake -- the process is still there
     with the JVM below it, and killing the tree is the only thing that ends it. */
  if (proc?.pid !== undefined && isRunning(proc.pid)) {
    await killTree(proc.pid, { ownGroup: serverOwnsGroup, log })
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  output = vscode.window.createOutputChannel('Isabelle')
  context.subscriptions.push(output)
  extensionContext = context
  /* First, so that a missing Isabelle installation shows on it too. */
  status = new IsabelleStatus()
  context.subscriptions.push(status,
    vscode.commands.registerCommand('isabelle.showOutput', () => output.show(true)),
    /* First too: with no Isabelle found, choosing one is what the user needs. */
    vscode.commands.registerCommand('isabelle.selectInstallation', () => selectInstallation(isabelleHome)),
    // Test hook: what the status bar item currently says.
    vscode.commands.registerCommand('isabelle.statusBarState', () => status?.snapshot()))
  /* Build lines only mean a build while the server is still coming up; the same line
     shapes ("Session ...") can turn up in the log of a running server. */
  buildProgress.onMessage = message => {
    const phase = status?.phase
    if (phase === 'starting' || phase === 'building') status?.setServer('building', message)
  }
  extensionPath = context.extensionPath
  globalStoragePath = context.globalStorageUri.fsPath

  /* The server is chosen at launch and the Theories views are registered at activation,
     so a reload is the one step that applies this setting everywhere. */
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(async e => {
    if (!e.affectsConfiguration('isabelle.extendedServer')) return
    refreshExtendedServer()
    const choice = await vscode.window.showInformationMessage(
      'Reload the window to switch the Isabelle language server.', 'Reload Window')
    if (choice) await vscode.commands.executeCommand('workbench.action.reloadWindow')
  }))

  // Before the lookup below, so that a missing distribution is reported, not a missing command.
  registerTerminal(context, reportStartupFailure, prepareCygwin)
  registerWalkthrough(context, reportStartupFailure, () => retryLookup?.(false))
  registerDependents(context.subscriptions, () => client, log)
  /* Before the lookup below too: an agent asking while Isabelle is missing is told so. A
     tool may start the server, which otherwise waits for a theory to be opened. */
  new Agents(context, () => client, () => table, async () => {
    if (client || !isabelleHome) return
    if (vscode.workspace.getConfiguration('isabelle').get<boolean>('autoStart') === false) return
    await startClient()
  }, log).register()
  /* Before it too: VS Code restores the infoview's view and editor tab on a reload, and
     without a provider and serializer they stay blank or are dropped. Each server binds
     to it once it runs. */
  infoview = new Infoview(log)
  infoview.register(context.subscriptions)
  // The table as it is when output arrives: it is reloaded when isabelle.home changes.
  infoview.glyphs = symbol => table?.glyphOf(symbol)

  let home: string
  try {
    home = lookUpHome()
  } catch (err) {
    serverFailed(err)
    awaitInstallation(context)
    return
  }
  activateWithHome(context, home, false)
}

/** Set while activation waits for a distribution: try the lookup again. */
let retryLookup: ((start: boolean) => void) | undefined

/**
 * No distribution was found at activation, and everything past the lookup needs one. It
 * used to stop there for the life of the window, so the two fixes a user is pointed at
 * did nothing: setting isabelle.home was read by no one, and "Start / Restart Language
 * Server" -- the button on the error and the status bar's link -- said "command not
 * found", since it was registered past the lookup too. Only a reload recovered.
 *
 * Now each of them tries again: the setting, the command, and the walkthrough's "Check
 * Isabelle" (which may find one just installed). Once a lookup succeeds, activation
 * carries on as if it had found the distribution in the first place.
 */
function awaitInstallation(context: vscode.ExtensionContext): void {
  const waiting: vscode.Disposable[] = []
  retryLookup = start => {
    let home: string
    try {
      home = lookUpHome()
    } catch (err) {
      /* Asked for explicitly: say so. From the setting, which the Settings editor writes
         while the path is still being typed, the status bar is enough. */
      if (start) serverFailed(err)
      else status?.setServer('failed', err instanceof Error ? err.message : String(err))
      return
    }
    retryLookup = undefined
    for (const d of waiting) d.dispose()
    status?.setServer('off')
    activateWithHome(context, home, start)
  }
  waiting.push(
    vscode.commands.registerCommand('isabelle.restartServer', () => retryLookup?.(true)),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('isabelle.home')) retryLookup?.(false)
    }),
  )
  context.subscriptions.push(...waiting)
}

/**
 * Everything that needs a distribution. `start` starts the server at once, as the command
 * that found the distribution asked; otherwise it starts as at activation.
 */
function activateWithHome(context: vscode.ExtensionContext, home: string, start: boolean): void {
  isabelleHome = home
  log(`Isabelle home: ${home}`)
  setHomeFound(true)

  // Symbol rendering and input work without the language server, so set them up first.
  table = SymbolTable.load(home)
  log(`Loaded ${table.entries.length} symbols from etc/symbols ` +
      `(${table.entries.filter(e => e.glyph).length} with a codepoint, ` +
      `${table.entries.filter(e => e.isControl).length} control).`)

  renderer = new SymbolRenderer(table)
  renderer.register(context)
  registerAbbreviations(context, table, ISABELLE_SELECTOR, abbrevs,
    () => client?.state === State.Running, log)
  registerCommentClosing(context)
  registerCartoucheClosing(context, table)
  registerBlockClosing(context)
  registerWrap(context, ISABELLE_SELECTOR, table)
  registerNormalizer(context, table, log)
  registerAtomicMotion(context, table)
  new SymbolsPanel(table).register(context.subscriptions)
  // Outline, breadcrumbs and folding: plain LSP features the server does not provide.
  registerOutline(context, ISABELLE_SELECTOR)
  // The proof a qed closes, highlighted at the caret; the server knows only names.
  registerProofPairs(context, ISABELLE_SELECTOR)
  // Ghost text for proof outlines; asks the server only once it runs.
  registerSkeletons(context.subscriptions, ISABELLE_SELECTOR, () => client)

  /* The session image decides what is cached: imports already in the heap are never
     re-checked, everything else is elaborated from source on every start. The stock
     default is HOL, which caches nothing in a project workspace. */
  /* Same reasoning as the Query panel: the PIDE/theories_* messages exist only on the
     vscode-theories-panel branch, so the views stay hidden against a stock distribution
     rather than showing two permanently empty trees. */
  if (panelEnabled('theoriesPanel')) {
    theoriesPanel = new TheoriesPanel(log)
    theoriesPanel.registerViews(context.subscriptions)
    context.subscriptions.push(theoriesPanel.onDidChange(r => status?.setProgress(r)))
  }

  sessionPicker = new SessionPicker(msg => output.appendLine(msg))
  context.subscriptions.push(sessionPicker)
  /* With a server running, a new session's image is built beside it (session_switch.ts),
     so that work goes on with the old image until the new one can simply be loaded. */
  const switcher = new SessionSwitch(log)
  sessionSwitch = switcher
  context.subscriptions.push(switcher,
    switcher.onDidChange(next => status?.setNextImage(next)),
    vscode.commands.registerCommand('isabelle.cancelSessionSwitch', () => switcher.cancel()))
  sessionPicker.prebuild = async (image, label) => {
    if (!client || client.state !== State.Running || !isabelleHome) return 'go'
    const executable = buildServerOptions(isabelleHome, process.platform, runningJar, image)
    return await switcher.build(label, executable) === 'built' ? 'built' : 'stop'
  }
  registerRootLens(context.subscriptions, sessionPicker, switcher)
  heapWatch = new HeapWatch(() => sessionPicker?.scan() ?? [], log)
  heapWatch.register(context.subscriptions)
  context.subscriptions.push(heapWatch.onDidChange(files => status?.setStale(files)))

  context.subscriptions.push(
    vscode.commands.registerCommand('isabelle.restartServer', async () => {
      await stopClient()
      try { await startClient() } catch (err) { serverFailed(err) }
    }),
    vscode.commands.registerCommand('isabelle.toggleSymbolRendering', () => {
      const on = renderer?.toggle()
      void vscode.window.showInformationMessage(`Isabelle symbol rendering ${on ? 'on' : 'off'}.`)
    }),
    vscode.commands.registerCommand('isabelle.serverState', () => ({
      state: client ? State[client.state] : 'none',
      lastError,
      isabelleHome,
      extendedJar,
      runningJar,
      symbols: table?.entries.length ?? 0,
    })),
    // Test hook: what the renderer would decorate in the active editor right now.
    vscode.commands.registerCommand('isabelle.decorationRanges', () => {
      const editor = vscode.window.activeTextEditor
      if (!editor || !renderer) return undefined
      const r = renderer.computeRanges(editor)
      return {
        hidden: r.hidden.length,
        linked: r.linked.length,
        linkedGlyphs: r.linked.map(d => d.renderOptions?.before?.contentText).filter(Boolean),
        withGlyph: r.hidden.filter(d => !!d.renderOptions?.before?.contentText).length,
        sub: r.sub.length,
        sup: r.sup.length,
        bold: r.bold.length,
        glyphs: r.hidden.map(d => d.renderOptions?.before?.contentText).filter(Boolean).slice(0, 12),
        sent: renderer.sent,
        pending: renderer.pending,
      }
    }),
    // Test hooks for the PIDE panels.
    vscode.commands.registerCommand('isabelle.pideDecorationSummary', () => {
      const editor = vscode.window.activeTextEditor
      return editor && pide ? pide.summary(editor.document.uri) : undefined
    }),
    /* Test hook for the Ctrl+hover underline. The real trigger is the definition
       middleware, which needs a running server and a held modifier; this drives the same
       entry point directly so the decision can be asserted. */
    vscode.commands.registerCommand('isabelle.markLinkAt', (line: number, character: number) => {
      const editor = vscode.window.activeTextEditor
      if (!editor || !renderer) return false
      renderer.markLink(editor.document, new vscode.Position(line, character), true)
      return true
    }),
    vscode.commands.registerCommand('isabelle.jEditParityState', () => ({
      abbrevs: abbrevs.size,
      documentationEntries: docPanel?.entryCount ?? 0,
      previewColumns: previews?.openColumns ?? [],
      previewLabel: previews?.label ?? '',
      queryPanelEnabled: queryPanel !== undefined,
      querySupported: queryPanel?.serverSupported,
      theoriesSupported: theoriesPanel?.serverSupported ?? false,
      simplifierTraceSupported: simplifierTrace?.serverSupported ?? false,
      graphviewSupported: graphview?.serverSupported ?? false,
    })),
    vscode.commands.registerCommand('isabelle.selectSession', () => sessionPicker?.pick()),
    vscode.commands.registerCommand('isabelle.showStaleFiles', showStaleFiles),
    // Also what the status bar tooltip's "Free memory" link runs.
    vscode.commands.registerCommand('isabelle.shareCommonData', () => shareCommonData(client, log)),
    // Test hooks: the heap image's workspace files and which of them changed, and taking
    // the baseline a server start would take, without a prover.
    vscode.commands.registerCommand('isabelle.heapWatchState', () => ({
      watched: heapWatch?.watchedCount ?? 0,
      stale: heapWatch?.files ?? [],
      busy: heapWatch?.busy ?? 0,
    })),
    vscode.commands.registerCommand('isabelle.heapWatchCapture',
      (logic: string, requirements: boolean) => heapWatch?.capture(logic, requirements)),
    vscode.commands.registerCommand('isabelle.staleEditCheck', (file: string) => {
      const cfg = vscode.workspace.getConfiguration('isabelle')
      return stalenessWarning(sessionPicker?.scan() ?? [], file,
        cfg.get<string>('logic')?.trim() || 'HOL',
        cfg.get<boolean>('logicRequirements') === true)
    }),
    // Test hook: how often the workspace has been scanned for ROOT files.
    vscode.commands.registerCommand('isabelle.sessionScanCount', () => sessionPicker?.scans ?? 0),
    // Test hook: the picker's view of the workspace, without opening the quick pick.
    vscode.commands.registerCommand('isabelle.sessionState', () => {
      const sessions = sessionPicker?.scan() ?? []
      const cfg = vscode.workspace.getConfiguration('isabelle')
      return {
        sessions: sessions.map(s => s.name),
        logic: cfg.get<string>('logic'),
        requirements: cfg.get<boolean>('logicRequirements') === true,
      }
    }),
    vscode.commands.registerCommand('isabelle.toggleWholeTheoryChecking', toggleWholeTheory),
    // The old name, for keybindings made before the rename; no longer in the palette.
    vscode.commands.registerCommand('isabelle.toggleContinuousChecking', toggleWholeTheory),
    vscode.commands.registerCommand('isabelle.queryState', () => queryPanel && ({
      supported: queryPanel.serverSupported,
      output: queryPanel.lastOutput,
      status: queryPanel.lastStatus,
    })),
    vscode.commands.registerCommand('isabelle.sledgehammerState', () => sledgehammer && ({
      provers: sledgehammer.proverList,
      status: sledgehammer.lastStatus,
      output: sledgehammer.lastOutput,
      jobs: sledgehammer.jobs && [...sledgehammer.jobs.jobs.values()].map(j => ({ ...j })),
      updates: sledgehammer.jobs && [...sledgehammer.jobs.updates],
      options: sledgehammer.jobs?.options,
    })),
    // Test hooks: the panel's controls, and where the prover cache is.
    vscode.commands.registerCommand('isabelle.sledgehammerTestOptions', (options: object) => {
      if (sledgehammer?.jobs) sledgehammer.jobs.options = { ...sledgehammer.jobs.options, ...options }
    }),
    vscode.commands.registerCommand('isabelle.sledgehammerCacheDir', () => sledgehammerCache()),
    vscode.commands.registerCommand('isabelle.sledgehammerClearCache', async () => {
      const dir = path.join(globalStoragePath, 'sledgehammer-cache')
      await fs.promises.rm(dir, { recursive: true, force: true })
      void vscode.window.showInformationMessage('The Sledgehammer cache is empty.')
    }),
    /* Editing a theory that sits inside the heap image checks the file but changes
       nothing above it, and looks entirely normal while doing so. This is the only
       place that signal comes from. */
    vscode.workspace.onDidChangeTextDocument(e => {
      if (e.contentChanges.length === 0) return
      if (e.document.languageId !== 'isabelle' && !e.document.fileName.endsWith('.thy')) return
      void sessionPicker?.checkStaleEdit(e.document.fileName)
    }),
    vscode.window.onDidChangeTextEditorSelection(e => sendCaretUpdate(e.textEditor)),
    vscode.window.onDidChangeActiveTextEditor(editor => sendCaretUpdate(editor)),
    /* Each start looks the distribution up again, so a new isabelle.home takes effect on
       the next one; but a server already running keeps the old distribution, and nothing
       said so. Offered rather than done: a restart costs a heap load. */
    vscode.workspace.onDidChangeConfiguration(async e => {
      if (!e.affectsConfiguration('isabelle.home') || !client) return
      // The installation picker restarts the server itself.
      if (homeChangeIsOwn()) return
      const choice = await vscode.window.showInformationMessage(
        'Isabelle: Home changed. Restart the language server to use it?', 'Restart Server')
      if (choice) await vscode.commands.executeCommand('isabelle.restartServer')
    }),
  )
  status?.enableControls()

  if (start) {
    void startClient().catch(err => serverFailed(err))
    return
  }

  /* Starting the server loads a heap image, which is the slowest thing this extension
     does. Plenty of what it offers -- symbol rendering, input, the outline, folding,
     Ctrl+T -- is client-side and needs no prover at all, so this is worth being able to
     decline: on a machine without Isabelle, when opening a theory only to read it, or in
     tests that assert none of the prover-backed behaviour. */
  if (vscode.workspace.getConfiguration('isabelle').get<boolean>('autoStart') === false) {
    log('isabelle.autoStart is off; run "Isabelle: Start / Restart Language Server" to connect')
    return
  }

  /* Only once a theory is open, though. The walkthrough and the terminal profile activate
     the extension too, and a prover started for them would load its image before the
     walkthrough's third step turns on the extended server -- which then takes a reload
     anyway. Activation by a theory finds it open already. */
  const isTheory = (d: vscode.TextDocument) => d.languageId === 'isabelle'
  if (vscode.workspace.textDocuments.some(isTheory)) {
    // Keep activation, including the walkthrough, usable while the heap image loads.
    void startClient().catch(err => serverFailed(err))
  } else {
    log('no theory open; the server starts with the first one')
    startOnTheory = vscode.workspace.onDidOpenTextDocument(d => {
      if (isTheory(d)) void startClient().catch(err => serverFailed(err))
    })
    context.subscriptions.push(startOnTheory)
  }
}

async function toggleWholeTheory(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('isabelle')
  const on = !checkWholeTheory(cfg)
  /* Global by default: the option is a property of how you like to work. But a value
     already set for the workspace would shadow a global one and the toggle would do
     nothing, so write where the setting already lives. */
  const target = cfg.inspect<boolean>('checkWholeTheory')?.workspaceValue !== undefined
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global
  await cfg.update('checkWholeTheory', on, target)
  await vscode.commands.executeCommand('isabelle.restartServer')
  // From the arguments, which also see a vscode_caret_perspective set in serverOptions.
  void vscode.window.showInformationMessage(
    `Isabelle now checks ${checkingExtent(caretPerspective(serverArguments()))}; ` +
    'server restarted.')
}

/**
 * Open one changed heap file, or pick from all of them. The status bar tooltip links
 * here with the file as argument, which keeps its trusted-command list to our own.
 */
async function showStaleFiles(file?: string): Promise<void> {
  if (file !== undefined) {
    await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false })
    return
  }
  const files = heapWatch?.files ?? []
  if (files.length === 0) {
    void vscode.window.showInformationMessage(
      'No file built into the Isabelle heap image has changed since the server started.')
    return
  }
  const chosen = await vscode.window.showQuickPick(
    files.map(f => ({ label: f.label, description: f.change, file: f.file })),
    { title: 'Changed since the heap image was built', matchOnDescription: true })
  if (chosen) await vscode.window.showTextDocument(vscode.Uri.file(chosen.file), { preview: false })
}

/**
 * The server could not start. Separate from reportStartupFailure, which the terminal also
 * uses: a terminal that cannot find Isabelle says nothing about a server already running.
 */
function serverFailed(err: unknown): void {
  status?.setServer('failed', err instanceof Error ? err.message : String(err))
  heapWatch?.clear()
  reportStartupFailure(err)
}

function reportStartupFailure(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  log(`Startup failed: ${message}`)
  if (err instanceof IsabelleNotFound) {
    void vscode.window.showErrorMessage(message, 'Select Installation…', 'Setup Guide').then(choice => {
      if (choice === 'Select Installation…') {
        void vscode.commands.executeCommand('isabelle.selectInstallation')
      } else if (choice === 'Setup Guide') {
        void vscode.commands.executeCommand('isabelle.gettingStarted')
      }
    })
  } else {
    void vscode.window.showErrorMessage(`Isabelle language server failed to start: ${message}`)
  }
}

export async function deactivate(): Promise<void> {
  await stopClient()
}
