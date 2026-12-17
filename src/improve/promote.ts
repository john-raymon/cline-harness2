import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"

import { canonicalSha256 } from "../domain/canonical.ts"
import type { HarnessTree } from "../domain/schemas.ts"
import { ImproveError } from "./errors.ts"
import { EXPERIENCE_FILE } from "./experience.ts"
import { isGeneratedPath, isWriteBackPath } from "../run/write-back.ts"

/**
 * Promoting a run's harness into the operator's library (`library/<repo>/<entryId>/`).
 *
 * The library is the history of adopted harnesses: the next run's prior experience reads its
 * `EXPERIENCE.md`, and a `tree/` entry is the exact harness a run ended with. So a promotion has to be
 * one atomic, attributable act:
 *
 * 1. **Only the executor's harness text.** The promoted tree keeps write-back paths only (minus the
 *    generated `project-rules.md`), and the run's own `EXPERIENCE.md` and a `meta.json` travel beside it —
 *    the meta file also gives git something to track when the tree itself is empty.
 * 2. **One promotion at a time.** `library/.promotion.lock` is a directory with an owner file; a stale
 *    lock (old `createdAt`) is broken by renaming it aside, and the lock is always released.
 * 3. **One commit, only this entry.** `git commit --only` names the entry and `index.md`, so whatever the
 *    operator has staged in the config repo stays staged and out of this commit.
 * 4. **A failed promotion leaves nothing behind.** If the commit fails, the entry directory is removed and
 *    `index.md` is restored, and the caller gets `{ promoted: false, reason }` instead of a throw.
 */

export const LOCK_DIRECTORY = ".promotion.lock"
/** A lock older than this is treated as abandoned by a crashed run. */
export const STALE_LOCK_MS = 10 * 60 * 1000

const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024

export interface PromoteInput {
  /** Root of the operator's config, which holds `library/`. */
  readonly ssotRoot: string
  /** Repository directory name under `library/`. */
  readonly repoName: string
  readonly runId: string
  /** Entry directory name; defaults to a timestamp with a sanitised run-id suffix. */
  readonly entryId?: string
  /** The harness to promote; filtered to write-back text. */
  readonly tree: HarnessTree
  /** The run's rendered experience notes. */
  readonly experienceBody: string
  /** Extra facts recorded in `meta.json` beside the entry. */
  readonly meta?: Readonly<Record<string, unknown>>
  readonly now?: () => Date
}

export interface PromoteResult {
  readonly promoted: boolean
  readonly entryId: string
  readonly entryDir: string
  readonly indexPath: string
  /** Why the promotion did not happen, when it did not. */
  readonly reason?: string
}

function assertSafeName(value: string, what: string): string {
  if (!SAFE_NAME.test(value) || value === "." || value === ".." || value.endsWith(".")) {
    throw new ImproveError("LIBRARY_INVALID", `${what} ${JSON.stringify(value)} is not a safe directory name`)
  }
  return value
}

/** `<UTC timestamp>Z-<sanitised run id>`: the loader orders timestamped entries newest-first. */
export function defaultEntryId(now: Date, runId: string): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
  // Strip the edge dots *after* the slice too: the cut itself can leave one behind.
  const suffix = runId
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .slice(0, 40)
    .replace(/^[.-]+|[.-]+$/g, "")
  return suffix.length === 0 ? stamp : `${stamp}-${suffix}`
}

/** Escaped for one markdown table row: a backslash, pipe or newline in a field must not break the table. */
function tableCell(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .trim()
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null | undefined)?.code
}

interface GitOutcome {
  readonly ok: boolean
  /** Why it failed, when it did: stderr, then stdout, then the process error's own message. */
  readonly detail: string
}

function execGit(cwd: string, args: readonly string[]): Promise<GitOutcome> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["--no-pager", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", ...args],
      {
        cwd,
        shell: false,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_OUTPUT_BYTES,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout, stderr) =>
        resolve({
          ok: error === null,
          detail: stderr.trim() || stdout.trim() || (error === null ? "" : error.message),
        }),
    )
  })
}

interface LockOwner {
  readonly pid: number
  readonly runId: string
  readonly createdAt: string
  /** Owner token: only the holder that wrote it may remove the lock. */
  readonly token: string
}

interface HeldLock {
  readonly lockDir: string
  readonly token: string
}

/** How old the lock looks: `owner.json` first, the directory's own mtime when the owner never wrote one. */
async function lockAgeMs(lockDir: string, now: Date): Promise<number> {
  const ownerText = await readFile(path.join(lockDir, "owner.json"), "utf8").catch(() => undefined)
  if (ownerText !== undefined) {
    try {
      const createdAt = Date.parse((JSON.parse(ownerText) as { createdAt?: string }).createdAt ?? "")
      if (Number.isFinite(createdAt)) return now.getTime() - createdAt
    } catch {
      // A torn or hand-edited owner file falls through to the directory's mtime.
    }
  }
  const info = await stat(lockDir).catch(() => undefined)
  return info === undefined ? 0 : now.getTime() - info.mtimeMs
}

/**
 * Take `library/.promotion.lock`, breaking it only when its owner looks long gone.
 *
 * `mkdir` is the atomic claim, and the owner file is written by rename so nobody reads half of it. A lock
 * older than `STALE_LOCK_MS` is renamed aside (under a unique name, so two contenders cannot fight over
 * the same eviction path) and removed — a crashed run must not block the library forever — while a live
 * one makes the caller back off with a reason instead of waiting.
 */
async function acquireLock(
  libraryDir: string,
  runId: string,
  now: Date,
): Promise<HeldLock | undefined> {
  const lockDir = path.join(libraryDir, LOCK_DIRECTORY)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await mkdir(lockDir)
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error
      if ((await lockAgeMs(lockDir, now)) > STALE_LOCK_MS) {
        const aside = `${lockDir}.stale-${now.getTime()}-${process.pid}-${randomUUID().slice(0, 8)}`
        const moved = await rename(lockDir, aside).then(
          () => true,
          () => false,
        )
        if (moved) {
          await rm(aside, { recursive: true, force: true }).catch(() => undefined)
          continue
        }
      }
      return undefined
    }
    const token = randomUUID()
    const owner: LockOwner = { pid: process.pid, runId, createdAt: now.toISOString(), token }
    const temporary = path.join(lockDir, `owner-${token}.tmp`)
    await writeFile(temporary, `${JSON.stringify(owner)}\n`, "utf8")
    await rename(temporary, path.join(lockDir, "owner.json"))
    return { lockDir, token }
  }
  return undefined
}

/** Remove the lock only when this holder still owns it: an evicted holder must not delete the new lock. */
async function releaseLock(held: HeldLock): Promise<void> {
  const ownerText = await readFile(path.join(held.lockDir, "owner.json"), "utf8").catch(() => undefined)
  if (ownerText !== undefined) {
    try {
      const owner = JSON.parse(ownerText) as { token?: string }
      if (owner.token !== held.token) return
    } catch {
      // Unreadable owner file: fall through and remove our own directory.
    }
  }
  await rm(held.lockDir, { recursive: true, force: true }).catch(() => undefined)
}

/**
 * Promote one run's harness into the library.
 *
 * Returns `{ promoted: false, reason }` for the expected refusals (a held lock, an existing entry, a failed
 * git command) after undoing whatever this call wrote. A bad `repoName` or `entryId` is a caller bug and
 * throws `ImproveError("LIBRARY_INVALID")`.
 */
export async function promoteToLibrary(input: PromoteInput): Promise<PromoteResult> {
  const repoName = assertSafeName(input.repoName, "repoName")
  const now = input.now ?? (() => new Date())
  const at = now()
  const entryId = assertSafeName(input.entryId ?? defaultEntryId(at, input.runId), "entryId")
  const ssotReal = await realpath(path.resolve(input.ssotRoot)).catch(() => path.resolve(input.ssotRoot))
  const libraryDir = path.join(ssotReal, "library")
  const repoLibraryDir = path.join(libraryDir, repoName)
  const entryDir = path.join(repoLibraryDir, entryId)
  const indexPath = path.join(repoLibraryDir, "index.md")
  const entryRel = path.posix.join("library", repoName, entryId)
  const indexRel = path.posix.join("library", repoName, "index.md")
  const refuse = (reason: string): PromoteResult => ({ promoted: false, entryId, entryDir, indexPath, reason })

  // A linked `library/` or `library/<repo>` would put the entry (and the rollback `rm`) outside the config.
  for (const directory of [libraryDir, repoLibraryDir]) {
    await mkdir(directory, { recursive: true })
    const info = await lstat(directory).catch(() => undefined)
    if (info?.isSymbolicLink() === true || info?.isDirectory() !== true) {
      return refuse(`${directory} is a symlink or not a directory; refusing to write through it`)
    }
  }
  const held = await acquireLock(libraryDir, input.runId, at)
  if (held === undefined) return refuse("another promotion holds library/.promotion.lock")

  try {
    const existing = await lstat(entryDir).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return undefined
      throw error
    })
    if (existing !== undefined) return refuse(`entry ${entryId} already exists`)
    const files = Object.keys(input.tree)
      .filter((relative) => isWriteBackPath(relative) && !isGeneratedPath(relative))
      .sort()
    const promotedTree: HarnessTree = {}
    for (const relative of files) promotedTree[relative] = input.tree[relative] ?? ""
    const treeDir = path.join(entryDir, "tree")
    // Defence in depth: a tree key is written only under `tree/`, even if `isWriteBackPath` ever widened.
    for (const relative of files) {
      const destination = path.resolve(treeDir, ...relative.split("/"))
      if (relative.includes("\\") || relative.includes("\0") || !destination.startsWith(`${treeDir}${path.sep}`)) {
        throw new ImproveError("LIBRARY_INVALID", `refusing to promote unsafe tree path ${JSON.stringify(relative)}`)
      }
    }
    const previousIndex = await readFile(indexPath, "utf8").catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return undefined
      throw error
    })

    try {
      await mkdir(treeDir, { recursive: true })
      for (const relative of files) {
        const destination = path.join(treeDir, ...relative.split("/"))
        await mkdir(path.dirname(destination), { recursive: true })
        await writeFile(destination, promotedTree[relative] ?? "", "utf8")
      }
      await writeFile(path.join(entryDir, EXPERIENCE_FILE), input.experienceBody, "utf8")
      const meta = {
        ...input.meta,
        repoName,
        entryId,
        runId: input.runId,
        promotedAt: at.toISOString(),
        files,
        treeSha: canonicalSha256(promotedTree),
      }
      // `meta.json` is always written, so a promotion with an empty tree still has something to commit.
      await writeFile(path.join(entryDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8")

      const row = `| ${tableCell(entryId)} | ${tableCell(input.runId)} | ${tableCell(at.toISOString())} | ${files.length} |`
      const indexBody =
        previousIndex === undefined
          ? [
              "# Library entries",
              "",
              "| entry | run | promoted at | files |",
              "| --- | --- | --- | --- |",
              row,
              "",
            ].join("\n")
          : `${previousIndex}${previousIndex.endsWith("\n") ? "" : "\n"}${row}\n`
      await writeFile(indexPath, indexBody, "utf8")

      const added = await execGit(ssotReal, ["add", "-f", "--", entryRel, indexRel])
      if (!added.ok) throw new Error(`git add failed: ${added.detail}`)
      // `--only` commits the named paths and nothing else, so anything the operator has staged stays put.
      const committed = await execGit(ssotReal, [
        "commit",
        "-q",
        "--only",
        "-m",
        `promote(${repoName}): ${entryId}`,
        "--",
        entryRel,
        indexRel,
      ])
      if (!committed.ok) throw new Error(`git commit failed: ${committed.detail}`)

      return { promoted: true, entryId, entryDir, indexPath }
    } catch (error) {
      await rm(entryDir, { recursive: true, force: true }).catch(() => undefined)
      if (previousIndex === undefined) {
        await rm(indexPath, { force: true }).catch(() => undefined)
      } else {
        await writeFile(indexPath, previousIndex, "utf8").catch(() => undefined)
      }
      // Unstage what `git add` staged. On an unborn HEAD `reset` cannot resolve HEAD, so drop the index
      // entries directly — otherwise the two now-missing paths stay staged forever.
      const reset = await execGit(ssotReal, ["reset", "-q", "--", entryRel, indexRel])
      if (!reset.ok) {
        await execGit(ssotReal, [
          "rm",
          "-q",
          "--cached",
          "-r",
          "--ignore-unmatch",
          "--",
          entryRel,
          indexRel,
        ])
      }
      return refuse(error instanceof Error ? error.message : String(error))
    }
  } finally {
    await releaseLock(held)
  }
}
