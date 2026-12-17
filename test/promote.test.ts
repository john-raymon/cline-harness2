import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, it } from "node:test"

import { LOCK_DIRECTORY, promoteToLibrary } from "../src/improve/promote.ts"

/**
 * Promoting a run's harness into the operator's library.
 *
 * The gates: only write-back text lands in `tree/`, the entry and `index.md` are one commit that leaves
 * anything pre-staged alone, a failed commit leaves no entry and no index change behind, and the lock
 * stops a second promotion without ever blocking on a stale one.
 */

const scratchRoots: string[] = []

afterEach(async () => {
  for (const root of scratchRoots.splice(0)) await rm(root, { recursive: true, force: true })
})

function git(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      },
      (error, stdout, stderr) => (error === null ? resolve(stdout) : reject(new Error(stderr || String(error)))),
    )
  })
}

async function ssotRepo(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "harness2-promote-"))
  scratchRoots.push(root)
  await git(root, ["init", "-q"])
  await git(root, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(root, "README.md"), "# config\n", "utf8")
  await git(root, ["add", "-f", "README.md"])
  await git(root, ["commit", "-q", "-m", "init"])
  return root
}

const NOW = new Date("2026-12-17T00:00:00Z")

describe("promoteToLibrary", () => {
  it("writes the entry, the index row and one commit of only that entry", async () => {
    const ssot = await ssotRepo()
    const result = await promoteToLibrary({
      ssotRoot: ssot,
      repoName: "demo",
      runId: "run-1",
      entryId: "20261217T000000Z-run-1",
      tree: {
        ".clinerules/core.md": "prefer small edits\n",
        "systemprompt.md": "be brief\n",
        "tools/read.md": "not promoted\n",
      },
      experienceBody: "# Experience\n",
      now: () => NOW,
    })

    assert.equal(result.promoted, true)
    assert.equal(
      await readFile(path.join(result.entryDir, "tree/.clinerules/core.md"), "utf8"),
      "prefer small edits\n",
    )
    assert.equal(await readFile(path.join(result.entryDir, "tree/systemprompt.md"), "utf8"), "be brief\n")
    await assert.rejects(readFile(path.join(result.entryDir, "tree/tools/read.md"), "utf8"), /ENOENT/)
    assert.equal(await readFile(path.join(result.entryDir, "EXPERIENCE.md"), "utf8"), "# Experience\n")

    const meta = JSON.parse(await readFile(path.join(result.entryDir, "meta.json"), "utf8")) as {
      files: string[]
      runId: string
    }
    assert.deepEqual(meta.files, [".clinerules/core.md", "systemprompt.md"])
    assert.equal(meta.runId, "run-1")

    const index = await readFile(result.indexPath, "utf8")
    assert.ok(index.includes("| 20261217T000000Z-run-1 | run-1 | 2026-12-17T00:00:00.000Z | 2 |"))

    const committed = await git(ssot, ["show", "--name-only", "--pretty=format:", "HEAD"])
    assert.ok(committed.includes("library/demo/20261217T000000Z-run-1/meta.json"))
    assert.ok(committed.includes("library/demo/20261217T000000Z-run-1/tree/.clinerules/core.md"))
    assert.equal((await git(ssot, ["status", "--short"])).trim(), "")
    await assert.rejects(stat(path.join(ssot, "library", LOCK_DIRECTORY)), /ENOENT/)
  })

  it("still commits something when the promoted tree is empty", async () => {
    const ssot = await ssotRepo()
    const result = await promoteToLibrary({
      ssotRoot: ssot,
      repoName: "demo",
      runId: "run-empty",
      entryId: "20261217T000001Z-empty",
      tree: {},
      experienceBody: "# Experience\n",
      now: () => NOW,
    })

    assert.equal(result.promoted, true)
    const committed = await git(ssot, ["show", "--name-only", "--pretty=format:", "HEAD"])
    assert.ok(committed.includes("library/demo/20261217T000001Z-empty/meta.json"))
    assert.ok(committed.includes("library/demo/20261217T000001Z-empty/EXPERIENCE.md"))
  })

  it("leaves an unrelated pre-staged file staged and uncommitted", async () => {
    const ssot = await ssotRepo()
    await writeFile(path.join(ssot, "notes.md"), "operator notes\n", "utf8")
    await git(ssot, ["add", "notes.md"])

    const result = await promoteToLibrary({
      ssotRoot: ssot,
      repoName: "demo",
      runId: "run-staged",
      entryId: "20261217T000002Z-staged",
      tree: { "systemprompt.md": "be brief\n" },
      experienceBody: "# Experience\n",
      now: () => NOW,
    })

    assert.equal(result.promoted, true)
    const committed = await git(ssot, ["show", "--name-only", "--pretty=format:", "HEAD"])
    assert.equal(committed.includes("notes.md"), false)
    assert.match(await git(ssot, ["status", "--short"]), /^A\s+notes\.md$/m)
  })

  it("escapes a pipe and a newline in the index row", async () => {
    const ssot = await ssotRepo()
    const result = await promoteToLibrary({
      ssotRoot: ssot,
      repoName: "demo",
      runId: "run|with\nnewline",
      entryId: "20261217T000003Z-esc",
      tree: {},
      experienceBody: "# Experience\n",
      now: () => NOW,
    })

    assert.equal(result.promoted, true)
    const rows = (await readFile(result.indexPath, "utf8"))
      .split("\n")
      .filter((line) => line.startsWith("| 20261217T000003Z-esc"))
    assert.equal(rows.length, 1)
    assert.ok(rows[0]?.includes("run\\|with newline"))
  })

  it("rolls the entry and the index back when the commit fails", async () => {
    const ssot = await ssotRepo()
    const first = await promoteToLibrary({
      ssotRoot: ssot,
      repoName: "demo",
      runId: "run-first",
      entryId: "20261217T000004Z-first",
      tree: { "systemprompt.md": "be brief\n" },
      experienceBody: "# Experience\n",
      now: () => NOW,
    })
    assert.equal(first.promoted, true)
    const indexBefore = await readFile(first.indexPath, "utf8")

    const hook = path.join(ssot, ".git/hooks/pre-commit")
    await writeFile(hook, "#!/bin/sh\nexit 1\n", "utf8")
    await chmod(hook, 0o755)

    const failed = await promoteToLibrary({
      ssotRoot: ssot,
      repoName: "demo",
      runId: "run-second",
      entryId: "20261217T000005Z-second",
      tree: { "systemprompt.md": "be even briefer\n" },
      experienceBody: "# Experience\n",
      now: () => NOW,
    })

    assert.equal(failed.promoted, false)
    assert.match(failed.reason ?? "", /git commit failed/)
    await assert.rejects(stat(failed.entryDir), /ENOENT/)
    assert.equal(await readFile(failed.indexPath, "utf8"), indexBefore)
    assert.equal((await git(ssot, ["status", "--short"])).trim(), "")
  })

  it("rolls back cleanly when the first promotion fails on an unborn HEAD", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "harness2-promote-"))
    scratchRoots.push(root)
    await git(root, ["init", "-q"])
    await git(root, ["config", "commit.gpgsign", "false"])
    const hook = path.join(root, ".git/hooks/pre-commit")
    await writeFile(hook, "#!/bin/sh\nexit 2\n", "utf8")
    await chmod(hook, 0o755)

    const result = await promoteToLibrary({
      ssotRoot: root,
      repoName: "demo",
      runId: "run-first-ever",
      entryId: "20261217T000008Z-unborn",
      tree: { "systemprompt.md": "be brief\n" },
      experienceBody: "# Experience\n",
      now: () => NOW,
    })

    assert.equal(result.promoted, false)
    await assert.rejects(stat(result.entryDir), /ENOENT/)
    await assert.rejects(stat(result.indexPath), /ENOENT/)
    assert.equal(
      (await git(root, ["status", "--short"])).trim(),
      "",
      "nothing left staged in an unborn index",
    )
  })

  it("breaks a stale lock but respects a live one", async () => {
    const ssot = await ssotRepo()
    const lockDir = path.join(ssot, "library", LOCK_DIRECTORY)
    await mkdir(lockDir, { recursive: true })
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        pid: 1,
        runId: "old",
        createdAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000).toISOString(),
      }),
      "utf8",
    )

    const recovered = await promoteToLibrary({
      ssotRoot: ssot,
      repoName: "demo",
      runId: "run-recovered",
      entryId: "20261217T000006Z-stale",
      tree: {},
      experienceBody: "# Experience\n",
      now: () => NOW,
    })
    assert.equal(recovered.promoted, true)

    await mkdir(lockDir, { recursive: true })
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ pid: 1, runId: "live", createdAt: NOW.toISOString() }),
      "utf8",
    )
    const blocked = await promoteToLibrary({
      ssotRoot: ssot,
      repoName: "demo",
      runId: "run-blocked",
      entryId: "20261217T000007Z-blocked",
      tree: {},
      experienceBody: "# Experience\n",
      now: () => NOW,
    })

    assert.equal(blocked.promoted, false)
    assert.match(blocked.reason ?? "", /promotion\.lock/)
    await rm(lockDir, { recursive: true, force: true })
  })
})
