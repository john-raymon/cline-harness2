import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { describe, it } from "node:test"

import type { HarnessTree } from "../src/domain/schemas.ts"
import { disallowedMutations, runHarness } from "../src/run/harness.ts"
import { FIXTURE_SDK_VERSION } from "./support/evidence-fixture.ts"
import {
  configWith,
  fakeCapture,
  fakeSdk,
  oraclesWith,
  proposalBlock,
  runRoot,
  TREE,
} from "./support/harness-fixture.ts"

/**
 * Which edits a proposal may make.
 *
 * The loop may add, change and delete harness text inside a declared component — that is what write-back
 * can persist — and nothing else: generated files, tools, skills and undeclared paths are refused with the
 * path named, so the rejection says what to change rather than only that something was wrong.
 */

describe("disallowedMutations", () => {
  it("allows editing, adding and deleting harness text inside declared components", () => {
    const before: HarnessTree = {
      ".clinerules/core.md": "a\n",
      "systemprompt.md": "b\n",
    }
    const after: HarnessTree = {
      ".clinerules/core.md": "edited\n",
      ".clinerules/new.md": "new file\n",
      "LongTermMEMORY.md": "# memory\n",
    }

    assert.deepEqual(disallowedMutations(after, before), [])
    assert.deepEqual(
      disallowedMutations({ ".clinerules/core.md": "a\n" }, {
        ".clinerules/core.md": "a\n",
        "systemprompt.md": "b\n",
      }),
      [],
    )
  })

  it("refuses adding or deleting a path outside the write-back set", () => {
    assert.deepEqual(
      disallowedMutations(
        { ".clinerules/core.md": "a\n", "tools/new.md": "x\n" },
        { ".clinerules/core.md": "a\n" },
      ),
      ["+tools/new.md"],
    )
    assert.deepEqual(
      disallowedMutations({}, { ".clinerules/core.md": "a\n", "tools/read.md": "t\n" }),
      ["-tools/read.md"],
    )
  })

  it("refuses adding a rule file outside any declared component", () => {
    assert.deepEqual(
      disallowedMutations(
        { ".clinerules/new.md": "x\n" },
        {},
        [{ path: "systemprompt.md", kind: "file" }],
      ),
      ["+.clinerules/new.md"],
    )
  })

  it("always refuses the generated project-rules.md", () => {
    assert.deepEqual(
      disallowedMutations(
        { ".clinerules/project-rules.md": "changed\n" },
        { ".clinerules/project-rules.md": "original\n" },
      ),
      ["~.clinerules/project-rules.md"],
    )
    assert.deepEqual(
      disallowedMutations(
        {},
        { ".clinerules/core.md": "a\n", ".clinerules/project-rules.md": "p\n" },
      ),
      ["-.clinerules/project-rules.md"],
    )
  })

  it("refuses modifying a component write-back would never persist", () => {
    const before: HarnessTree = { "tools/read.md": "old\n", "systemprompt.md": "s\n" }
    assert.deepEqual(disallowedMutations({ ...before, "tools/read.md": "new\n" }, before), [
      "~tools/read.md",
    ])
  })

  it("refuses non-canonical keys that only look like harness text", () => {
    for (const key of [
      ".clinerules/./project-rules.md",
      ".clinerules//x.md",
      ".clinerules/../systemprompt.md",
      ".clinerules/",
      ".clinerules\\core.md",
    ]) {
      assert.deepEqual(
        disallowedMutations({ [key]: "x\n" }, {}),
        [`+${key}`],
        key,
      )
    }
  })

  it("accepts a component path written with a trailing slash", () => {
    assert.deepEqual(
      disallowedMutations({ ".clinerules/x.md": "x\n" }, {}, [
        { path: ".clinerules/", kind: "directory" },
      ]),
      [],
    )
  })

  it("ignores a key whose bytes did not change", () => {
    const before: HarnessTree = { "tools/read.md": "old\n", ".clinerules/core.md": "a\n" }
    assert.deepEqual(disallowedMutations({ ...before }, before), [])
  })
})

describe("runHarness add/delete improvements", () => {
  it("accepts a proposal that deletes one rule file and adds another, and writes both", async () => {
    const root = await runRoot()
    const repoDir = path.join(root, "repo")
    await mkdir(path.join(repoDir, ".clinerules"), { recursive: true })
    await writeFile(path.join(repoDir, ".clinerules/core.md"), "prefer small, cited edits\n", "utf8")
    await writeFile(
      path.join(repoDir, "systemprompt.md"),
      "you are working in a repository\n",
      "utf8",
    )

    const proposal = [
      proposalBlock(".clinerules/new.md", "cite the rule file\n"),
      proposalBlock(".clinerules/core.md", "DELETE"),
    ].join("\n")

    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-add-delete",
      writeBack: true,
      deps: {
        capture: fakeCapture(TREE),
        loadSdk: fakeSdk({ text: "the test passes now" }),
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        oracles: oraclesWith([proposal, "CHOICE: exec-2", "nothing to propose"]),
      },
    })

    assert.equal(result.acceptedImprovements, 1)
    assert.equal(result.selections.length, 1)
    assert.equal(result.selections[0]?.reverted, false)
    assert.equal(
      await readFile(path.join(repoDir, ".clinerules/new.md"), "utf8"),
      "cite the rule file\n",
    )
    await assert.rejects(readFile(path.join(repoDir, ".clinerules/core.md"), "utf8"), /ENOENT/)
    assert.deepEqual(
      result.writeBack?.deleted.map((file) => file.path),
      [".clinerules/core.md"],
    )
  })

  it("bootstraps a rule file when the repository had no .clinerules directory", async () => {
    const root = await runRoot()
    const repoDir = path.join(root, "bare")
    await mkdir(repoDir, { recursive: true })
    await writeFile(
      path.join(repoDir, "systemprompt.md"),
      "you are working in a repository\n",
      "utf8",
    )

    const result = await runHarness({
      config: configWith({ root }),
      repo: repoDir,
      task: "fix the failing test",
      runId: "run-add-first-rule",
      writeBack: true,
      deps: {
        capture: fakeCapture({ "systemprompt.md": "you are working in a repository\n" }),
        loadSdk: fakeSdk({ text: "the test passes now" }),
        installedSdkVersion: FIXTURE_SDK_VERSION,
        evidencePath: path.join(root, "spike-evidence.json"),
        oracles: oraclesWith([
          proposalBlock(".clinerules/first.md", "cite the rule file\n"),
          "CHOICE: exec-2",
          "nothing to propose",
        ]),
      },
    })

    assert.equal(result.acceptedImprovements, 1)
    assert.equal(
      await readFile(path.join(repoDir, ".clinerules/first.md"), "utf8"),
      "cite the rule file\n",
    )
  })
})
