/* Choosing a session image from its ROOT file: a CodeLens above each `session` entry and
 * a button in the editor title.
 *
 * The session picker lists sessions by name, which assumes one knows which name to look
 * for. A developer working on the distribution starts from the other end: they open
 * src/HOL/Analysis/ROOT -- often outside any workspace folder -- and want the image that
 * lets them edit those theories, which is the session's *requirements* (-R). So the
 * choice is offered where the session is defined, for any ROOT open in an editor; the
 * picker counts such loose ROOT files too (session_picker.ts).
 *
 * Both go through SessionPicker.apply, so they register the ROOT's directory, and with a
 * server running build the new image in the background first (session_switch.ts).
 */

import * as vscode from 'vscode'
import { SessionPicker } from './session_picker'
import type { SessionSwitch } from './session_switch'
import type { Session } from './sessions'

export const ROOT_SELECTOR: vscode.DocumentSelector = [{ language: 'isabelle-root' }]

function current(): { logic: string, requirements: boolean } {
  const cfg = vscode.workspace.getConfiguration('isabelle')
  return {
    logic: cfg.get<string>('logic')?.trim() || 'HOL',
    requirements: cfg.get<boolean>('logicRequirements') === true,
  }
}

const label = (name: string, requirements: boolean) =>
  `${name}${requirements ? ' (requirements)' : ''}`

/** The lenses above one session entry: what it would be, or what it is already. */
export function lensesFor(
  s: Pick<Session, 'name' | 'root'>, now: { logic: string, requirements: boolean },
  building: string | undefined,
): vscode.Command[] {
  const lens = (requirements: boolean, title: string, tooltip: string): vscode.Command => {
    if (building === label(s.name, requirements)) {
      return { title: `$(sync~spin) Building ${label(s.name, requirements)}…`,
        command: 'isabelle.cancelSessionSwitch', tooltip: 'Click to cancel the build' }
    }
    if (now.logic === s.name && now.requirements === requirements) {
      return { title: `$(check) ${title}: in use`, command: 'isabelle.selectSession',
        tooltip: 'This is the session image the server runs with. Click to change it.' }
    }
    return { title, command: 'isabelle.useSessionImage',
      arguments: [s.root, s.name, requirements], tooltip }
  }
  return [
    lens(true, `$(library) Edit ${s.name}: boot with its requirements`,
      `Start the server from an image of everything ${s.name} imports (-R ${s.name}), ` +
      `so that ${s.name}'s own theories are checked live and can be edited.`),
    lens(false, `Boot with ${s.name} itself`,
      `Start the server from ${s.name}'s own image (-l ${s.name}): its theories are ` +
      'loaded, not checked, which suits reading them or working on a session above it.'),
  ]
}

class RootLensProvider implements vscode.CodeLensProvider {
  readonly changed = new vscode.EventEmitter<void>()
  readonly onDidChangeCodeLenses = this.changed.event

  constructor(private readonly picker: SessionPicker, private readonly switcher: SessionSwitch) {}

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const now = current()
    const lenses: vscode.CodeLens[] = []
    for (const s of this.picker.sessionsIn(document.fileName)) {
      if (s.offset === undefined) continue
      const line = document.positionAt(s.offset).line
      const range = new vscode.Range(line, 0, line, 0)
      for (const command of lensesFor(s, now, this.switcher.building)) {
        lenses.push(new vscode.CodeLens(range, command))
      }
    }
    return lenses
  }
}

export function registerRootLens(
  subscriptions: vscode.Disposable[], picker: SessionPicker, switcher: SessionSwitch,
): void {
  const provider = new RootLensProvider(picker, switcher)
  const refresh = () => provider.changed.fire()
  subscriptions.push(
    provider.changed,
    vscode.languages.registerCodeLensProvider(ROOT_SELECTOR, provider),
    switcher.onDidChange(refresh),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('isabelle.logic') ||
          e.affectsConfiguration('isabelle.logicRequirements')) refresh()
    }),
    vscode.commands.registerCommand('isabelle.useSessionImage',
      async (root: string, name: string, requirements: boolean) => {
        // The picker reads the ROOT as the editor has it; make sure this one is counted.
        if (!picker.sessionsIn(root).some(s => s.name === name)) picker.scan()
        await picker.apply(name, requirements)
      }),
    vscode.commands.registerCommand('isabelle.useRootSession', async (uri?: vscode.Uri) => {
      const file = uri?.fsPath ?? vscode.window.activeTextEditor?.document.fileName
      if (!file) return
      const sessions = picker.sessionsIn(file)
      if (sessions.length === 0) {
        void vscode.window.showInformationMessage(`Isabelle: ${file} defines no session.`)
        return
      }
      let chosen: { name: string, requirements: boolean } | undefined
      if (sessions.length === 1) {
        chosen = { name: sessions[0].name, requirements: true }
      } else {
        const now = current()
        const row = await vscode.window.showQuickPick(sessions.map(s => ({
          label: s.name,
          description: s.parent !== undefined ? `extends ${s.parent}` : undefined,
          detail: now.logic === s.name && now.requirements ? 'in use' : undefined,
          name: s.name,
        })), {
          title: 'Isabelle: boot with the requirements of',
          placeHolder: 'Everything the session imports loads from an image; its own theories stay live',
        })
        chosen = row && { name: row.name, requirements: true }
      }
      if (chosen) await picker.apply(chosen.name, chosen.requirements)
    }),
  )
}
