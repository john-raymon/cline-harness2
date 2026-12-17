import { lstat, mkdir, readlink, realpath, rmdir, unlink, writeFile } from "node:fs/promises"
import path from "node:path"

import type { HarnessTree } from "../domain/schemas.ts"

/**
 * Writing an improved harness back into the repository it came from.
 *
 * Everything before this chunk kept its result inside the run directory, which is the right default for a
 * research loop and useless for an editor: the operator wants the improved rules where the next session will
 * read them. So this is the one place in the project that writes to the operator's workspace, and it earns
 * that by being narrow:
 *
 * 1. **Only harness text.** `.clinerules/**`, `LongTermMEMORY.md`, `systemprompt.md`. Never
 *    `tools/**` or `.cline/skills/**` — the first changes what the model may call, the second installs code.
 * 2. **Only what actually moved.** A file whose bytes are unchanged is reported as unchanged and not
 *    rewritten, so a no-op run does not touch modification times.
 * 3. **Deletions and creations are explicit outcomes.** A key the final tree dropped is unlinked from the
 *    workspace and reported as `deleted`; a key an improvement added is created. Neither is silently ignored.
 * 4. **Symlinks are followed, then checked.** `.clinerules` is often a symlink into the operator's
 *    single-source-of-truth config; writing through it is the *point* of that arrangement. But the only
 *    config subtree a run may write is `<ssotRoot>/.clinerules/**`: the config's `base/` and `library/`
 *    hold the clean harness and the promoted entries, so a run that wrote there would rewrite its own
 *    input. A link that resolves anywhere else — or outside both roots — is skipped, not followed.
 * 5. **A deleted link is unlinked, not followed.** A leaf symlink is removed as a link; whatever it pointed
 *    at is only touched when that file is itself deleted through a checked, allowed target.
 */

/** Paths this module is willing to write. A prefix match, not a glob: `startsWith` cannot be tricked. */
export const WRITE_BACK_PREFIXES = [".clinerules/"] as const
/** Exact paths this module is willing to write. */
export const WRITE_BACK_PATHS = ["LongTermMEMORY.md", "systemprompt.md"] as const
/**
 * Harness text this module refuses even though the prefix above would allow it.
 *
 * `sync-rules.mjs` owns `.clinerules/project-rules.md`: it strips the frontmatter from
 * `cline-config/.clinerules/folder-<repo>.md` and rewrites the copy on every sync. A run that wrote here would
 * at best be overwritten at the next sync, and at worst leave a rule that exists in no folder file at all — the
 * generated copy is derived text, so it must not be a source.
 */
export const WRITE_BACK_GENERATED = [".clinerules/project-rules.md"] as const

/** True for a path another tool owns, so write-back must leave it alone. */
export function isGeneratedPath(relative: string): boolean {
  return (WRITE_BACK_GENERATED as readonly string[]).includes(relative)
}
/** A link chain longer than this is a cycle or an attack; either way, not something to follow. */
const MAX_SYMLINK_HOPS = 8

export type WriteBackOutcome =
  | { readonly path: string; readonly kind: "created" | "updated"; readonly throughSymlink: boolean }
  | { readonly path: string; readonly kind: "deleted"; readonly throughSymlink: boolean }
  | { readonly path: string; readonly kind: "unchanged" }
  | { readonly path: string; readonly kind: "skipped"; readonly reason: string }

export interface WriteBackInput {
  /** The repository the capture came from. */
  readonly repo: string
  /** Tree as captured, before the run touched it. */
  readonly captured: HarnessTree
  /** Tree the run ended with. */
  readonly final: HarnessTree
  /** Root of the operator's config, when the workspace links into it. Links elsewhere are still skipped. */
  readonly ssotRoot?: string
}

export interface WriteBackResult {
  readonly written: readonly Extract<WriteBackOutcome, { kind: "created" | "updated" }>[]
  readonly deleted: readonly Extract<WriteBackOutcome, { kind: "deleted" }>[]
  readonly unchanged: readonly string[]
  readonly skipped: readonly Extract<WriteBackOutcome, { kind: "skipped" }>[]
  /** True when at least one file on disk changed. */
  readonly changed: boolean
}

export function isWriteBackPath(relative: string): boolean {
  if (isGeneratedPath(relative)) return false
  if (WRITE_BACK_PATHS.includes(relative as (typeof WRITE_BACK_PATHS)[number])) return true
  return WRITE_BACK_PREFIXES.some((prefix) => relative.startsWith(prefix))
}

/** Absolute, contained, and never a bare `.` — a tree path is a relative POSIX path or it is refused. */
function resolveInside(repo: string, relative: string): string | undefined {
  if (relative.length === 0 || path.isAbsolute(relative)) return undefined
  const absolute = path.resolve(repo, relative)
  const root = path.resolve(repo)
  if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) return undefined
  return absolute
}

/**
 * Where a write to `absolute` would actually land.
 *
 * A leaf `lstat` is not enough, and getting this wrong is how "improve my rules" becomes "write anywhere":
 *
 * - `.clinerules` is often a *directory* symlink, so `lstat(".clinerules/rule.md")` follows the parent and
 *   reports a regular file. The parent has to be resolved too.
 * - A *dangling* leaf symlink makes `realpath` throw `ENOENT`, and `writeFile` would then happily create the
 *   file at the link's destination. The link is followed by hand so a dangling one is still checked.
 *
 * The returned `target` is the path the kernel will write to, compared against the allowed roots. Callers
 * compare it with the unlinked path for the key to say whether a link redirected the write — comparing
 * lexical and real parents directly would call every write "through a symlink" whenever an ancestor above
 * the repository is a link (macOS `/var` → `/private/var`).
 */
async function resolveWriteTarget(absolute: string): Promise<string> {
  let current = absolute

  // Follow the leaf chain by hand, so a dangling link is resolved rather than reported as missing.
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
    const info = await lstat(current).catch(() => undefined)
    if (info?.isSymbolicLink() !== true) break
    const link = await readlink(current)
    current = path.resolve(path.dirname(current), link)
  }

  const parent = path.dirname(current)
  const parentReal = await realpath(parent).catch(() => undefined)
  const resolvedParent = parentReal ?? (await deepestRealDir(parent))
  return path.join(resolvedParent, path.basename(current))
}

/** The path a key names when no link sits anywhere on it; a different target means a link redirected it. */
function expectedTarget(repoReal: string, relative: string): string {
  return path.join(repoReal, ...relative.split("/"))
}

/** Real path of the deepest ancestor that exists, with the missing tail appended. */
async function deepestRealDir(dir: string): Promise<string> {
  const missing: string[] = []
  let current = path.resolve(dir)
  for (;;) {
    const real = await realpath(current).catch(() => undefined)
    if (real !== undefined) return path.join(real, ...missing.reverse())
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(dir)
    missing.push(path.basename(current))
    current = parent
  }
}

/**
 * A real path, or the resolved one when the target does not exist yet.
 *
 * The comparison needs *both* sides resolved: on macOS `/var` is a symlink to `/private/var`, so a realpath'd
 * symlink target never starts with an unresolved `os.tmpdir()` root and every legitimate link would be
 * refused as an escape.
 */
async function realpathOr(value: string): Promise<string> {
  try {
    return await realpath(value)
  } catch {
    return path.resolve(value)
  }
}

function isInside(parent: string, child: string): boolean {
  const root = path.resolve(parent)
  const target = path.resolve(child)
  return target === root || target.startsWith(`${root}${path.sep}`)
}

/**
 * May a resolved target be written or unlinked?
 *
 * The config root's deny rules come first, so they still hold when the config sits inside (or is) the
 * repository being improved: `base/` is the clean harness the next reset restores and `library/` is what
 * promotion writes, so a run touching either would be editing its own input. Everywhere else inside the
 * config only the canonical rules subtree is writable. Inside the repository itself, anything is.
 */
function targetAllowed(
  target: string,
  repoReal: string,
  ssotReal: string | undefined,
): { readonly allowed: boolean; readonly reason?: string } {
  if (ssotReal !== undefined) {
    for (const protectedDir of ["base", "library"] as const) {
      if (isInside(path.join(ssotReal, protectedDir), target)) {
        return {
          allowed: false,
          reason: `the config's ${protectedDir}/ is not writable by a run (${target})`,
        }
      }
    }
    if (isInside(ssotReal, target) && !isInside(path.join(ssotReal, ".clinerules"), target)) {
      return {
        allowed: false,
        reason: `resolves inside the config root but outside its .clinerules subtree (${target})`,
      }
    }
  }
  if (isInside(repoReal, target)) return { allowed: true }
  if (ssotReal !== undefined && isInside(path.join(ssotReal, ".clinerules"), target)) {
    return { allowed: true }
  }
  return { allowed: false }
}

const MAX_PRUNE_DEPTH = 16

/**
 * Remove directories an unlink left empty, walking up only through write-back roots.
 *
 * The walk stops at the first non-empty directory, at anything that is not a real directory (never a
 * symlink), and always before the repository root — an "improvement" that removed the repository would
 * be the last thing this module ever did.
 */
export async function pruneEmptyDirs(startDir: string, repoReal: string): Promise<void> {
  const roots = WRITE_BACK_PREFIXES.map((prefix) => prefix.replace(/\/$/, ""))
  let current = path.resolve(startDir)
  for (let depth = 0; depth < MAX_PRUNE_DEPTH; depth += 1) {
    if (current === repoReal || !isInside(repoReal, current)) return
    const relative = path.relative(repoReal, current)
    if (!roots.some((root) => relative === root || relative.startsWith(`${root}${path.sep}`))) return
    const info = await lstat(current).catch(() => undefined)
    if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return
    try {
      await rmdir(current)
    } catch {
      return
    }
    current = path.dirname(current)
  }
}

export async function writeBackHarness(input: WriteBackInput): Promise<WriteBackResult> {
  const repoReal = await realpathOr(input.repo)
  const ssotReal = input.ssotRoot === undefined ? undefined : await realpathOr(input.ssotRoot)
  const written: Extract<WriteBackOutcome, { kind: "created" | "updated" }>[] = []
  const deleted: Extract<WriteBackOutcome, { kind: "deleted" }>[] = []
  const unchanged: string[] = []
  const skipped: Extract<WriteBackOutcome, { kind: "skipped" }>[] = []

  const paths = [...new Set([...Object.keys(input.captured), ...Object.keys(input.final)])].sort()

  // Deletions run first: a file replacing a directory (`a/b.md` deleted, `a` created) needs the directory
  // gone before the new file can be written, and sort order alone cannot promise that.
  for (const relative of paths) {
    if (!isWriteBackPath(relative) || Object.hasOwn(input.final, relative)) continue
    const absolute = resolveInside(input.repo, relative)
    if (absolute === undefined) {
      skipped.push({ path: relative, kind: "skipped", reason: "path escapes the workspace" })
      continue
    }
    await deleteOne({ relative, absolute, repoReal, ssotReal, deleted, skipped })
  }

  for (const relative of paths) {
    if (!isWriteBackPath(relative)) {
      // Applies to an edit, a creation and a deletion alike: this module never touches the rest of the tree.
      skipped.push({
        path: relative,
        kind: "skipped",
        reason: isGeneratedPath(relative)
          ? "generated by sync-rules.mjs, which owns and rewrites this file"
          : "not a harness text file",
      })
      continue
    }
    if (!Object.hasOwn(input.final, relative)) continue

    const absolute = resolveInside(input.repo, relative)
    if (absolute === undefined) {
      skipped.push({ path: relative, kind: "skipped", reason: "path escapes the workspace" })
      continue
    }

    const body = input.final[relative] ?? ""
    const inCaptured = Object.hasOwn(input.captured, relative)
    const before = inCaptured ? input.captured[relative] : undefined
    if (inCaptured && before === body) {
      unchanged.push(relative)
      continue
    }
    if (body.length === 0) {
      skipped.push({
        path: relative,
        kind: "skipped",
        reason: inCaptured ? "a write-back never empties a file" : "a write-back never creates an empty file",
      })
      continue
    }

    const target = await resolveWriteTarget(absolute)
    const verdict = targetAllowed(target, repoReal, ssotReal)
    if (!verdict.allowed) {
      // Following an unchecked link — or an unchecked *directory* link above it — turns "improve my rules"
      // into "write anywhere that link points".
      skipped.push({
        path: relative,
        kind: "skipped",
        reason:
          verdict.reason ?? `resolves outside the workspace and the config root (${target})`,
      })
      continue
    }

    // `created`/`updated` describes the filesystem, not the tree: a captured file that the repository does not
    // actually contain is created, and calling that "updated" would misreport what happened to the working copy.
    const leaf = await lstat(absolute).catch(() => undefined)
    if (leaf?.isDirectory() === true) {
      skipped.push({ path: relative, kind: "skipped", reason: "is a directory, not a file" })
      continue
    }
    const throughSymlink = target !== expectedTarget(repoReal, relative)

    await mkdir(path.dirname(absolute), { recursive: true })
    // `writeFile` follows a symlink, so a rules file linked into the config repository is updated through the
    // link — which is exactly what the operator's setup expects.
    await writeFile(absolute, body, "utf8")
    written.push({
      path: relative,
      kind: leaf === undefined ? "created" : "updated",
      throughSymlink,
    })
  }

  return {
    written,
    deleted,
    unchanged,
    skipped,
    changed: written.length > 0 || deleted.length > 0,
  }
}

/**
 * Unlink one harness file the final tree dropped.
 *
 * The link itself is removed when the leaf is a symlink: a deletion describes the tree key, and following
 * the link would delete whatever it pointed at — often a config file whose key was never deleted.
 */
async function deleteOne(input: {
  readonly relative: string
  readonly absolute: string
  readonly repoReal: string
  readonly ssotReal: string | undefined
  readonly deleted: Extract<WriteBackOutcome, { kind: "deleted" }>[]
  readonly skipped: Extract<WriteBackOutcome, { kind: "skipped" }>[]
}): Promise<void> {
  const { relative, absolute, repoReal, ssotReal, deleted, skipped } = input
  const parent = path.dirname(absolute)
  const parentReal = await realpath(parent).catch(() => undefined)
  if (parentReal === undefined) {
    skipped.push({ path: relative, kind: "skipped", reason: "already absent from the workspace" })
    return
  }
  const target = path.join(parentReal, path.basename(absolute))
  const verdict = targetAllowed(target, repoReal, ssotReal)
  if (!verdict.allowed) {
    skipped.push({
      path: relative,
      kind: "skipped",
      reason: verdict.reason ?? `resolves outside the workspace and the config root (${target})`,
    })
    return
  }
  // `target` is the canonical parent plus the unresolved leaf name: inspecting and unlinking it directly
  // keeps the checked path and the touched path the same one, and still unlinks a leaf link instead of
  // following it.
  const leaf = await lstat(target).catch(() => undefined)
  if (leaf === undefined) {
    skipped.push({ path: relative, kind: "skipped", reason: "already absent from the workspace" })
    return
  }
  if (leaf.isDirectory()) {
    skipped.push({ path: relative, kind: "skipped", reason: "is a directory, not a file" })
    return
  }
  const throughSymlink = leaf.isSymbolicLink() || target !== expectedTarget(repoReal, relative)
  await unlink(target)
  deleted.push({ path: relative, kind: "deleted", throughSymlink })
  await pruneEmptyDirs(parentReal, repoReal)
}
