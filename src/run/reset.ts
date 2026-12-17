import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises"
import path from "node:path"

import {
  isGeneratedPath,
  isWriteBackPath,
  pruneEmptyDirs,
  WRITE_BACK_PATHS,
  WRITE_BACK_PREFIXES,
} from "./write-back.ts"

/**
 * Resetting a repository's harness to the clean base (`base/<repoName>/` in the config root).
 *
 * Every task starts from the same harness, not from whatever the last run left behind: that is the whole
 * point of the paper's per-task lifecycle. So this module exists to make one thing true — the working
 * copy's harness text is the base's, and nothing else of the harness in the working copy is extra — while
 * refusing to touch anything it cannot prove it owns:
 *
 * 1. **Git-tracked files are never touched.** A tracked file is repository source; a reset that rewrote
 *    one would make an untracked-run policy into an uncommitted diff nobody asked for.
 * 2. **Only write-back text.** The same paths write-back owns: `.clinerules/**`, `LongTermMEMORY.md`,
 *    `systemprompt.md`, minus the generated `project-rules.md`.
 * 3. **Symlinks in the base are not restored; symlinks in the repo are unlinked, not followed.**
 * 4. **What gets overwritten is snapshotted first** into `<runDir>/pre-reset/`, so the reset is a recorded
 *    event rather than a silent erasure.
 * 5. **The repository and the config root may not overlap.** The config root holds `base/`; a repo that
 *    contains it (or is it) would be resetting from files it is also rewriting.
 */

export type ResetErrorCode = "INVALID_REPO_NAME" | "OVERLAP" | "READ_FAILED"

export class ResetError extends Error {
  override readonly name = "ResetError"
  readonly code: ResetErrorCode

  constructor(code: ResetErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.code = code
  }
}

export interface ResetInput {
  /** Repository whose harness is reset. */
  readonly repo: string
  /** Root of the operator's config, which holds `base/<repoName>/`. */
  readonly ssotRoot: string
  /** Directory name under `base/`. Defaults to the repository's own directory name. */
  readonly repoName?: string
  /** Run directory that receives the `pre-reset/` snapshot. */
  readonly runDir: string
}

export interface ResetSkip {
  readonly path: string
  readonly reason: string
}

export interface ResetResult {
  /** `base`: reset from `base/<repoName>`. `working-tree`: there was no base, so nothing was touched. */
  readonly policy: "base" | "working-tree"
  readonly repo: string
  readonly repoName: string
  /** `null` when there was no base to reset from. */
  readonly baseDir: string | null
  /** Harness files rewritten from the base. */
  readonly restored: readonly string[]
  /** Untracked harness files the base does not declare, removed from the working copy. */
  readonly deleted: readonly string[]
  readonly skipped: readonly ResetSkip[]
  /** `<runDir>/pre-reset` when a snapshot was written, `null` otherwise. */
  readonly snapshotDir: string | null
  readonly changed: boolean
}

const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const IGNORED_NAMES: ReadonlySet<string> = new Set([".ds_store", ".git", "node_modules", ".tmp"])
const GIT_TIMEOUT_MS = 10_000
const GIT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024

/**
 * The real path of `value`, resolving the deepest existing ancestor when the tail does not exist yet.
 *
 * `realpath` alone returns an error for a path that is not there, and falling back to `path.resolve`
 * would compare a `/var/...` lexical path against a `/private/var/...` real one on macOS — the overlap
 * check would then miss that the two roots contain each other.
 */
async function realPathOf(value: string): Promise<string> {
  const missing: string[] = []
  let current = path.resolve(value)
  for (;;) {
    try {
      const real = await realpath(current)
      return missing.length === 0 ? real : path.join(real, ...missing.reverse())
    } catch {
      const up = path.dirname(current)
      if (up === current) return path.resolve(value)
      missing.push(path.basename(current))
      current = up
    }
  }
}

function isInside(parent: string, child: string): boolean {
  const root = path.resolve(parent)
  const target = path.resolve(child)
  return target === root || target.startsWith(`${root}${path.sep}`)
}

function repoNameFor(input: ResetInput, repoReal: string): string {
  const name = input.repoName ?? path.basename(repoReal)
  if (!SAFE_NAME.test(name) || name === "." || name === ".." || name.endsWith(".")) {
    throw new ResetError(
      "INVALID_REPO_NAME",
      `repoName ${JSON.stringify(name)} is not a safe directory name`,
    )
  }
  return name
}

/**
 * Paths git tracks under the write-back surfaces.
 *
 * Only those paths are asked about, so the answer stays small in a large repository. An error is not a
 * silent empty set: treating a broken `git` as "tracks nothing" would let a reset overwrite tracked
 * files. Only "not a git repository" (or no `git` binary at all) means there is nothing tracked.
 */
async function trackedFiles(repoReal: string): Promise<ReadonlySet<string>> {
  const pathspecs = [...WRITE_BACK_PATHS, ...WRITE_BACK_PREFIXES]
  const result = await new Promise<{ stdout: string; stderr: string; failure: unknown }>((resolve) => {
    execFile(
      "git",
      ["--no-pager", "-c", "core.fsmonitor=false", "ls-files", "-z", "--", ...pathspecs],
      {
        cwd: repoReal,
        shell: false,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_OUTPUT_BYTES,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout, stderr) => resolve({ stdout, stderr, failure: error }),
    )
  })
  if (result.failure !== null) {
    const code = (result.failure as { code?: unknown }).code
    const notARepo = /not a git repository/i.test(result.stderr)
    if (code === "ENOENT" || notARepo) return new Set()
    throw new ResetError("READ_FAILED", `git ls-files failed: ${result.stderr.trim()}`, {
      cause: result.failure,
    })
  }
  return new Set(result.stdout.split("\0").filter((entry) => entry.length > 0))
}

/**
 * Every existing ancestor of `relative` must be a plain directory under the repository.
 *
 * A `.clinerules/sub` symlink to `../src` is inside the repository but is not the harness: writing
 * through it would overwrite source files that git tracks under their real names. A dangling link or a
 * file where a directory is needed would make `mkdir` throw, so both are refused here instead.
 */
async function ancestorsArePlainDirs(repoReal: string, relative: string): Promise<boolean> {
  const segments = relative.split("/").slice(0, -1)
  let current = repoReal
  for (const segment of segments) {
    current = path.join(current, segment)
    const info = await lstat(current).catch(() => undefined)
    if (info === undefined) return true
    if (info.isSymbolicLink() || !info.isDirectory()) return false
  }
  return true
}

/** Regular, non-generated write-back files in the base, keyed by repo-relative POSIX path. */
async function readBaseFiles(
  baseDir: string,
  skipped: ResetSkip[],
): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  async function walk(directory: string, prefix: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : 1))) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`
      const absolute = path.join(directory, entry.name)
      if (IGNORED_NAMES.has(entry.name.toLowerCase())) continue
      if (entry.isSymbolicLink()) {
        const isWriteBackRoot = WRITE_BACK_PREFIXES.some(
          (prefix) => relative === prefix.replace(/\/+$/, ""),
        )
        if (isWriteBackPath(relative) || isWriteBackRoot) {
          skipped.push({
            path: relative,
            reason: "symlinked in the base; only regular files are restored",
          })
        }
        continue
      }
      if (entry.isDirectory()) {
        await walk(absolute, relative)
        continue
      }
      if (!entry.isFile()) continue
      if (!isWriteBackPath(relative) || isGeneratedPath(relative)) continue
      files.set(relative, absolute)
    }
  }
  await walk(baseDir, "")
  return files
}

/** Write-back files that currently exist in the working copy (symlink leaves included, dirs not followed). */
async function presentWriteBackFiles(repoReal: string): Promise<Set<string>> {
  const found = new Set<string>()
  for (const relative of WRITE_BACK_PATHS) {
    const info = await lstat(path.join(repoReal, relative)).catch(() => undefined)
    if (info !== undefined && !info.isDirectory()) found.add(relative)
  }
  for (const prefix of WRITE_BACK_PREFIXES) {
    const root = prefix.replace(/\/+$/, "")
    const rootDir = path.join(repoReal, root)
    const info = await lstat(rootDir).catch(() => undefined)
    if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) continue
    async function walk(directory: string, relativeDir: string): Promise<void> {
      const entries = await readdir(directory, { withFileTypes: true })
      for (const entry of entries) {
        if (IGNORED_NAMES.has(entry.name.toLowerCase())) continue
        const relative = `${relativeDir}/${entry.name}`
        const absolute = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          await walk(absolute, relative)
          continue
        }
        if (isWriteBackPath(relative) && !isGeneratedPath(relative)) found.add(relative)
      }
    }
    await walk(rootDir, root)
  }
  return found
}

/**
 * Snapshot what a reset is about to overwrite or delete.
 *
 * The snapshot is a byte copy of the file's current contents; a symlinked leaf is recorded as the target
 * text it pointed at, because the reset unlinks the link rather than touching the target. A failed
 * snapshot means the caller must leave the file alone: a reset that cannot say what it replaced is not
 * allowed to replace it.
 */
async function snapshotFile(
  snapshotDir: string,
  relative: string,
  absolute: string,
  skipped: ResetSkip[],
): Promise<"written" | "absent" | "failed"> {
  const leaf = await lstat(absolute).catch(() => undefined)
  if (leaf === undefined) return "absent"
  try {
    let body: Buffer
    if (leaf.isSymbolicLink()) {
      const target = await readlink(absolute)
      body = Buffer.from(`symlink -> ${target}\n`, "utf8")
    } else if (leaf.isFile()) {
      body = await readFile(absolute)
    } else {
      return "absent"
    }
    const destination = path.join(snapshotDir, ...relative.split("/"))
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, body)
    return "written"
  } catch (error) {
    skipped.push({
      path: relative,
      reason: `could not snapshot "${relative}" before resetting: ${error instanceof Error ? error.message : String(error)}`,
    })
    return "failed"
  }
}

/**
 * Reset the repository's harness text to `base/<repoName>/`.
 *
 * A missing base is not an error: it is the `working-tree` policy — there is nothing canonical to reset
 * to, so the working copy is left exactly as found and the caller can record that fact.
 */
export async function resetWorkingTreeToBase(input: ResetInput): Promise<ResetResult> {
  const repoReal = await realpath(path.resolve(input.repo)).catch((error: unknown) => {
    throw new ResetError("READ_FAILED", `could not resolve the repository ${input.repo}`, {
      cause: error,
    })
  })
  const ssotReal = await realPathOf(input.ssotRoot)
  if (isInside(ssotReal, repoReal) || isInside(repoReal, ssotReal)) {
    throw new ResetError(
      "OVERLAP",
      `refusing to reset: the repository (${repoReal}) and the config root (${ssotReal}) overlap`,
    )
  }
  const repoName = repoNameFor(input, repoReal)
  const baseRoot = path.join(ssotReal, "base")
  const baseRootInfo = await lstat(baseRoot).catch(() => undefined)
  if (baseRootInfo?.isSymbolicLink() === true) {
    // A linked `base/` could point back inside the repository and dodge the overlap check above.
    throw new ResetError(
      "OVERLAP",
      `the config's base/ (${baseRoot}) is a symlink; refusing to reset through it`,
    )
  }
  const baseDir = path.join(baseRoot, repoName)
  const baseInfo = await lstat(baseDir).catch((error: unknown) => {
    const code = (error as { code?: string } | null | undefined)?.code
    if (code === "ENOENT" || code === "ENOTDIR") return undefined
    throw new ResetError("READ_FAILED", `could not inspect the base ${baseDir}`, { cause: error })
  })
  if (baseInfo === undefined || baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) {
    return {
      policy: "working-tree",
      repo: repoReal,
      repoName,
      baseDir: null,
      restored: [],
      deleted: [],
      skipped: [],
      snapshotDir: null,
      changed: false,
    }
  }

  const skipped: ResetSkip[] = []
  const tracked = await trackedFiles(repoReal)
  const baseFiles = await readBaseFiles(baseDir, skipped)
  const present = await presentWriteBackFiles(repoReal)

  const deletions = [...present].filter((relative) => !baseFiles.has(relative)).sort()
  const restoreOrder = [...baseFiles.keys()].sort()
  const snapshotRoot = path.join(path.resolve(input.runDir), "pre-reset")
  let snapshotDir: string | null = null

  /** Snapshot before mutating; `false` means the file must be left alone. */
  const snapshot = async (relative: string, absolute: string): Promise<boolean> => {
    const outcome = await snapshotFile(snapshotRoot, relative, absolute, skipped)
    if (outcome === "failed") return false
    if (outcome === "written") snapshotDir = snapshotRoot
    return true
  }

  // Deletions first: a base file may occupy a path a directory used to hold.
  const deleted: string[] = []
  for (const relative of deletions) {
    if (tracked.has(relative)) {
      skipped.push({ path: relative, reason: "tracked by git; a reset never touches tracked files" })
      continue
    }
    const absolute = path.join(repoReal, ...relative.split("/"))
    if (!(await ancestorsArePlainDirs(repoReal, relative))) {
      skipped.push({ path: relative, reason: "resolves through a symlinked or non-directory parent" })
      continue
    }
    const leaf = await lstat(absolute).catch(() => undefined)
    if (leaf === undefined) continue
    if (leaf.isDirectory()) {
      skipped.push({ path: relative, reason: "is a directory, not a file" })
      continue
    }
    if (!leaf.isFile() && !leaf.isSymbolicLink()) {
      skipped.push({ path: relative, reason: "is not a regular file" })
      continue
    }
    if (!(await snapshot(relative, absolute))) continue
    await unlink(absolute)
    deleted.push(relative)
    await pruneEmptyDirs(path.dirname(absolute), repoReal)
  }

  const restored: string[] = []
  for (const relative of restoreOrder) {
    if (tracked.has(relative)) {
      skipped.push({ path: relative, reason: "tracked by git; a reset never touches tracked files" })
      continue
    }
    const absolute = path.join(repoReal, ...relative.split("/"))
    if (!(await ancestorsArePlainDirs(repoReal, relative))) {
      skipped.push({ path: relative, reason: "resolves through a symlinked or non-directory parent" })
      continue
    }
    const basePath = baseFiles.get(relative) ?? ""
    const body = await readFile(basePath).catch(() => undefined)
    if (body === undefined) {
      skipped.push({ path: relative, reason: "could not read the base copy" })
      continue
    }
    const leaf = await lstat(absolute).catch(() => undefined)
    if (leaf?.isDirectory() === true) {
      skipped.push({ path: relative, reason: "is a directory, not a file" })
      continue
    }
    if (leaf !== undefined && !leaf.isFile() && !leaf.isSymbolicLink()) {
      skipped.push({ path: relative, reason: "is not a regular file" })
      continue
    }
    if (leaf?.isFile() === true) {
      const current = await readFile(absolute).catch((): Buffer | undefined => undefined)
      // Already the base bytes: leave the file (and its modification time) alone.
      if (current !== undefined && current.equals(body)) continue
    }
    if (leaf !== undefined && !(await snapshot(relative, absolute))) continue
    await mkdir(path.dirname(absolute), { recursive: true })
    // Write beside the target first, so a failure never leaves the path missing; then swap it in.
    const temporary = `${absolute}.reset-${process.pid}-${randomUUID()}`
    try {
      const mode = (await stat(basePath)).mode & 0o7777
      await writeFile(temporary, body, { flag: "wx" })
      await chmod(temporary, mode)
      if (leaf?.isSymbolicLink() === true) await unlink(absolute)
      await rename(temporary, absolute)
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      skipped.push({
        path: relative,
        reason: `could not write the base copy: ${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }
    restored.push(relative)
  }

  return {
    policy: "base",
    repo: repoReal,
    repoName,
    baseDir,
    restored,
    deleted,
    skipped,
    snapshotDir,
    changed: restored.length > 0 || deleted.length > 0,
  }
}
