import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { DEFAULT_COMPONENTS, componentsOfTree, componentPresentInTree } from "../src/baseline/components.ts"
import { manifestShaOf } from "../src/baseline/fingerprint.ts"
import type { HarnessTree } from "../src/domain/schemas.ts"
import { rebaseBaseline } from "../src/run/harness.ts"
import { harnessBaseline } from "./support/baseline-fixture.ts"

/**
 * Re-basing a baseline onto a tree whose key set moved.
 *
 * A baseline says two things about a repository: the bytes of the harness (`treeSha`) and which
 * components were there (`manifestSha`). An improvement that adds or deletes a file changes both, so a
 * rebase that only re-hashes the tree would leave a stale claim about presence behind.
 */

const COMPONENTS = DEFAULT_COMPONENTS.filter((component) => component.id !== "skills")

const TREE: HarnessTree = {
  ".clinerules/core.md": "prefer small, cited edits\n",
  "systemprompt.md": "you are working in a repository\n",
}

function baselineFor(tree: HarnessTree): ReturnType<typeof harnessBaseline> {
  // The fixture starts with an empty manifest, so seed it the way capture would.
  const seeded = harnessBaseline(tree)
  return rebaseBaseline(seeded, tree, COMPONENTS)
}

describe("rebaseBaseline", () => {
  it("leaves the manifest alone when no key moved", () => {
    const previous = harnessBaseline(TREE)
    const edited = rebaseBaseline(previous, { ...TREE, "systemprompt.md": "be brief\n" }, COMPONENTS)

    assert.equal(edited.fingerprint.manifestSha, previous.fingerprint.manifestSha)
    assert.notEqual(edited.fingerprint.treeSha, previous.fingerprint.treeSha)
    assert.notEqual(edited.baselineSha, previous.baselineSha)
  })

  it("flips a component to absent when its last file is deleted", () => {
    const previous = baselineFor(TREE)
    assert.equal(
      componentsOfTree(TREE, COMPONENTS).find((entry) => entry.id === "instructions")?.present,
      true,
    )

    const { "systemprompt.md": _gone, ...withoutInstructions } = TREE
    const rebased = rebaseBaseline(previous, withoutInstructions, COMPONENTS)

    assert.equal(
      rebased.fingerprint.manifestSha,
      manifestShaOf(componentsOfTree(withoutInstructions, COMPONENTS)),
    )
    const entry = componentsOfTree(withoutInstructions, COMPONENTS).find(
      (component) => component.id === "instructions",
    )
    assert.equal(entry?.present, false)
    assert.notEqual(rebased.fingerprint.manifestSha, previous.fingerprint.manifestSha)
  })

  it("flips a directory component to present when its first file appears", () => {
    const rulesOnly: HarnessTree = { "systemprompt.md": "be brief\n" }
    const previous = rebaseBaseline(harnessBaseline(rulesOnly), rulesOnly, COMPONENTS)
    assert.equal(componentPresentInTree(rulesOnly, COMPONENTS[0] ?? DEFAULT_COMPONENTS[0]!), false)

    const withRule = { ...rulesOnly, ".clinerules/core.md": "prefer small edits\n" }
    const rebased = rebaseBaseline(previous, withRule, COMPONENTS)

    assert.equal(
      rebased.fingerprint.manifestSha,
      manifestShaOf(componentsOfTree(withRule, COMPONENTS)),
    )
    assert.notEqual(rebased.fingerprint.manifestSha, previous.fingerprint.manifestSha)
  })

  it("notices a key swap that keeps the count equal", () => {
    const previous = baselineFor(TREE)
    const swapped: HarnessTree = {
      ".clinerules/core.md": "prefer small, cited edits\n",
      "LongTermMEMORY.md": "# memory\n",
    }

    const rebased = rebaseBaseline(previous, swapped, COMPONENTS)

    assert.equal(
      rebased.fingerprint.manifestSha,
      manifestShaOf(componentsOfTree(swapped, COMPONENTS)),
    )
    assert.notEqual(rebased.fingerprint.manifestSha, previous.fingerprint.manifestSha)
  })

  it("is deterministic and keeps the baseline's other fingerprint fields", () => {
    const previous = baselineFor(TREE)
    const withMemory = { ...TREE, "LongTermMEMORY.md": "# memory\n" }

    const first = rebaseBaseline(previous, withMemory, COMPONENTS)
    const second = rebaseBaseline(previous, withMemory, COMPONENTS)

    assert.equal(first.baselineSha, second.baselineSha)
    assert.deepEqual(first.fingerprint, second.fingerprint)
    assert.equal(first.fingerprint.baseSha, previous.fingerprint.baseSha)
    assert.equal(first.fingerprint.ssotRulesHash, previous.fingerprint.ssotRulesHash)
    assert.equal(first.fingerprint.dependencyLockHash, previous.fingerprint.dependencyLockHash)
  })
})
