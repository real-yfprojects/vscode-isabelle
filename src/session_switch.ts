/* Switching session image without stopping work: build the next image in the background.
 *
 * The server's image is fixed for the life of the process (session_picker.ts), so a new
 * session means a new server, and a new server whose image is missing builds it first --
 * for a large session, many minutes in which nothing at all can be checked. Yet the
 * server that is running is perfectly usable meanwhile. So the build is split off: a
 * second vscode_server with the next image's arguments, driven just far enough to build.
 *
 * Why a second vscode_server rather than `isabelle build`: under -R the image is not a
 * session of any ROOT but a synthetic "NAME_requirements(ANCESTOR)" that only
 * Sessions.background constructs, which `isabelle build` never does. The server builds
 * exactly that, inside its LSP `initialize` (Language_Server.init calls build_session
 * before replying, then boots the prover on the new heap). So `initialize` answered
 * means the heap is there; the process is then killed, and the real restart finds the
 * image up to date and only loads it.
 *
 * The settings are written only once the build succeeded: until then the running server
 * is still what they describe, and a failed or cancelled build leaves everything as it
 * was.
 */

import * as cp from 'child_process'
import * as vscode from 'vscode'
import { createMessageConnection, Executable, StreamMessageReader,
  StreamMessageWriter } from 'vscode-languageclient/node'
import { buildLine } from './build_progress'
import { killTree } from './process_tree'

export type BuildOutcome = 'built' | 'failed' | 'cancelled'

/** One background build: the process and how to stop it. */
interface Running {
  label: string
  cancel: () => void
}

export class SessionSwitch implements vscode.Disposable {
  private running: Running | undefined
  private readonly changed = new vscode.EventEmitter<string | undefined>()
  /** The image being built, for the status bar and the ROOT CodeLens; undefined when idle. */
  readonly onDidChange = this.changed.event

  constructor(private readonly log: (m: string) => void) {}

  get building(): string | undefined { return this.running?.label }

  /** Stop the build under way, if any; its caller is told 'cancelled'. */
  cancel(): void { this.running?.cancel() }

  /**
   * Build the image `executable` starts with, under a progress notification that can be
   * cancelled. A build already under way is cancelled first: the newer choice wins.
   */
  async build(label: string, executable: Executable): Promise<BuildOutcome> {
    this.cancel()
    return vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `Isabelle: building ${label} in the background (keep working meanwhile)`,
      cancellable: true,
    }, (progress, token) => this.run(label, executable, progress, token))
  }

  private async run(
    label: string, executable: Executable,
    progress: vscode.Progress<{ message?: string }>, token: vscode.CancellationToken,
  ): Promise<BuildOutcome> {
    progress.report({ message: 'checking whether the image is up to date' })
    this.log(`background build of ${label}: ${executable.command} ${(executable.args ?? []).join(' ')}`)
    const child = cp.spawn(executable.command, executable.args ?? [], executable.options)
    child.on('error', err => this.log(`background build: process error: ${err}`))
    const ownGroup = executable.options?.detached === true
    let ended = false
    const kill = async () => {
      if (child.pid !== undefined && !ended) await killTree(child.pid, { ownGroup, log: this.log })
    }
    child.on('exit', () => { ended = true })
    child.stderr?.on('data', (d: Buffer) => this.log(`[build ${label}] ${d.toString().trimEnd()}`))

    const connection = createMessageConnection(
      new StreamMessageReader(child.stdout!), new StreamMessageWriter(child.stdin!))
    /* The build reports through window/logMessage (build_progress.ts), as it does for
       the real server; anything the server asks of a client gets an empty answer. */
    connection.onNotification((method: string, params: unknown) => {
      if (method !== 'window/logMessage' && method !== 'window/showMessage') return
      const text = String((params as { message?: unknown })?.message ?? '')
      this.log(`[build ${label}] ${text}`)
      const line = buildLine(text)
      if (line !== undefined) progress.report({ message: line })
    })
    connection.onRequest(() => null)
    connection.listen()

    let mine: Running | undefined
    const done = new Promise<BuildOutcome>(resolve => {
      let settled = false
      const finish = (outcome: BuildOutcome, failure?: string) => {
        if (settled) return
        settled = true
        if (failure !== undefined) {
          this.log(`background build of ${label} failed: ${failure}`)
          void vscode.window.showErrorMessage(
            `Isabelle: building ${label} failed, so the session stays as it is. ${failure}`,
            'Show Output').then(c => {
            if (c) void vscode.commands.executeCommand('isabelle.showOutput')
          })
        }
        resolve(outcome)
      }
      mine = { label, cancel: () => finish('cancelled') }
      this.running = mine
      token.onCancellationRequested(() => finish('cancelled'))
      child.on('exit', code => finish('failed', `The build process exited with code ${code}.`))
      connection.sendRequest('initialize', {
        processId: process.pid,
        rootUri: null,
        capabilities: {},
        initializationOptions: { htmlHovers: true },
      }).then(
        () => finish('built'),
        err => finish('failed', err instanceof Error ? err.message : String(err)))
    })
    this.changed.fire(label)

    try {
      const outcome = await done
      this.log(`background build of ${label}: ${outcome}`)
      return outcome
    } finally {
      if (this.running === mine) this.running = undefined
      connection.dispose()
      await kill()
      this.changed.fire(this.running?.label)
    }
  }

  dispose(): void {
    this.cancel()
    this.changed.dispose()
  }
}
