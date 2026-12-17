import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, it } from "node:test"

import { ResetError, resetWorkingTreeToBase } from "../src/run/reset.ts"

/**
 * Resetting a repository's harness to the clean base.
 *
 * The gates: a missing base is a recorded no-op, base files overwrite untracked working-copy drift,
 * untracked extras are deleted (with empty directories pruned) while tracked files are never touched,
 * symlinks are handled without following them, and what was overwritten is snapshotted first.
 */

const scratchRoots: string[] = []

async function scratch(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "harness2-reset-"))
  scratchRoots.push(root)
  return root
}

afterEach(async () => {
  for (const root of scratchRoots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function put(root: string, relative: string, body: string): Promise<void> {
  const absolute = path.join(root, relative)
  await mkdir(path.dirname(absolute), { recursive: true })
  await writeFile(absolute, body, "utf8")
}

function runGit(cwd: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd }, (error) => (error === null ? resolve() : reject(error)))
  })
}

async function workspace(): Promise<{ ssot: string; repo: string; runDir: string }> {
  const parent = await scratch()
  return {
    ssot: path.join(parent, "cline-config"),
    repo: path.join(parent, "demo"),
    runDir: path.join(parent, "run"),
  }
}

describe("resetWorkingTreeToBase", () => {
  it("leaves the working tree alone when the config has no base for the repo", async () => {
    const { ssot, repo, runDir } = await workspace()
    await put(repo, ".clinerules/core.md", "working copy\n")
    await mkdir(ssot, { recursive: true })

    const result = await resetWorkingTreeToBase({ repo, ssotRoot: ssot, runDir })

    assert.equal(result.policy, "working-tree")
    assert.equal(result.baseDir, null)
    assert.equal(result.changed, false)
    assert.equal(result.snapshotDir, null)
    assert.equal(await readFile(path.join(repo, ".clinerules/core.md"), "utf8"), "working copy\n")
  })

  it("restores base files, deletes untracked extras and prunes empty directories", async () => {
    const { ssot, repo, runDir } = await workspace()
    await put(ssot, "base/demo/.clinerules/core.md", "base rule\n")
    await put(ssot, "base/demo/LongTermMEMORY.md", "base memory\n")
    await put(repo, ".clinerules/core.md", "drifted\n")
    await put(repo, ".clinerules/extra.md", "extra\n")
    await put(repo, ".clinerules/nested/deep.md", "deep\n")
    await put(repo, ".clinerules/project-rules.md", "AUTO-GENERATED\n")

    const result = await resetWorkingTreeToBase({ repo, ssotRoot: ssot, runDir })

    assert.equal(result.policy, "base")
    assert.deepEqual(result.restored, [".clinerules/core.md", "LongTermMEMORY.md"])
    assert.deepEqual(result.deleted, [
      ".clinerules/extra.md",
      ".clinerules/nested/deep.md",
    ])
    assert.equal(result.changed, true)
    assert.equal(await readFile(path.join(repo, ".clinerules/core.md"), "utf8"), "base rule\n")
    assert.equal(await readFile(path.join(repo, "LongTermMEMORY.md"), "utf8"), "base memory\n")
    await assert.rejects(readFile(path.join(repo, ".clinerules/extra.md"), "utf8"), /ENOENT/)
    await assert.rejects(stat(path.join(repo, ".clinerules/nested")), /ENOENT/)
    assert.equal(
      await readFile(path.join(repo, ".clinerules/project-rules.md"), "utf8"),
      "AUTO-GENERATED\n",
      "the generated copy is neither restored nor deleted",
    )

    const snapshotDir = path.join(runDir, "pre-reset")
    assert.equal(result.snapshotDir, snapshotDir)
    assert.equal(await readFile(path.join(snapshotDir, ".clinerules/core.md"), "utf8"), "drifted\n")
    assert.equal(await readFile(path.join(snapshotDir, ".clinerules/extra.md"), "utf8"), "extra\n")
  })

  it("never touches a git-tracked harness file", async () => {
    const { ssot, repo, runDir } = await workspace()
    await put(ssot, "base/demo/.clinerules/core.md", "base rule\n")
    await put(repo, ".clinerules/core.md", "tracked edit\n")
    await runGit(repo, ["init", "-q"])
    // `-f`: the operator's global excludes typically ignore harness files, and the test needs a tracked one.
    await runGit(repo, ["add", "-f", ".clinerules/core.md"])

    const result = await resetWorkingTreeToBase({ repo, ssotRoot: ssot, runDir })

    assert.deepEqual(result.restored, [])
    assert.equal(result.changed, false)
    assert.match(
      result.skipped.map((skip) => `${skip.path}: ${skip.reason}`).join("\n"),
      /\.clinerules\/core\.md: tracked by git/,
    )
    assert.equal(await readFile(path.join(repo, ".clinerules/core.md"), "utf8"), "tracked edit\n")
  })

  it("skips a symlinked file in the base instead of restoring through it", async () => {
    const { ssot, repo, runDir } = await workspace()
    const outside = await scratch()
    await put(outside, "canonical.md", "canonical rule\n")
    await mkdir(path.join(ssot, "base/demo/.clinerules"), { recursive: true })
    await symlink(
      path.join(outside, "canonical.md"),
      path.join(ssot, "base/demo/.clinerules/core.md"),
    )
    await mkdir(repo, { recursive: true })

    const result = await resetWorkingTreeToBase({ repo, ssotRoot: ssot, runDir })

    assert.deepEqual(result.restored, [])
    assert.match(
      result.skipped.map((skip) => skip.reason).join("\n"),
      /symlinked in the base/,
    )
    await assert.rejects(readFile(path.join(repo, ".clinerules/core.md"), "utf8"), /ENOENT/)
  })

  it("replaces a symlinked file in the repository without touching its target", async () => {
    const { ssot, repo, runDir } = await workspace()
    const outside = await scratch()
    await put(outside, "secret.md", "outside secret\n")
    await put(ssot, "base/demo/.clinerules/core.md", "base rule\n")
    await mkdir(path.join(repo, ".clinerules"), { recursive: true })
    await symlink(path.join(outside, "secret.md"), path.join(repo, ".clinerules/core.md"))

    const result = await resetWorkingTreeToBase({ repo, ssotRoot: ssot, runDir })

    assert.deepEqual(result.restored, [".clinerules/core.md"])
    const leaf = await lstat(path.join(repo, ".clinerules/core.md"))
    assert.equal(leaf.isFile(), true)
    assert.equal(leaf.isSymbolicLink(), false)
    assert.equal(
      await readFile(path.join(outside, "secret.md"), "utf8"),
      "outside secret\n",
      "the link's target is not touched",
    )
    assert.match(
      await readFile(path.join(runDir, "pre-reset/.clinerules/core.md"), "utf8"),
      /symlink ->/,
    )
  })

  it("refuses to restore through a symlinked parent directory inside the repository", async () => {
    const { ssot, repo, runDir } = await workspace()
    const outside = await scratch()
    await put(outside, "core.md", "outside\n")
    await put(ssot, "base/demo/.clinerules/core.md", "base rule\n")
    await mkdir(repo, { recursive: true })
    await symlink(outside, path.join(repo, ".clinerules"))

    const result = await resetWorkingTreeToBase({ repo, ssotRoot: ssot, runDir })

    assert.deepEqual(result.restored, [])
    assert.match(
      result.skipped.map((skip) => skip.reason).join("\n"),
      /symlinked or non-directory parent/,
    )
    assert.equal(await readFile(path.join(outside, "core.md"), "utf8"), "outside\n")
  })

  it("refuses a repository and config root that overlap", async () => {
    const parent = await scratch()
    const repo = path.join(parent, "demo")
    await mkdir(repo, { recursive: true })
    const runDir = path.join(parent, "run")

    await assert.rejects(
      resetWorkingTreeToBase({ repo, ssotRoot: repo, runDir }),
      (error: unknown) => error instanceof ResetError && error.code === "OVERLAP",
    )
    await assert.rejects(
      resetWorkingTreeToBase({ repo, ssotRoot: path.join(repo, "cline-config"), runDir }),
      (error: unknown) => error instanceof ResetError && error.code === "OVERLAP",
    )
  })

  it("is idempotent: a second reset finds nothing left to change", async () => {
    const { ssot, repo, runDir } = await workspace()
    await put(ssot, "base/demo/.clinerules/core.md", "base rule\n")
    await put(repo, ".clinerules/core.md", "drifted\n")

    const first = await resetWorkingTreeToBase({ repo, ssotRoot: ssot, runDir })
    const second = await resetWorkingTreeToBase({ repo, ssotRoot: ssot, runDir })

    assert.equal(first.changed, true)
    assert.equal(second.changed, false)
    assert.deepEqual(second.restored, [])
    assert.deepEqual(second.deleted, [])
    assert.equal(second.snapshotDir, null)
  })
})
