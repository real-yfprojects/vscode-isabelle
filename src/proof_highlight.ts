/* The `proof` that a `qed` closes, and the `qed` that closes a `proof`: with the caret on
 * either word, both are highlighted, and hovering over one says where the other is.
 *
 * The highlight is VS Code's own for occurrences (`editor.occurrencesHighlight`, the
 * `editor.wordHighlight*` colours), as a document highlight provider. The language server
 * has one of its own, for the occurrences of a name, and it answers `proof` and `qed` with an
 * empty list. VS Code asks the provider registered last first and takes the first answer
 * that is not null -- an empty list is one -- so once the client has started, and again after
 * each restart, the server's would hide ours. The client therefore asks `proofPairHighlights`
 * first, in the middleware (src/extension.ts), and passes every other position on; the
 * provider registered here is for the time before the server runs, or without one.
 *
 * The hover is for a pair that is far apart: the other word is then off the screen and its
 * highlight with it. Hovers of all providers are shown, so it needs no such arrangement.
 * What pairs with what is src/proof_pairs.ts's, a scan of the text, so it works while the
 * theory is checked, has an error, or is not checked at all.
 */

import * as vscode from 'vscode'
import { pairAt, ProofPair, proofPairs, Span } from './proof_pairs'

/** Pairs found for each document, until it changes: the caret asks again after every move. */
const cache = new WeakMap<vscode.TextDocument, { version: number; pairs: ProofPair[] }>()

function pairsOf(doc: vscode.TextDocument): ProofPair[] {
  const known = cache.get(doc)
  if (known?.version === doc.version) return known.pairs
  const pairs = proofPairs(doc.getText())
  cache.set(doc, { version: doc.version, pairs })
  return pairs
}

const rangeOf = (doc: vscode.TextDocument, s: Span) =>
  new vscode.Range(doc.positionAt(s.offset), doc.positionAt(s.offset + s.length))

/** The longest line of the other word's context that the hover shows whole. */
const LINE_LIMIT = 120

/**
 * Both words of the pair the caret is on, or undefined when it is on no `proof` or `qed`
 * that has a partner.
 */
export function proofPairHighlights(doc: vscode.TextDocument, position: vscode.Position): vscode.DocumentHighlight[] | undefined {
  if (doc.languageId !== 'isabelle') return undefined
  const hit = pairAt(pairsOf(doc), doc.offsetAt(position), true)
  if (!hit) return undefined
  return [hit.pair.proof, hit.pair.qed].map(s =>
    new vscode.DocumentHighlight(rangeOf(doc, s), vscode.DocumentHighlightKind.Text))
}

class ProofPairProvider implements vscode.DocumentHighlightProvider, vscode.HoverProvider {
  provideDocumentHighlights(doc: vscode.TextDocument, position: vscode.Position): vscode.DocumentHighlight[] | undefined {
    return proofPairHighlights(doc, position)
  }

  provideHover(doc: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    const hit = pairAt(pairsOf(doc), doc.offsetAt(position), false)
    if (!hit) return undefined
    const { proof, qed } = hit.pair
    const md = new vscode.MarkdownString()
    if (hit.on === 'qed') {
      // The proof's own line says which proof it is: `proof (induct xs)`, `have "P" proof -`.
      const text = doc.lineAt(proof.line).text.trim()
      md.appendMarkdown(`\`qed\` closes the \`proof\` on line ${proof.line + 1}:`)
      md.appendCodeblock(text.length > LINE_LIMIT ? text.slice(0, LINE_LIMIT) + ' ...' : text, 'isabelle')
    } else {
      md.appendMarkdown(`\`proof\` is closed by the \`qed\` on line ${qed.line + 1}`)
    }
    return new vscode.Hover(md, rangeOf(doc, hit.on === 'qed' ? qed : proof))
  }
}

export function registerProofPairs(context: vscode.ExtensionContext, selector: vscode.DocumentSelector): void {
  const provider = new ProofPairProvider()
  context.subscriptions.push(
    vscode.languages.registerDocumentHighlightProvider(selector, provider),
    vscode.languages.registerHoverProvider(selector, provider),
  )
}
