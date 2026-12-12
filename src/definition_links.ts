/* Go to definition in a panel's page: Ctrl+click (Cmd+click on a Mac) on a name in the
 * output, as in an editor.
 *
 * A name that has a definition is a link in the output. pide_html.ts makes it for
 * Isabelle2026's output, and the extended server's Pretty_Text_Panel.html for the rest, in
 * the same words: an element with `data-command` `gotoSource` (a place in a file) or
 * `gotoCommand` (a command of the open session, where a name of the theory being edited is
 * defined). The page forwards a click on it to the extension (markup_action.ts).
 *
 * A plain click on a name does nothing, because the text of goals and messages is mostly
 * names, and a click to select or to put the mouse down on would lose the reader's place.
 * Ctrl or Cmd held down underlines the name under the mouse and makes the click go. The
 * other `data-command`s -- a button, a sendback, a path -- act on a plain click as before.
 *
 * No vscode import, so the policy is testable under plain node (suite75).
 *
 * A page includes DEFINITION_CSS, and DEFINITION_SCRIPT in its nonce'd script, and asks
 * `clickedCommand(event)` for the element a click acts on, in place of looking for the
 * closest `[data-command]` itself.
 */

/**
 * Whether a click on an element with this `data-command` acts. A definition link needs the
 * modifier; every other command acts without it.
 *
 * Embedded in the page by its source text (see DEFINITION_SCRIPT), so it has to stand alone:
 * no imports, nothing from outside the function.
 */
export function clickActs(command: string | null, modifier: boolean): boolean {
  return modifier || (command !== 'gotoSource' && command !== 'gotoCommand')
}

/* Without the modifier a name is only text, so it loses the look of a link that `a` has in
   isabelleCss(): the dotted line under every constant of a goal would be a click that does
   nothing. */
export const DEFINITION_CSS = `
  [data-command="gotoSource"], [data-command="gotoCommand"] { border-bottom: none; cursor: inherit; }
  .def-follow { text-decoration: underline; cursor: pointer; }
`

/**
 * Defines `clickedCommand(event)`, the element a click acts on -- the innermost with a
 * `data-command` that `clickActs` lets through, or null -- and underlines the name under the
 * mouse while the modifier is held.
 *
 * The modifier is read from the mouse's own events as well as the keyboard's: a webview
 * only gets key events while it has the focus, and the reader's hand is usually still on
 * the editor. Moving the mouse a pixel with Ctrl down is enough to mark the name.
 */
export const DEFINITION_SCRIPT = `
  ${clickActs.toString()}
  const DEFINITION = '[data-command="gotoSource"], [data-command="gotoCommand"]';
  function clickedCommand(e) {
    const modifier = e.ctrlKey || e.metaKey;
    for (let el = e.target.closest('[data-command]'); el;
         el = el.parentElement && el.parentElement.closest('[data-command]')) {
      if (clickActs(el.getAttribute('data-command'), modifier)) return el;
    }
    return null;
  }
  (function () {
    let under = null, modifier = false, shown = null;
    function refresh() {
      const el = modifier && under && under.isConnected ? under.closest(DEFINITION) : null;
      if (el === shown) return;
      if (shown) shown.classList.remove('def-follow');
      shown = el;
      if (shown) shown.classList.add('def-follow');
    }
    function track(e) { modifier = e.ctrlKey || e.metaKey; refresh(); }
    document.addEventListener('mouseover', e => { under = e.target; track(e); });
    document.addEventListener('mousemove', track);
    document.addEventListener('keydown', track);
    document.addEventListener('keyup', track);
    document.documentElement.addEventListener('mouseleave', () => { under = null; modifier = false; refresh(); });
    window.addEventListener('blur', () => { modifier = false; refresh(); });
  })();
`
