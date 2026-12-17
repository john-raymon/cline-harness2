import { Buffer } from "node:buffer"
import { lstat, readdir, readFile } from "node:fs/promises"
import path from "node:path"

import { isWellFormedText, type Lesson } from "../domain/schemas.ts"
import type { RawContextSource } from "../oracle/context.ts"
import { ImproveError } from "./errors.ts"

/**
 * Prior experience for the improver side of the loop.
 *
 * The paper keeps two stores apart: the harness the executor runs (`HarnessTree`, including
 * `LongTermMEMORY.md`) and the notes about *how to improve* it. `EXPERIENCE.md` belongs to the second
 * one — it is never part of the executor prompt, and the executor's tree never grows an `EXPERIENCE.md`.
 *
 * This module therefore only answers two questions: which experience notes should an oracle call see,
 * and how does a run record its own notes? Both are pure filesystem reads and deterministic renderings;
 * the loop decides when to call them.
 *
 * Two caps keep a growing library from crowding out the evidence an oracle actually has to read:
 * `maxEntries` bounds the count and `maxBytes` bounds the total payload.
 */

export const DEFAULT_MAX_EXPERIENCE_ENTRIES = 10
export const DEFAULT_MAX_EXPERIENCE_BYTES = 32_768

export const EXPERIENCE_FILE = "EXPERIENCE.md"
const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const FENCE_LINE = /^<<</gm
/** Run entries are named `<UTC timestamp>-<suffix>`, so they sort ahead of hand-made names. */
const TIMESTAMP_PREFIX = /^\d{8}T\d{6}Z/

export interface LoadPriorExperienceInput {
  /** Root of the operator's single source of truth (`cline-config`). */
  readonly ssotRoot: string
  /** Repository directory name under `base/` and `library/` — never a path. */
  readonly repoName: string
  readonly maxEntries?: number
  readonly maxBytes?: number
}

/** A repo name becomes a directory segment, so it is validated before it is joined. */
export function assertExperienceRepoName(repoName: string): string {
  if (!SAFE_NAME.test(repoName) || repoName === "." || repoName === ".." || repoName.endsWith(".")) {
    throw new ImproveError(
      "LIBRARY_INVALID",
      `repoName ${JSON.stringify(repoName)} is not a safe directory name`,
    )
  }
  return repoName
}

/** A lone surrogate becomes U+FFFD on disk, so the digest would describe bytes the model never reads. */
function toWellFormedText(value: string): string {
  if (isWellFormedText(value)) return value
  return value.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "\uFFFD",
  )
}

/** A fence line would let one entry close its own block in the oracle rendering; disarm it here. */
function disarmFences(body: string): string {
  return toWellFormedText(body).replace(FENCE_LINE, "\\<<<")
}

function nonNegativeCount(value: number | undefined, fallback: number, what: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new ImproveError("LIBRARY_INVALID", `${what} must be a non-negative integer, got ${resolved}`)
  }
  return resolved
}

/**
 * Clip a body to a UTF-8 byte budget without splitting a character.
 *
 * One UTF-16 code unit encodes to at least one UTF-8 byte, so slicing to `maxBytes` code units first
 * bounds the encoding work; walking back over UTF-8 continuation bytes then finds the last whole
 * character without guessing from replacement characters (a body may legitimately contain U+FFFD).
 */
function clipToBytes(
  body: string,
  maxBytes: number,
): { readonly text: string; readonly bytes: number; readonly clipped: boolean } {
  let sliceEnd = Math.min(body.length, maxBytes)
  if (sliceEnd < body.length) {
    const code = body.charCodeAt(sliceEnd - 1)
    if (code >= 0xd800 && code <= 0xdbff) sliceEnd += 1
  }
  const wasSliced = sliceEnd < body.length
  const buf = Buffer.from(wasSliced ? body.slice(0, sliceEnd) : body, "utf8")
  if (buf.length <= maxBytes && !wasSliced) {
    return { text: body, bytes: buf.length, clipped: false }
  }
  let end = Math.min(buf.length, maxBytes)
  if (end < buf.length) {
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1
  }
  return { text: buf.subarray(0, end).toString("utf8"), bytes: end, clipped: true }
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null | undefined)?.code
}

/**
 * Read a regular file's text, ignoring anything that is absent, a directory or a symlink.
 *
 * Experience notes go straight into an improver prompt, so a link inside the config tree is not a
 * reason to read wherever it points — the same fail-closed rule the harness capture applies.
 */
async function readIfPresent(file: string): Promise<string | undefined> {
  let info
  try {
    info = await lstat(file)
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT" || code === "ENOTDIR") return undefined
    throw error
  }
  if (info.isSymbolicLink() || !info.isFile()) return undefined
  try {
    return await readFile(file, "utf8")
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT" || code === "ENOTDIR") return undefined
    throw error
  }
}

/**
 * Entry directories under `library/<repo>/`.
 *
 * Timestamp-named run entries come first, newest to oldest; hand-made names (`seed-001`, …) follow so
 * a pile of alpha-prefixed names cannot permanently push newer runs past the entry cap.
 */
async function libraryEntryNames(libraryDir: string): Promise<string[]> {
  let names: string[]
  try {
    const dirents = await readdir(libraryDir, { withFileTypes: true })
    names = dirents.filter((dirent) => dirent.isDirectory()).map((dirent) => dirent.name)
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT" || code === "ENOTDIR") return []
    throw error
  }
  const safe = names.filter(
    (name) => SAFE_NAME.test(name) && name !== "." && name !== ".." && !name.endsWith("."),
  )
  const descending = (left: string, right: string): number => (left < right ? 1 : left > right ? -1 : 0)
  const timestamped = safe.filter((name) => TIMESTAMP_PREFIX.test(name)).sort(descending)
  const other = safe.filter((name) => !TIMESTAMP_PREFIX.test(name)).sort(descending)
  return [...timestamped, ...other]
}

/**
 * Compose the prior experience notes an oracle call may see.
 *
 * Order is fixed and is part of the digest: `base/<repo>/EXPERIENCE.md` first (the clean H0 notes), then
 * `library/<repo>/<entry>/EXPERIENCE.md` from newest entry name to oldest. Entries without a readable,
 * non-empty `EXPERIENCE.md` are skipped; the caps stop the walk rather than returning a partial file.
 */
export async function loadPriorExperience(
  input: LoadPriorExperienceInput,
): Promise<RawContextSource[]> {
  if (input.ssotRoot.trim().length === 0) {
    throw new ImproveError("LIBRARY_INVALID", "ssotRoot must not be empty")
  }
  const repoName = assertExperienceRepoName(input.repoName)
  const maxEntries = nonNegativeCount(input.maxEntries, DEFAULT_MAX_EXPERIENCE_ENTRIES, "maxEntries")
  const maxBytes = nonNegativeCount(input.maxBytes, DEFAULT_MAX_EXPERIENCE_BYTES, "maxBytes")
  if (maxEntries === 0 || maxBytes === 0) return []

  const root = path.resolve(input.ssotRoot)
  const candidates: { readonly path: string; readonly file: string }[] = [
    {
      path: `experience/base/${EXPERIENCE_FILE}`,
      file: path.join(root, "base", repoName, EXPERIENCE_FILE),
    },
  ]
  const libraryDir = path.join(root, "library", repoName)
  for (const entry of await libraryEntryNames(libraryDir)) {
    candidates.push({
      path: `experience/library/${entry}/${EXPERIENCE_FILE}`,
      file: path.join(libraryDir, entry, EXPERIENCE_FILE),
    })
  }

  const sources: RawContextSource[] = []
  let remaining = maxBytes
  for (const candidate of candidates) {
    if (sources.length >= maxEntries || remaining <= 0) break
    const raw = await readIfPresent(candidate.file)
    if (raw === undefined) continue
    const body = disarmFences(raw)
    if (body.trim().length === 0) continue
    const clipped = clipToBytes(body, remaining)
    if (clipped.text.trim().length === 0) break
    sources.push({ path: candidate.path, body: clipped.text })
    remaining -= clipped.bytes
    // Once an entry had to be cut, the budget is spent: a second entry would only be a stub.
    if (clipped.clipped) break
  }
  return sources
}

export interface RunExperienceInput {
  readonly runId: string
  /** Lessons filed during the run, in filing order. */
  readonly lessons?: readonly Lesson[]
  /** Short notes about the run's own decisions (refusals, selections), in the order they happened. */
  readonly reflections?: readonly string[]
}

/** A lesson or note is one bullet, so newlines in it would forge extra entries. */
function oneLine(text: string): string {
  return toWellFormedText(text).replace(/\s+/g, " ").trim()
}

/**
 * Render what this run learned, for `<runDir>/EXPERIENCE.md`.
 *
 * Deterministic: the same inputs produce the same bytes, so the file can be compared across runs and
 * copied into a promoted library entry without rewriting it.
 */
export function renderRunExperience(input: RunExperienceInput): string {
  const runId = oneLine(input.runId)
  if (runId.length === 0) {
    throw new ImproveError("LIBRARY_INVALID", "runId must not be empty")
  }
  const lines: string[] = ["# Experience", "", `run: ${runId}`, ""]

  const lessons = input.lessons ?? []
  lines.push("## Lessons filed", "")
  if (lessons.length === 0) {
    lines.push("_No lessons filed in this run._")
  } else {
    for (const lesson of lessons) {
      lines.push(
        `- **${oneLine(lesson.cue)}** -> ${oneLine(lesson.lesson)} (${lesson.confidence.level}: ` +
          `${oneLine(lesson.confidence.why)}). Evidence: ${oneLine(lesson.evidence)}`,
      )
    }
  }
  lines.push("")

  const reflections = (input.reflections ?? []).map(oneLine).filter((note) => note.length > 0)
  if (reflections.length > 0) {
    lines.push("## Reflections", "")
    for (const note of reflections) lines.push(`- ${note}`)
    lines.push("")
  }
  return lines.join("\n")
}
