/* Finding an Isabelle distribution on disk.
 *
 * Kept free of `vscode` so that test/suite72 can check it without an editor, on every
 * platform, against fake installations laid out as the real installers lay them out.
 * findIsabelleHome in isabelle.ts is the wrapper that reads the setting.
 *
 * What the installers produce (Isabelle's own Admin/build_release.scala):
 *
 *   - Linux: a tarball of Isabelle2026/, unpacked wherever the user likes, usually ~.
 *   - macOS: a tarball of Isabelle2026.app, moved to /Applications. Up to Isabelle2025-2
 *     the .app *is* the distribution (bin/, etc/ directly inside); from Isabelle2026 the
 *     distribution is .app/Contents/Resources and the .app root has a symlink to each of
 *     its entries, so .app/bin/isabelle exists in both layouts.
 *   - Windows: a self-extracting 7z, Isabelle2026.exe. Up to Isabelle2025-2 its
 *     InstallPath defaults to %UserDesktop% -- the Desktop, not the home folder. From
 *     Isabelle2026 it is plain 7-Zip's self-extractor, which offers the folder the .exe
 *     is in: for most people, Downloads.
 *
 * Downloads is searched everywhere: it is also where macOS's Archive Utility leaves an
 * .app that was never moved to /Applications.
 *
 * The scan used to accept only names like Isabelle2026, so it never found a macOS
 * installation, and it never looked at the Desktop or Downloads, so it never found a
 * Windows one installed where the installer suggests. CI did not notice: it handed every
 * suite ISABELLE_HOME, and the scan never ran.
 */

import * as fs from 'fs'
import * as path from 'path'

export class IsabelleNotFound extends Error {}

export function isDistribution(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, 'bin', 'isabelle')).isFile() &&
      fs.statSync(path.join(dir, 'etc', 'symbols')).isFile()
  } catch { return false }
}

/** Isabelle2026, Isabelle2025-2, Isabelle2026.app, ...: what a release unpacks to. */
const RELEASE = /^Isabelle\d{4}(-\d+)?(\.app)?$/

/**
 * The distribution `dir` holds, if any: an Isabelle2026-style .app's Contents/Resources,
 * where the real files are, in preference to the symlinks at its root -- the server
 * reports theory paths below the real directory, and so does `find` in CI.
 */
export function distributionIn(dir: string): string | undefined {
  if (/\.app[\\/]?$/.test(dir)) {
    const resources = path.join(dir, 'Contents', 'Resources')
    if (isDistribution(resources)) return resources
  }
  return isDistribution(dir) ? dir : undefined
}

/**
 * The release-named distributions directly inside `parent`, newest first.
 *
 * Ordered by name without ".app": Isabelle2026-1.app sorts before Isabelle2026.app as it
 * stands, because "-" comes before "." -- the older release would win.
 */
export function distributionsIn(parent: string): string[] {
  let entries: string[]
  try { entries = fs.readdirSync(parent) } catch { return [] }
  return entries
    .filter(name => RELEASE.test(name))
    .map(name => ({ key: name.replace(/\.app$/, ''), home: distributionIn(path.join(parent, name)) }))
    .filter((c): c is { key: string, home: string } => c.home !== undefined)
    .sort((a, b) => a.key < b.key ? 1 : a.key > b.key ? -1 : 0)
    .map(c => c.home)
}

/** The newest release-named distribution directly inside `parent`, if any. */
export function scanForDistribution(parent: string): string | undefined {
  return distributionsIn(parent)[0]
}

/**
 * Where a release is looked for when nothing names one, in order; the first folder that
 * holds one wins. Each platform's installer's own default is among them.
 */
export function searchRoots(
  platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv = {},
): string[] {
  if (platform === 'win32') {
    const p = path.win32
    const roots = [p.join(home, 'Isabelle'), home, p.join(home, 'Desktop')]
    /* With OneDrive's folder backup on, as Windows sets it up by default, the Desktop the
       installer means is OneDrive's -- and that folder's name varies ("OneDrive - ETH
       Zurich"), which the variable knows. */
    if (env.OneDrive) roots.push(p.join(env.OneDrive, 'Desktop'))
    roots.push(p.join(home, 'OneDrive', 'Desktop'), p.join(home, 'Downloads'), 'C:\\')
    return [...new Set(roots)]
  }
  const downloads = path.posix.join(home, 'Downloads')
  if (platform === 'darwin') return ['/Applications', path.posix.join(home, 'Applications'), home, downloads]
  return [home, downloads, '/opt', '/usr/local']
}

export interface Lookup {
  /** isabelle.home */
  configured?: string
  /** $ISABELLE_HOME */
  env?: string
  roots: string[]
}

/** Where the distribution in use was named: isabelle.home, $ISABELLE_HOME, or the scan. */
export type HomeSource = 'setting' | 'env' | 'scan'

/**
 * $ISABELLE_HOME, when it is set and yet another distribution runs: `overridden` when
 * isabelle.home names a different one, `invalid` when it names no distribution at all.
 *
 * Either used to pass without a word. A developer who exported ISABELLE_HOME to their
 * repository clone saw the release run instead and concluded the choice of Isabelle could
 * not be configured at all -- the setting they had once made, or a typo in the variable,
 * was nowhere to be seen.
 */
export interface IgnoredEnv {
  value: string
  reason: 'overridden' | 'invalid'
}

export interface Resolved {
  home: string
  source: HomeSource
  ignoredEnv?: IgnoredEnv
}

/**
 * Whether two paths name the same directory: through symlinks (an Isabelle2026.app root
 * links into Contents/Resources), and without regard to case where the file system
 * ignores it.
 */
export function sameDirectory(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const real = (p: string) => {
    try { return fs.realpathSync.native(p) } catch { return path.resolve(p) }
  }
  const fold = (p: string) => (platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p)
    .replace(/[\\/]+$/, '')
  return fold(real(a)) === fold(real(b))
}

const HOW_TO_NAME =
  '(the one containing bin/isabelle; on macOS, the Isabelle app, such as ' +
  '/Applications/Isabelle2026.app). "Isabelle: Select Installation" lists the ones found.'

/** The distribution to run: the setting, then $ISABELLE_HOME, then the first root with one. */
export function resolveIsabelleHome(lookup: Lookup): Resolved {
  const env = lookup.env?.trim() || undefined
  const envHome = env === undefined ? undefined : distributionIn(env)
  const ignored = (home: string): IgnoredEnv | undefined =>
    env === undefined ? undefined
      : envHome === undefined ? { value: env, reason: 'invalid' }
        : sameDirectory(envHome, home) ? undefined
          : { value: env, reason: 'overridden' }

  const configured = lookup.configured?.trim()
  if (configured) {
    const home = distributionIn(configured)
    if (home) return withIgnored({ home, source: 'setting' }, ignored(home))
    throw new IsabelleNotFound(
      `isabelle.home is set to "${configured}", but that is not an Isabelle distribution ` +
      `(expected bin/isabelle and etc/symbols beneath it; on macOS, name the app itself, ` +
      `such as /Applications/Isabelle2026.app).` +
      (env === undefined ? '' : ` $ISABELLE_HOME ("${env}") is not used while the setting is set.`))
  }

  if (envHome) return { home: envHome, source: 'env' }

  for (const root of lookup.roots) {
    const found = scanForDistribution(root)
    if (found) return withIgnored({ home: found, source: 'scan' }, ignored(found))
  }

  throw new IsabelleNotFound(
    `No Isabelle distribution found in ${lookup.roots.join(', ')}. ` +
    (env === undefined ? '' :
      `$ISABELLE_HOME is set to "${env}", but that is not an Isabelle distribution either. `) +
    `Set "isabelle.home" to the Isabelle folder ${HOW_TO_NAME}`)
}

function withIgnored(resolved: Resolved, ignoredEnv: IgnoredEnv | undefined): Resolved {
  return ignoredEnv ? { ...resolved, ignoredEnv } : resolved
}

export function discoverIsabelleHome(lookup: Lookup): string {
  return resolveIsabelleHome(lookup).home
}

/** A distribution the installation picker offers, with every place that names it. */
export interface Candidate {
  home: string
  /** In lookup order: the setting, the variable, then the roots it was found in. */
  sources: Array<{ kind: 'setting' | 'env' } | { kind: 'scan', root: string }>
}

/**
 * Every distribution the lookup could reach, each once: the one isabelle.home names, the
 * one $ISABELLE_HOME names, and every release in every root -- not just the newest one
 * per root, as the scan takes, so an older release can be chosen too.
 */
export function listDistributions(lookup: Lookup): Candidate[] {
  const found: Candidate[] = []
  const add = (home: string | undefined, source: Candidate['sources'][number]) => {
    if (home === undefined) return
    const known = found.find(c => sameDirectory(c.home, home))
    if (known) known.sources.push(source)
    else found.push({ home, sources: [source] })
  }
  const configured = lookup.configured?.trim()
  if (configured) add(distributionIn(configured), { kind: 'setting' })
  const env = lookup.env?.trim()
  if (env) add(distributionIn(env), { kind: 'env' })
  for (const root of lookup.roots) {
    for (const home of distributionsIn(root)) add(home, { kind: 'scan', root })
  }
  return found
}

/**
 * The distribution a path picked in a file dialog stands for: the folder itself, an .app,
 * or something inside one -- its bin folder, or the bin/isabelle script -- since a dialog
 * that has to accept files (macOS shows an .app as a file) invites picking those.
 */
export function distributionAt(picked: string): string | undefined {
  let p = picked.replace(/[\\/]+$/, '')
  try {
    if (fs.statSync(p).isFile()) p = path.dirname(p)
  } catch { return undefined }
  const direct = distributionIn(p)
  if (direct) return direct
  return path.basename(p) === 'bin' ? distributionIn(path.dirname(p)) : undefined
}

/**
 * What to call a distribution: its etc/ISABELLE_IDENTIFIER (Isabelle2026), which only a
 * release has, or else its folder's name -- the .app's for a macOS bundle.
 */
export function distributionName(home: string): { name: string, release: boolean } {
  try {
    const id = fs.readFileSync(path.join(home, 'etc', 'ISABELLE_IDENTIFIER'), 'utf8').trim()
    if (id) return { name: id, release: true }
  } catch { /* a repository clone or a development snapshot */ }
  const resources = /[\\/]([^\\/]+)\.app[\\/]Contents[\\/]Resources[\\/]?$/.exec(home)
  return { name: resources ? resources[1] : path.basename(home.replace(/[\\/]+$/, '')), release: false }
}
