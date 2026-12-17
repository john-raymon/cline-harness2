import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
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
 * Only a harness the Selector validated reaches the repository.
 *
 * An accepted proposal is provisional until the next execution is compared with the one it replaced:
 * write-back persists the validated tree, while `<runDir>/tree` still records the tree the run ended with.
 */

/** A loader whose first `okCount` sessions work and every later one fails to start. */
function flakySdk(okCount: number): () => Promise<Awaited<ReturnType<ReturnType<typeof fakeSdk>>>> {
  const ok = fakeSdk()
  const bad = fakeSdk({ startError: new Error("provider returned 502") })
  let calls = 0
  return async () => {
    calls += 1
    return await (calls <= okCount ? ok : bad)()
  }
}

async function repoWithHarness(root: string): Promise<string> {
  const repoDir = path.join(root, "repo")
  await mkdir(path.join(repoDir, ".clinerules"), { recursive: true })
  await writeFile(path.join(repoDir, ".clinerules/core.md"), TREE[".clinerules/core.md"] ?? "", "utf8")
  await writeFile(path.join(repoDir, "systemprompt.md"), TREE["systemprompt.md"] ?? "", "utf8")
  return repoDir
}

describe("validated tree write-back", () => {
  it("writes the validated tree once the Selector keeps the improvement", async () => {
    const root = await runRoot()
    const repoDir = await repoWithHarness(root)
    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-validated",
      writeBack: true,
      deps: {
        capture: fakeCapture(TREE),
        loadSdk: flakySdk(10),
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        oracles: oraclesWith([
          proposalEditing("first kept edit"),
          "CHOICE: exec-2",
          "nothing to propose",
        ]),
      },
    })

    assert.equal(result.acceptedImprovements, 1)
    assert.deepEqual(result.contrasts, [{ improvementId: "imp-1", chosen: "exec-2" }])
    assert.equal(
      await readFile(path.join(repoDir, ".clinerules/core.md"), "utf8"),
      "prefer small, cited edits\nfirst kept edit\n",
    )
    assert.equal(result.writeBack?.changed, true)
  })

  it("never writes an improvement nobody validated", async () => {
    const root = await runRoot()
    const repoDir = await repoWithHarness(root)
    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-unvalidated",
      writeBack: true,
      deps: {
        capture: fakeCapture(TREE),
        loadSdk: flakySdk(1),
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        oracles: oraclesWith([proposalEditing("first edit")]),
      },
    })

    assert.equal(result.acceptedImprovements, 1)
    assert.deepEqual(result.contrasts, [], "no comparison happened, so nothing is validated")
    assert.equal(result.writeBack?.changed, false)
    assert.equal(
      await readFile(path.join(repoDir, ".clinerules/core.md"), "utf8"),
      "prefer small, cited edits\n",
      "the repository keeps the captured harness",
    )
    const runTree = await readFile(
      path.join(result.runDir, "tree", ".clinerules", "core.md"),
      "utf8",
    )
    assert.match(runTree, /first edit/, "the run directory still records what the run ended with")
  })

  it("does not validate an improvement the Selector refused to compare", async () => {
    const root = await runRoot()
    const repoDir = await repoWithHarness(root)
    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-selector-refused",
      writeBack: true,
      deps: {
        capture: fakeCapture(TREE),
        loadSdk: flakySdk(10),
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        oracles: oraclesWith([
          proposalEditing("refused edit"),
          "CHOICE: candidate-that-does-not-exist",
          "nothing to propose",
        ]),
      },
    })

    assert.equal(result.acceptedImprovements, 1)
    assert.deepEqual(result.contrasts, [])
    assert.equal(result.selections[0]?.chosen, null)
    assert.equal(result.selections[0]?.reverted, false)
    assert.equal(
      await readFile(path.join(repoDir, ".clinerules/core.md"), "utf8"),
      "prefer small, cited edits\n",
      "a refusal is not a validation, so nothing reaches the repository",
    )
    const runTree = await readFile(
      path.join(result.runDir, "tree", ".clinerules", "core.md"),
      "utf8",
    )
    assert.match(runTree, /refused edit/)
  })

  it("writes the last validated harness when a later improvement is still pending", async () => {
    const root = await runRoot()
    const repoDir = await repoWithHarness(root)
    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-pending-trailing",
      writeBack: true,
      deps: {
        capture: fakeCapture(TREE),
        loadSdk: flakySdk(2),
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        oracles: oraclesWith([
          proposalEditing("first edit"),
          "CHOICE: exec-2",
          proposalEditing("second edit"),
        ]),
      },
    })

    assert.equal(result.acceptedImprovements, 2)
    assert.deepEqual(result.contrasts, [{ improvementId: "imp-1", chosen: "exec-2" }])
    assert.equal(
      await readFile(path.join(repoDir, ".clinerules/core.md"), "utf8"),
      "prefer small, cited edits\nfirst edit\n",
      "only the validated first improvement reached the repository",
    )
    const runTree = await readFile(
      path.join(result.runDir, "tree", ".clinerules", "core.md"),
      "utf8",
    )
    assert.match(runTree, /second edit/)
  })
})
