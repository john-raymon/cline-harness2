import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, it } from "node:test"

import { runHarness } from "../src/run/harness.ts"
import { FIXTURE_SDK_VERSION } from "./support/evidence-fixture.ts"
import {
  configWith,
  fakeCapture,
  fakeSdk,
  oraclesWith,
  proposalEditing,
  runRoot,
  TREE,
} from "./support/harness-fixture.ts"

/**
 * Promotion is gated on the contrast.
 *
 * A run reaches the operator's library only when it completed, a Selector kept at least one improvement,
 * and write-back is on. Every other case lands in `<runDir>/promotion.json` as a skip with a reason, and
 * the config repository is never touched.
 */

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
      (error, stdout, stderr) =>
        error === null ? resolve(stdout) : reject(new Error(stderr || String(error))),
    )
  })
}

async function preparedWorkspace(): Promise<{ root: string; repoDir: string; ssot: string }> {
  const root = await runRoot()
  const repoDir = path.join(root, "demo")
  const ssot = path.join(root, "cline-config")
  await mkdir(path.join(repoDir, ".clinerules"), { recursive: true })
  await writeFile(path.join(repoDir, ".clinerules/core.md"), TREE[".clinerules/core.md"] ?? "", "utf8")
  await writeFile(path.join(repoDir, "systemprompt.md"), TREE["systemprompt.md"] ?? "", "utf8")
  await mkdir(ssot, { recursive: true })
  await git(ssot, ["init", "-q"])
  await git(ssot, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(ssot, "README.md"), "# config\n", "utf8")
  await git(ssot, ["add", "-f", "README.md"])
  await git(ssot, ["commit", "-q", "-m", "init"])
  return { root, repoDir, ssot }
}

/** Every cycle is kept, so the run completes with three validated improvements. */
const KEPT_SCRIPT = [
  proposalEditing("edit one"),
  "CHOICE: exec-2",
  proposalEditing("edit two"),
  "CHOICE: exec-3",
  proposalEditing("edit three"),
  "CHOICE: exec-4",
]

describe("runHarness promotion gate", () => {
  it("promotes the validated harness when the run completed with a kept improvement", async () => {
    const { root, repoDir, ssot } = await preparedWorkspace()
    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-promote",
      writeBack: true,
      deps: {
        capture: fakeCapture(TREE),
        loadSdk: fakeSdk({ text: "the test passes now" }),
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        oracles: oraclesWith(KEPT_SCRIPT),
      },
    })

    assert.equal(result.outcome, "completed")
    assert.equal(result.contrasts.length, 3)
    assert.equal(result.promotion.promoted, true)
    assert.ok(result.promotion.entryId !== undefined)
    assert.equal(
      await readFile(path.join(result.promotion.entryDir ?? "", "tree/.clinerules/core.md"), "utf8"),
      "prefer small, cited edits\nedit three\n",
    )
    assert.equal(
      await readFile(path.join(result.promotion.entryDir ?? "", "EXPERIENCE.md"), "utf8"),
      await readFile(path.join(result.runDir, "EXPERIENCE.md"), "utf8"),
    )
    const recorded = JSON.parse(await readFile(path.join(result.runDir, "promotion.json"), "utf8")) as {
      promoted: boolean
      entryId: string
    }
    assert.equal(recorded.promoted, true)
    assert.equal(recorded.entryId, result.promotion.entryId)
    assert.match(await git(ssot, ["log", "-1", "--pretty=%s"]), /promote\(demo\):/)
  })

  it("skips promotion when the run completed without a kept validation", async () => {
    const { root, repoDir, ssot } = await preparedWorkspace()
    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-no-kept",
      writeBack: true,
      deps: {
        capture: fakeCapture(TREE),
        loadSdk: fakeSdk({ text: "the test passes now" }),
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        // Each Selector picks the incumbent: every improvement is reverted.
        oracles: oraclesWith([
          proposalEditing("edit one"),
          "CHOICE: exec-1",
          proposalEditing("edit two"),
          "CHOICE: exec-2",
          proposalEditing("edit three"),
          "CHOICE: exec-3",
        ]),
      },
    })

    assert.equal(result.outcome, "completed")
    assert.equal(result.contrasts.length, 0)
    assert.equal(result.promotion.promoted, false)
    assert.equal(result.promotion.reason, "no-validated-improvement")
    await assert.rejects(stat(path.join(ssot, "library")), /ENOENT/)
    const recorded = JSON.parse(await readFile(path.join(result.runDir, "promotion.json"), "utf8")) as {
      reason: string
    }
    assert.equal(recorded.reason, "no-validated-improvement")
  })

  it("skips promotion when write-back is disabled", async () => {
    const { root, repoDir, ssot } = await preparedWorkspace()
    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-no-writeback",
      writeBack: false,
      deps: {
        capture: fakeCapture(TREE),
        loadSdk: fakeSdk({ text: "the test passes now" }),
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        oracles: oraclesWith(KEPT_SCRIPT),
      },
    })

    assert.equal(result.outcome, "completed")
    assert.equal(result.contrasts.length, 3)
    assert.equal(result.promotion.promoted, false)
    assert.match(result.promotion.reason ?? "", /write-back/)
    await assert.rejects(stat(path.join(ssot, "library")), /ENOENT/)
  })

  it("records a refused promotion without entry fields", async () => {
    const { root, repoDir } = await preparedWorkspace()
    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-refused-promotion",
      writeBack: true,
      deps: {
        capture: fakeCapture(TREE),
        loadSdk: fakeSdk({ text: "the test passes now" }),
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        promoteLibrary: async (input) => ({
          promoted: false,
          reason: "the lock is held",
          entryId: "never-created",
          entryDir: path.join(input.ssotRoot, "library", input.repoName, "never-created"),
          indexPath: path.join(input.ssotRoot, "library", input.repoName, "index.md"),
        }),
        oracles: oraclesWith(KEPT_SCRIPT),
      },
    })

    assert.deepEqual(result.promotion, { promoted: false, reason: "the lock is held" })
    const recorded = JSON.parse(await readFile(path.join(result.runDir, "promotion.json"), "utf8"))
    assert.deepEqual(recorded, { promoted: false, reason: "the lock is held" })
  })

  it("skips promotion when the run failed", async () => {
    const { root, repoDir, ssot } = await preparedWorkspace()
    const ok = fakeSdk()
    const bad = fakeSdk({ startError: new Error("provider returned 502") })
    let calls = 0
    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-failed",
      writeBack: true,
      deps: {
        capture: fakeCapture(TREE),
        loadSdk: async () => {
          calls += 1
          return await (calls === 1 ? ok : bad)()
        },
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        oracles: oraclesWith([proposalEditing("edit one")]),
      },
    })

    assert.equal(result.outcome, "failed")
    assert.equal(result.promotion.promoted, false)
    assert.match(result.promotion.reason ?? "", /outcome was failed/)
    await assert.rejects(stat(path.join(ssot, "library")), /ENOENT/)
  })
})
