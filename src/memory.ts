/* Freeing the prover's memory: asking Poly/ML to share the data its heap holds twice.
 *
 * A long session leaves the heap full of equal values that were built separately -- the
 * same term or type read from two theories, a theorem derived twice. `ML_Heap.share_common_data`
 * merges them into one copy, which is what a session build does before it saves its image,
 * and what Isabelle/jEdit's Monitor offers as its "Sharing" button.
 *
 * The prover runs the call, so the client only has to ask: the extended server forwards
 * PIDE/ml_share_common_data as that protocol command. It sends nothing back, so nobody can
 * say when it is done, only that it was asked; Poly/ML stops the other threads while it
 * works, and on a big heap that is a pause of seconds.
 */

import * as vscode from 'vscode'
import { LanguageClient, State } from 'vscode-languageclient/node'

export const SHARE_COMMON_DATA = 'PIDE/ml_share_common_data'

/** How long the status bar says that the prover was asked. */
const SAID_FOR_MS = 8000

/** Whether the running server knows PIDE/ml_share_common_data. A stock one only logs it. */
export function supportsShareCommonData(client: LanguageClient | undefined): boolean {
  const experimental = client?.initializeResult?.capabilities.experimental as
    { isabelleShareCommonData?: number } | undefined
  return !!client && client.state === State.Running && !!experimental?.isabelleShareCommonData
}

/**
 * The command `isabelle.shareCommonData`. Says why when it cannot, since a palette entry or
 * a link that does nothing looks broken. Returns whether the prover was asked.
 */
export async function shareCommonData(
  client: LanguageClient | undefined, log: (message: string) => void,
): Promise<boolean> {
  if (!client || client.state !== State.Running) {
    void vscode.window.showWarningMessage(
      'Isabelle: the language server is not running, so there is no prover memory to free.')
    return false
  }
  if (!supportsShareCommonData(client)) {
    void vscode.window.showWarningMessage(
      'Isabelle: freeing the prover\'s memory needs the extended server ' +
      '(setting isabelle.extendedServer, then restart the server).')
    return false
  }
  await client.sendNotification(SHARE_COMMON_DATA, {})
  log('Asked the prover to share common data (ML_Heap.share_common_data).')
  vscode.window.setStatusBarMessage(
    '$(sync~spin) Isabelle: sharing common data in the prover\'s memory -- it may pause for a moment',
    SAID_FOR_MS)
  return true
}
