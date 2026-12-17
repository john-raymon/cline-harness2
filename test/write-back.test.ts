import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"

import { DEFAULT_COMPONENTS } from "../src/baseline/components.ts"
import { LESSON_LIBRARY_PATH } from "../src/improve/library.ts"
import { isWriteBackPath, writeBackHarness } from "../src/run/write-back.ts"

/**
 * Writing an improved harness back into a repository.
 *
 * The gate is "the improvement lands where the next session will read it, and nowhere else". That means four
 * things at once: a changed file is written, an unchanged one is left alone, a symlinked rules file is written
 * *through* the link into the config repository, and a link that points outside the workspace is refused.
 */

async function repo(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "harness2-wb-"))
}

describe("writeBackHarness", () => {
  it("updates a changed file and creates the lesson library, leaving the rest alone", async () => {
    const dir = await repo()
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await writeFile(path.join(dir, ".clinerules/core.md"), "old rule\n", "utf8")
    await writeFile(path.join(dir, "systemprompt.md"), "same\n", "utf8")

    const result = await writeBackHarness({
      repo: dir,
      captured: {
        ".clinerules/core.md": "old rule\n",
        "systemprompt.md": "same\n",
        "tools/read.md": "a tool\n",
      },
      final: {
        ".clinerules/core.md": "new rule\n",
        "systemprompt.md": "same\n",
        "tools/read.md": "a tool\n",
        "LongTermMEMORY.md": "# Long-term memory\n",
      },
    })

    assert.deepEqual(
      result.written.map((file) => [file.path, file.kind]),
      [
        [".clinerules/core.md", "updated"],
        ["LongTermMEMORY.md", "created"],
      ],
    )
    assert.deepEqual(result.unchanged, ["systemprompt.md"])
    assert.deepEqual(
      result.skipped.map((skip) => skip.path),
      ["tools/read.md"],
      "a tool description is not harness text this module writes",
    )
    assert.equal(await readFile(path.join(dir, ".clinerules/core.md"), "utf8"), "new rule\n")
    assert.equal(await readFile(path.join(dir, "LongTermMEMORY.md"), "utf8"), "# Long-term memory\n")
  })

  it("never writes the generated project-rules.md that sync-rules.mjs owns", async () => {
    const dir = await repo()
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await writeFile(path.join(dir, ".clinerules/project-rules.md"), "AUTO-GENERATED: from folder\n", "utf8")
    await writeFile(path.join(dir, ".clinerules/core.md"), "old rule\n", "utf8")

    const result = await writeBackHarness({
      repo: dir,
      captured: {
        ".clinerules/project-rules.md": "AUTO-GENERATED: from folder\n",
        ".clinerules/core.md": "old rule\n",
      },
      final: {
        // A run "improving" the generated copy must not reach the disk: the next sync would drop the edit, and
        // a rule that exists only here exists in no folder file at all.
        ".clinerules/project-rules.md": "AUTO-GENERATED: from folder\nplus a rule no folder file has\n",
        ".clinerules/core.md": "new rule\n",
      },
    })

    assert.deepEqual(
      result.written.map((file) => file.path),
      [".clinerules/core.md"],
      "every other .clinerules file is still written back",
    )
    const generated = result.skipped.find((skip) => skip.path === ".clinerules/project-rules.md")
    assert.ok(generated !== undefined, "the generated copy is reported as skipped, not silently dropped")
    assert.match(generated.reason, /sync-rules\.mjs/)
    assert.equal(
      await readFile(path.join(dir, ".clinerules/project-rules.md"), "utf8"),
      "AUTO-GENERATED: from folder\n",
      "the file on disk is untouched",
    )
    assert.equal(isWriteBackPath(".clinerules/project-rules.md"), false)
    assert.equal(isWriteBackPath(".clinerules/core.md"), true)
  })

  it("writes through a symlink into the config repository's rules subtree", async () => {
    const dir = await repo()
    const ssot = await repo()
    await mkdir(path.join(ssot, ".clinerules"), { recursive: true })
    await writeFile(path.join(ssot, ".clinerules/core.md"), "config rule\n", "utf8")
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await symlink(path.join(ssot, ".clinerules/core.md"), path.join(dir, ".clinerules/core.md"))

    const result = await writeBackHarness({
      repo: dir,
      ssotRoot: ssot,
      captured: { ".clinerules/core.md": "config rule\n" },
      final: { ".clinerules/core.md": "improved config rule\n" },
    })

    assert.equal(result.written.length, 1)
    assert.equal(result.written[0]?.throughSymlink, true)
    assert.equal(
      await readFile(path.join(ssot, ".clinerules/core.md"), "utf8"),
      "improved config rule\n",
      "the linked config file is the one that changed, which is the point of the arrangement",
    )
  })

  it("refuses a symlink that resolves outside the workspace and the config root", async () => {
    const dir = await repo()
    const outside = await repo()
    await writeFile(path.join(outside, "secret.md"), "untouched\n", "utf8")
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await symlink(path.join(outside, "secret.md"), path.join(dir, ".clinerules/core.md"))

    const result = await writeBackHarness({
      repo: dir,
      captured: { ".clinerules/core.md": "untouched\n" },
      final: { ".clinerules/core.md": "overwritten\n" },
    })

    assert.equal(result.written.length, 0)
    assert.match(result.skipped[0]?.reason ?? "", /resolves outside/)
    assert.equal(await readFile(path.join(outside, "secret.md"), "utf8"), "untouched\n")
  })

  it("never empties a file and creates a new write-back file only with content", async () => {
    const dir = await repo()
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await writeFile(path.join(dir, ".clinerules/core.md"), "a rule\n", "utf8")

    const result = await writeBackHarness({
      repo: dir,
      captured: { ".clinerules/core.md": "a rule\n" },
      final: {
        ".clinerules/core.md": "",
        ".clinerules/extra.md": "brand new\n",
        ".clinerules/empty.md": "",
      },
    })

    assert.deepEqual(
      result.written.map((file) => [file.path, file.kind]),
      [[".clinerules/extra.md", "created"]],
    )
    assert.equal(await readFile(path.join(dir, ".clinerules/core.md"), "utf8"), "a rule\n")
    assert.equal(await readFile(path.join(dir, ".clinerules/extra.md"), "utf8"), "brand new\n")
    await assert.rejects(readFile(path.join(dir, ".clinerules/empty.md"), "utf8"), /ENOENT/)
    const reasons = result.skipped.map((skip) => skip.reason).join("\n")
    assert.match(reasons, /never empties a file/)
    assert.match(reasons, /never creates an empty file/)
  })

  it("deletes a captured file the final tree dropped and prunes its empty directory", async () => {
    const dir = await repo()
    await mkdir(path.join(dir, ".clinerules/topic"), { recursive: true })
    await writeFile(path.join(dir, ".clinerules/topic/old.md"), "old\n", "utf8")
    await writeFile(path.join(dir, ".clinerules/core.md"), "keep me\n", "utf8")

    const result = await writeBackHarness({
      repo: dir,
      captured: { ".clinerules/topic/old.md": "old\n", ".clinerules/core.md": "keep me\n" },
      final: { ".clinerules/core.md": "keep me\n" },
    })

    assert.deepEqual(
      result.deleted.map((file) => file.path),
      [".clinerules/topic/old.md"],
    )
    assert.equal(result.changed, true)
    await assert.rejects(readFile(path.join(dir, ".clinerules/topic/old.md"), "utf8"), /ENOENT/)
    await assert.rejects(stat(path.join(dir, ".clinerules/topic")), /ENOENT/, "the empty directory is pruned")
    assert.equal(await readFile(path.join(dir, ".clinerules/core.md"), "utf8"), "keep me\n")
  })

  it("prunes empty write-back directories but never the repository", async () => {
    const dir = await repo()
    await mkdir(path.join(dir, ".clinerules/deep/a"), { recursive: true })
    await writeFile(path.join(dir, ".clinerules/deep/a/b.md"), "x\n", "utf8")

    const result = await writeBackHarness({
      repo: dir,
      captured: { ".clinerules/deep/a/b.md": "x\n" },
      final: {},
    })

    assert.deepEqual(
      result.deleted.map((file) => file.path),
      [".clinerules/deep/a/b.md"],
    )
    await assert.rejects(stat(path.join(dir, ".clinerules")), /ENOENT/)
    assert.equal((await stat(dir)).isDirectory(), true, "the repository root stays")
  })

  it("refuses to delete generated or non-write-back paths", async () => {
    const dir = await repo()
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await mkdir(path.join(dir, "tools"), { recursive: true })
    await writeFile(path.join(dir, ".clinerules/project-rules.md"), "generated\n", "utf8")
    await writeFile(path.join(dir, "tools/read.md"), "tool\n", "utf8")

    const result = await writeBackHarness({
      repo: dir,
      captured: { ".clinerules/project-rules.md": "generated\n", "tools/read.md": "tool\n" },
      final: {},
    })

    assert.equal(result.deleted.length, 0)
    assert.equal(result.changed, false)
    const reasons = result.skipped.map((skip) => skip.reason).join("\n")
    assert.match(reasons, /sync-rules\.mjs/)
    assert.match(reasons, /not a harness text file/)
    assert.equal(await readFile(path.join(dir, ".clinerules/project-rules.md"), "utf8"), "generated\n")
    assert.equal(await readFile(path.join(dir, "tools/read.md"), "utf8"), "tool\n")
  })

  it("unlinks a symlinked leaf without touching what it points at", async () => {
    const dir = await repo()
    const ssot = await repo()
    await mkdir(path.join(ssot, ".clinerules"), { recursive: true })
    await writeFile(path.join(ssot, ".clinerules/core.md"), "config rule\n", "utf8")
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await symlink(path.join(ssot, ".clinerules/core.md"), path.join(dir, ".clinerules/core.md"))

    const result = await writeBackHarness({
      repo: dir,
      ssotRoot: ssot,
      captured: { ".clinerules/core.md": "config rule\n" },
      final: {},
    })

    assert.deepEqual(
      result.deleted.map((file) => [file.path, file.throughSymlink]),
      [[".clinerules/core.md", true]],
    )
    await assert.rejects(readFile(path.join(dir, ".clinerules/core.md"), "utf8"), /ENOENT/)
    assert.equal(
      await readFile(path.join(ssot, ".clinerules/core.md"), "utf8"),
      "config rule\n",
      "the link is gone, not its target",
    )
  })

  it("refuses any write into the config's base/ or library/", async () => {
    const dir = await repo()
    const ssot = await repo()
    await mkdir(path.join(ssot, "base/demo/.clinerules"), { recursive: true })
    await mkdir(path.join(ssot, "library/demo/seed-001/tree/.clinerules"), { recursive: true })
    await writeFile(path.join(ssot, "base/demo/.clinerules/core.md"), "base\n", "utf8")
    await writeFile(
      path.join(ssot, "library/demo/seed-001/tree/.clinerules/core.md"),
      "lib\n",
      "utf8",
    )
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await symlink(path.join(ssot, "base/demo/.clinerules/core.md"), path.join(dir, ".clinerules/core.md"))
    await symlink(
      path.join(ssot, "library/demo/seed-001/tree/.clinerules/core.md"),
      path.join(dir, ".clinerules/lib.md"),
    )

    const result = await writeBackHarness({
      repo: dir,
      ssotRoot: ssot,
      captured: { ".clinerules/core.md": "base\n", ".clinerules/lib.md": "lib\n" },
      final: { ".clinerules/core.md": "edited\n", ".clinerules/lib.md": "edited\n" },
    })

    assert.equal(result.written.length, 0)
    const reasons = result.skipped.map((skip) => skip.reason).join("\n")
    assert.match(reasons, /base\/ is not writable by a run/)
    assert.match(reasons, /library\/ is not writable by a run/)
    assert.equal(await readFile(path.join(ssot, "base/demo/.clinerules/core.md"), "utf8"), "base\n")
    assert.equal(
      await readFile(path.join(ssot, "library/demo/seed-001/tree/.clinerules/core.md"), "utf8"),
      "lib\n",
    )
  })

  it("refuses a symlink into the config outside its .clinerules subtree", async () => {
    const dir = await repo()
    const ssot = await repo()
    await writeFile(path.join(ssot, "notes.md"), "config notes\n", "utf8")
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await symlink(path.join(ssot, "notes.md"), path.join(dir, ".clinerules/core.md"))

    const result = await writeBackHarness({
      repo: dir,
      ssotRoot: ssot,
      captured: { ".clinerules/core.md": "config notes\n" },
      final: { ".clinerules/core.md": "edited\n" },
    })

    assert.equal(result.written.length, 0)
    assert.match(result.skipped[0]?.reason ?? "", /outside its \.clinerules subtree/)
    assert.equal(await readFile(path.join(ssot, "notes.md"), "utf8"), "config notes\n")
  })

  it("refuses a deletion through a directory symlink into the config's base/", async () => {
    const dir = await repo()
    const ssot = await repo()
    await mkdir(path.join(ssot, "base/demo/.clinerules"), { recursive: true })
    await writeFile(path.join(ssot, "base/demo/.clinerules/core.md"), "base\n", "utf8")
    await symlink(path.join(ssot, "base/demo/.clinerules"), path.join(dir, ".clinerules"))

    const result = await writeBackHarness({
      repo: dir,
      ssotRoot: ssot,
      captured: { ".clinerules/core.md": "base\n" },
      final: {},
    })

    assert.equal(result.deleted.length, 0)
    assert.match(result.skipped[0]?.reason ?? "", /base\/ is not writable by a run/)
    assert.equal(await readFile(path.join(ssot, "base/demo/.clinerules/core.md"), "utf8"), "base\n")
  })

  it("replaces a directory with a file when its last nested file is deleted", async () => {
    const dir = await repo()
    await mkdir(path.join(dir, ".clinerules/topic"), { recursive: true })
    await writeFile(path.join(dir, ".clinerules/topic/old.md"), "old\n", "utf8")

    const result = await writeBackHarness({
      repo: dir,
      captured: { ".clinerules/topic/old.md": "old\n" },
      final: { ".clinerules/topic": "now a file\n" },
    })

    assert.deepEqual(
      result.deleted.map((file) => file.path),
      [".clinerules/topic/old.md"],
    )
    assert.deepEqual(
      result.written.map((file) => [file.path, file.kind]),
      [[".clinerules/topic", "created"]],
    )
    assert.equal(await readFile(path.join(dir, ".clinerules/topic"), "utf8"), "now a file\n")
  })

  it("reports a plain deletion as not through a symlink", async () => {
    const dir = await repo()
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await writeFile(path.join(dir, ".clinerules/old.md"), "x\n", "utf8")

    const result = await writeBackHarness({
      repo: dir,
      captured: { ".clinerules/old.md": "x\n" },
      final: {},
    })

    assert.deepEqual(
      result.deleted.map((file) => file.throughSymlink),
      [false],
    )
  })

  it("reports no change when the harness already matches", async () => {
    const dir = await repo()
    const tree = { ".clinerules/core.md": "same\n" }
    const result = await writeBackHarness({ repo: dir, captured: tree, final: tree })
    assert.equal(result.changed, false)
    assert.deepEqual(result.unchanged, [".clinerules/core.md"])
  })

  it("refuses a write through a *directory* symlink that leaves the workspace", async () => {
    const dir = await repo()
    const outside = await repo()
    await symlink(outside, path.join(dir, ".clinerules"))

    const result = await writeBackHarness({
      repo: dir,
      captured: { ".clinerules/core.md": "old\n" },
      final: { ".clinerules/core.md": "new\n" },
    })

    assert.equal(result.written.length, 0, "the write would have landed in a directory outside the repo")
    assert.match(result.skipped[0]?.reason ?? "", /resolves outside/)
    await assert.rejects(readFile(path.join(outside, "core.md"), "utf8"), /ENOENT/)
  })

  it("refuses a dangling leaf symlink instead of creating its destination", async () => {
    const dir = await repo()
    const outside = await repo()
    await mkdir(path.join(dir, ".clinerules"), { recursive: true })
    await symlink(path.join(outside, "nowhere.md"), path.join(dir, ".clinerules/core.md"))

    const result = await writeBackHarness({
      repo: dir,
      captured: { ".clinerules/core.md": "old\n" },
      final: { ".clinerules/core.md": "new\n" },
    })

    assert.equal(result.written.length, 0)
    assert.match(result.skipped[0]?.reason ?? "", /resolves outside/)
    await assert.rejects(readFile(path.join(outside, "nowhere.md"), "utf8"), /ENOENT/)
  })

  it("knows which paths are harness text", () => {
    assert.equal(isWriteBackPath(".clinerules/rules.md"), true)
    assert.equal(isWriteBackPath("EXPERIENCE.md"), false)
    assert.equal(isWriteBackPath("LongTermMEMORY.md"), true)
    assert.equal(isWriteBackPath("systemprompt.md"), true)
    assert.equal(isWriteBackPath("tools/run_commands.md"), false)
    assert.equal(isWriteBackPath(".cline/skills/x/SKILL.md"), false)
    assert.equal(isWriteBackPath("src/index.ts"), false)
  })

  it("never touches EXPERIENCE.md, which is improver metadata", async () => {
    const dir = await repo()
    await writeFile(path.join(dir, "EXPERIENCE.md"), "improver log\n", "utf8")
    await writeFile(path.join(dir, "LongTermMEMORY.md"), "old memory\n", "utf8")

    const result = await writeBackHarness({
      repo: dir,
      captured: { "LongTermMEMORY.md": "old memory\n" },
      final: { "LongTermMEMORY.md": "new memory\n", "EXPERIENCE.md": "rewritten\n" },
    })

    assert.deepEqual(
      result.written.map((file) => file.path),
      ["LongTermMEMORY.md"],
    )
    assert.ok(
      result.skipped.some(
        (skip) => skip.path === "EXPERIENCE.md" && skip.reason === "not a harness text file",
      ),
    )
    assert.equal(await readFile(path.join(dir, "EXPERIENCE.md"), "utf8"), "improver log\n")
  })

  it("keeps the modules agreeing on the memory file", () => {
    assert.equal(LESSON_LIBRARY_PATH, "LongTermMEMORY.md")
    assert.equal(isWriteBackPath(LESSON_LIBRARY_PATH), true)
    assert.ok(DEFAULT_COMPONENTS.some((component) => component.path === LESSON_LIBRARY_PATH))
    assert.equal(
      DEFAULT_COMPONENTS.some((component) => component.path === "EXPERIENCE.md"),
      false,
    )
  })
})
