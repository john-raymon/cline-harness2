import path from "node:path"
import { existsSync, readFileSync, statSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

import {
  bootstrapSession,
  type HarnessBaseline,
  type SdkLoader,
  type SessionBootstrapRecord,
} from "../adapter/session.ts"
import { captureBaseline, type BaselineCapture } from "../baseline/capture.ts"
import { DEFAULT_COMPONENTS, componentsOfTree, type ComponentSpec } from "../baseline/components.ts"
import { baselineFingerprintSchema, baselineShaOf, manifestShaOf } from "../baseline/fingerprint.ts"
import { canonicalSha256 } from "../domain/canonical.ts"
import { compactContext, recordOverflowRecovery } from "../context/compact.ts"
import { detectContext, type ContextAssessment } from "../context/detector.ts"
import type { HarnessTree, RunConfig } from "../domain/schemas.ts"
import type { CompiledPrompt } from "../prompt/compile.ts"
import { materialiseTree } from "../harness/tree-store.ts"
import {
  composeProbeFingerprint,
  probeEnvironmentOf,
  type ProbeEnvironment,
} from "../fingerprint/probe.ts"
import { selectCandidate, type Candidate } from "../improve/selector.ts"
import { loadPriorExperience, renderRunExperience } from "../improve/experience.ts"
import { addLesson, EMPTY_LIBRARY, type LessonLibrary } from "../improve/library.ts"
import { proposeImprovement } from "../improve/improver.ts"
import { promoteToLibrary } from "../improve/promote.ts"
import { reflect } from "../improve/reflector.ts"
import { RunLedger } from "../ledger/ledger.ts"
import type { ExecutionOutcome, RunOutcome } from "../ledger/events.ts"
import { buildToolInventory } from "../policy/inventory.ts"
import { compilePrompt } from "../prompt/compile.ts"
import { createOracleClients, oracleRoles, type OracleClients } from "../oracle/client.ts"
import type { RawContextSource } from "../oracle/context.ts"
import { budgetOf, mayStartImprovement, stopDecision, type StopReason } from "./budget.ts"
import { resetWorkingTreeToBase, type ResetResult } from "./reset.ts"
import {
  isGeneratedPath,
  isWriteBackPath,
  writeBackHarness,
  type WriteBackResult,
} from "./write-back.ts"

/**
 * One run, end to end.
 *
 * The loop is the paper's: measure `e_k`, improve what the evidence supports, and stop on a named
 * condition. Every stage it calls already exists and is verified on its own; this file is the wiring, and
 * wiring is where a system starts making claims no part of it can support. Two rules keep that honest.
 *
 * **Nothing is injected that a test cannot replace.** Capture, the SDK loader, the oracles, the clock and
 * the grader are all ports, so the whole loop runs hermetically in `pnpm test` — the alternative is an
 * end-to-end test that needs a provider, which is an end-to-end test nobody runs.
 *
 * **Nothing is reported that did not happen.** The run's outcome comes from `stopDecision`, the counts come
 * from the ledger, and a stage that refuses is recorded as a refusal rather than as progress.
 */

/** What `main` hands the run; everything here has a default except the three things a run is about. */
export interface RunHarnessInput {
  readonly config: RunConfig
  /** Workspace being improved. */
  readonly repo: string
  readonly task: string
  /** Provenance of the solver key, never the key. Defaults to `"absent"`. */
  readonly apiKeySource?: "absent" | "--api-key" | (string & {})
  /** Root of the operator's rules SSOT. Absent or missing is tolerated by capture. */
  readonly ssotRoot?: string
  readonly runId?: string
  readonly signal?: AbortSignal
  readonly deps?: RunHarnessDeps
  /** Progress lines for the CLI. Absent means silent. */
  readonly report?: (line: string) => void
  /**
   * Write the validated harness back into `repo` at the end of the run (and allow library promotion).
   *
   * Only an explicit `true` enables it: the loop itself defaults to off so a bare call stays a research
   * artifact, and the CLI and MCP callers default their flags to `true`. `--dry-run` and
   * `--no-write-back` turn it off, and only files whose bytes actually moved are written.
   */
  readonly writeBack?: boolean
}

export interface RunHarnessDeps {
  readonly capture?: (input: { repoDir: string; ssotRoot: string }) => Promise<BaselineCapture>
  readonly loadSdk?: SdkLoader
  /** Oracle clients. Absent means no improvement stage: the run measures and stops. */
  readonly oracles?: OracleClients
  readonly installedSdkVersion?: string
  readonly now?: () => Date
  /**
   * Did this execution do the task?
   *
   * The default is deliberately weak and says so: a turn that produced text and did not error counts as a
   * pass. The harness has no grader, and inventing one here would make every improvement look justified.
   */
  readonly grade?: (record: SessionBootstrapRecord) => ExecutionOutcome
  /** Where the SDK claim evidence lives. Defaults to `<repo>/.tmp/spike-evidence.json`. */
  readonly evidencePath?: string
  /** Prior improver notes. Defaults to reading `EXPERIENCE.md` from the config's base and library. */
  readonly loadExperience?: typeof loadPriorExperience
  /** Resets the working tree to the config's clean base. Absent means `resetWorkingTreeToBase`. */
  readonly resetBaseline?: typeof resetWorkingTreeToBase
  /** Promotes a validated run into the library. Absent means `promoteToLibrary`. */
  readonly promoteLibrary?: typeof promoteToLibrary
}

/** What the Selector decided for one accepted improvement. */
export interface SelectionRecord {
  readonly improvementId: string
  /** The probe it chose, or `null` when it refused to choose at all. */
  readonly chosen: string | null
  /** True when it chose the incumbent, so the accepted edit was undone. */
  readonly reverted: boolean
  readonly reason?: string
}

/**
 * One comparison the Selector made between an improvement's harness and the one it replaced.
 *
 * A record exists only when the Selector kept the improvement: that is the moment its harness becomes the
 * validated harness, the only one allowed to reach the repository or the library.
 */
export interface ContrastRecord {
  readonly improvementId: string
  /** The candidate the Selector chose; its harness is the validated one. */
  readonly chosen: string
}

/** What the run's promotion into the operator's library did, as written to `<runDir>/promotion.json`. */
export interface PromotionRecord {
  readonly promoted: boolean
  /** Why promotion was skipped or failed. */
  readonly reason?: string
  readonly entryId?: string
  readonly entryDir?: string
  readonly indexPath?: string
}

/** An accepted improvement awaiting the measurement of the harness it produced. */
interface PendingSelection {
  readonly improvementId: string
  /** The harness that was measured *before* the edit, offered to the Selector as a real alternative. */
  readonly incumbent: Candidate
  readonly tree: HarnessTree
  readonly baseline: HarnessBaseline
}

export interface RunHarnessResult {
  readonly runId: string
  readonly runDir: string
  readonly outcome: RunOutcome
  readonly reason: StopReason
  readonly detail: string
  readonly executions: number
  /** Finished improvement operations, as the ledger counts them: accepted, rejected and errored. */
  readonly improvements: number
  /** The subset that actually changed the harness. */
  readonly acceptedImprovements: number
  readonly lessons: number
  /** What the Selector decided for each accepted improvement, and whether it was reverted. */
  readonly selections: readonly SelectionRecord[]
  /** The Selector comparisons that kept an improvement — the validations that produced `validatedTree`. */
  readonly contrasts: readonly ContrastRecord[]
  /** What reached the repository, if write-back ran. */
  readonly writeBack: WriteBackResult | undefined
  /** What the pre-run reset did, when the repository exists on disk to reset. */
  readonly reset: ResetResult | undefined
  /** What promotion to the operator's library did (or why it was skipped). */
  readonly promotion: PromotionRecord
  readonly ledgerPath: string
}

/** Bounded so a malformed layout cannot walk to the filesystem root. */
const MAX_MANIFEST_HOPS = 6
const SDK_PACKAGE = "@cline/sdk"

/** A turn with no text, or one the session ended on an error reason, is not a pass. */
export function defaultGrade(record: SessionBootstrapRecord): ExecutionOutcome {
  if (record.text.trim().length === 0) return "fail"
  const reason = (record.finishReason ?? "").toLowerCase()
  if (reason === "error" || reason === "abort" || reason === "aborted") return "fail"
  return "pass"
}

/**
 * The `@cline/sdk` version actually installed. The claim gate compares it, so it is read, never assumed.
 *
 * `require("@cline/sdk/package.json")` fails on a package whose `exports` map does not expose the manifest,
 * which is the normal shape for a modern ESM package. So the manifest is found by resolving the package entry
 * and walking up to the `package.json` that names it — the only way to read a version without importing it.
 */
export function readInstalledSdkVersion(): string {
  const candidates: string[] = []

  // A release that exposes the manifest: cheapest correct answer.
  try {
    candidates.push(createRequire(import.meta.url).resolve(`${SDK_PACKAGE}/package.json`))
  } catch {
    // Expected for an `exports`-only ESM package.
  }
  // Otherwise resolve the package *directory* the way Node does, which needs no `exports` entry at all.
  const walked = findManifestByWalk()
  if (walked !== undefined) candidates.push(walked)

  for (const manifest of candidates) {
    let pkg: { name?: unknown; version?: unknown }
    try {
      pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown; version?: unknown }
    } catch {
      continue
    }
    if (pkg.name === SDK_PACKAGE && typeof pkg.version === "string" && pkg.version.length > 0) {
      return pkg.version
    }
  }

  throw new Error(`${SDK_PACKAGE} does not report a version; the claim gate cannot be evaluated`)
}

/**
 * `node_modules/@cline/sdk/package.json`, found by walking up from this file.
 *
 * Neither `require.resolve("@cline/sdk")` nor the manifest subpath works here: the package is ESM-only with
 * subpath exports and no `main`, so both throw. The directory is still there, and reading it directly is what
 * Node's own resolution would have found.
 */
function findManifestByWalk(): string | undefined {
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (let hop = 0; hop < MAX_MANIFEST_HOPS; hop += 1) {
    const candidate = path.join(dir, "node_modules", SDK_PACKAGE, "package.json")
    if (existsSync(candidate)) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return undefined
}

export async function runHarness(input: RunHarnessInput): Promise<RunHarnessResult> {
  const deps = input.deps ?? {}
  const now = deps.now ?? (() => new Date())
  const reporter = input.report ?? ((): void => undefined)
  const grade = deps.grade ?? defaultGrade
  const secrets = secretsOf(input.config)
  /** Progress lines are the other boundary: a task or a model output can quote a key too. */
  const say = (line: string): void => reporter(redactSecrets(line, secrets))
  const config = input.config

  if (input.task.trim().length === 0) {
    throw new Error("a run needs a task; an empty one can only produce a meaningless turn")
  }

  const runId = input.runId ?? `run-${now().getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const runDir = path.join(config.root, "runs", runId)
  const evidencePath = deps.evidencePath ?? path.join(input.repo, ".tmp", "spike-evidence.json")
  const installedSdkVersion = deps.installedSdkVersion ?? readInstalledSdkVersion()

  // 1. Freeze what is being improved. Everything downstream describes *this* capture; a tree read twice
  //    would let the prompt and the fingerprint disagree about which harness ran.
  const repoPath = path.resolve(input.repo)
  const ssotRoot = input.ssotRoot ?? path.join(path.dirname(repoPath), "cline-config")

  // 0. Every task starts from the same harness: bring the working copy back to `base/<repo>/` before
  //    capturing, so a run never improves whatever the previous run happened to leave behind. A config
  //    without a base for this repo records `working-tree` and changes nothing.
  let reset: ResetResult | undefined
  if (statSync(repoPath, { throwIfNoEntry: false })?.isDirectory() === true) {
    reset = await (deps.resetBaseline ?? resetWorkingTreeToBase)({
      repo: repoPath,
      ssotRoot,
      runDir,
    })
    say(
      reset.policy === "working-tree"
        ? `reset: no base for ${reset.repoName}; using the working tree as it is`
        : `reset: ${reset.restored.length} restored, ${reset.deleted.length} deleted from base/${reset.repoName}`,
    )
    for (const skip of reset.skipped) say(`reset: skipped ${skip.path} (${skip.reason})`)
    await mkdir(runDir, { recursive: true })
    await writeFile(
      path.join(runDir, "reset.json"),
      `${JSON.stringify(reset, null, 2)}\n`,
      "utf8",
    )
  }

  const capture = deps.capture ?? captureBaseline
  const captured = await capture({ repoDir: input.repo, ssotRoot })
  say(`captured ${Object.keys(captured.tree).length} files from ${input.repo} (${captured.baselineSha.slice(0, 12)})`)

  // Prior experience is improver metadata, never part of the executor tree. Reading it is best-effort: a
  // config without a library (or an unusual repo name) leaves the oracles with this run's evidence only.
  let priorExperience: readonly RawContextSource[] = []
  try {
    priorExperience = await (deps.loadExperience ?? loadPriorExperience)({
      ssotRoot,
      repoName: path.basename(repoPath),
    })
  } catch (error) {
    say(`prior experience unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  // 2. Lessons filed during the run are run state: they accumulate in the library (dedupe and cap) and
  //    reach the oracles through the run's experience notes — the executor tree itself is never rewritten.
  let library: LessonLibrary = EMPTY_LIBRARY
  const experienceNotes: string[] = []
  let tree: HarnessTree = captured.tree
  // The harness the Selector has actually validated — the only one write-back (and promotion) may persist.
  // It starts as the captured baseline: an improvement nobody compared is a proposal, not a result.
  let validatedTree: HarnessTree = captured.tree
  const contrasts: ContrastRecord[] = []

  /** Prior notes plus what this run has learned so far, so later calls see the run's own lessons. */
  const currentExperience = (): readonly RawContextSource[] => {
    if (library.entries.length === 0 && experienceNotes.length === 0) return priorExperience
    return [
      ...priorExperience,
      {
        path: "experience/in-run/EXPERIENCE.md",
        body: renderRunExperience({
          runId,
          lessons: library.entries.map((entry) => entry.lesson),
          reflections: experienceNotes,
        }),
      },
    ]
  }
  let baseline: HarnessBaseline = {
    tree,
    baselineSha: captured.baselineSha,
    fingerprint: captured.fingerprint,
  }
  let compiled = compilePrompt({ tree, task: input.task })
  // The run's policy is default-deny: nothing is permitted unless a caller installs a policy, and this
  // loop installs none. Recorded explicitly rather than as an empty list.
  const toolPolicySet = ["default:deny"]
  let inventoryHash = buildToolInventory(tree).hash

  const ledger = await RunLedger.open({ runDir, k: config.k, now })
  await ledger.append({
    kind: "run.started",
    runId,
    baselineSha: captured.baselineSha,
    probeSha: null,
    providerId: config.providerId,
    modelId: config.modelId,
    baseUrl: config.baseUrl,
    promptSha256: compiled.sha256,
    toolPolicySet,
    toolInventoryHash: inventoryHash,
    k: config.k,
  })

  const oracles = deps.oracles ?? createOracleClients({ config })
  const roles = oracleRoles(oracles.gemini)
  let improvements = 0
  let lessons = 0
  let lastImprovementAccepted: boolean | undefined
  /** An accepted improvement whose successor execution has not been compared with its predecessor yet. */
  let pending: PendingSelection | undefined
  const selections: SelectionRecord[] = []
  let outcome: RunOutcome = "completed"
  let reason: StopReason = "executions-exhausted"
  let detail = ""

  try {
    for (;;) {
      const budget = budgetOf({
        k: config.k,
        executions: await finishedCount(ledger, "execution"),
        improvements: await finishedCount(ledger, "improvement"),
      })
      const decision = stopDecision({
        budget,
        ...(lastImprovementAccepted === undefined ? {} : { lastImprovementAccepted }),
      })
      if (decision.stop) {
        outcome = decision.outcome
        reason = decision.reason
        detail = decision.detail
        break
      }

      // --- execution ---------------------------------------------------------
      const executionId = `exec-${budget.executions + 1}`
      // One run owns one task, so the id is fixed: a prose task is not a legal ledger id.
      await ledger.append({ kind: "execution.started", executionId, taskId: "task-1" })
      say(`execution ${executionId}: ${config.modelId}`)

      let record: SessionBootstrapRecord
      try {
        record = await bootstrapSession({
          config,
          baseline,
          task: input.task,
          apiKeySource: (input.apiKeySource ?? "absent") as never,
          evidencePath,
          installedSdkVersion,
          runId: `${runId}-${executionId}`,
          // Anchored inside this run's own directory: `config.root` is the repository, so leaving this
          // to default wrote one `run-*-exec-*` tree per execution into the repo root.
          rootDir: runDir,
          ...(deps.loadSdk === undefined ? {} : { deps: { loadSdk: deps.loadSdk } }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await ledger.append({ kind: "execution.finished", executionId, outcome: "error" })
        outcome = "failed"
        reason = "error"
        detail = message
        break
      }

      const executionOutcome = grade(record)

      // T4 runs *before* the execution is closed. `recordOverflowRecovery` appends an attempt against this
      // execution, and replay refuses an attempt whose target is already finished — so closing first made
      // every real overflow unrecoverable, and the throw took the run down instead of recording it.
      const assessment = measureContext(config, compiled.systemPrompt, input.task, record)
      if (assessment.tier !== "ok") {
        const compaction = await compactContext({
          messages: conversationOf(input.task, record),
          thresholds: thresholdsOf(config),
          systemPrompt: compiled.systemPrompt,
        })
        say(`t4: ${assessment.tier} -> ${compaction.kind}`)
        if (compaction.kind === "refused" && compaction.residual > 0) {
          await recordOverflowRecovery({
            ledger,
            executionId,
            attemptId: `${executionId}-overflow`,
            residual: compaction.residual,
          })
        }
      }

      await ledger.append({ kind: "execution.finished", executionId, outcome: executionOutcome })
      say(`execution ${executionId}: ${executionOutcome}`)

      // The invariant half of this probe's environment, composed from the same inputs the session used. A
      // candidate may change `treeSha`/`compiledPromptHash` — that is the point — but not these fields.
      const environment = environmentOf({
        baseline,
        compiled,
        config,
        toolPolicySet: record.toolPolicySet,
        toolInventoryHash: record.toolInventoryHash,
      })

      // --- selection ---------------------------------------------------------
      // One iteration late by design: a candidate only exists once it has been measured, so the comparison
      // happens on the execution *after* the improvement. Choosing the incumbent reverts the edit; a
      // refusal keeps it, because "I could not compare" is not evidence that the edit was worse.
      if (pending !== undefined) {
        const candidateProbe: Candidate = {
          id: executionId,
          fingerprintSha256: record.probeFingerprintSha256,
          probe: record.text,
          environment,
        }
        // Both probes go in as candidates: "keep the harness I had" is a legitimate choice, and it is the
        // only way a Selector can express a revert. The incumbent also serves as the matching reference.
        const selection = await selectCandidate({
          selector: roles.selector,
          baseline: pending.incumbent,
          candidates: [pending.incumbent, candidateProbe],
        })
        if (selection.status === "selected") {
          const kept = selection.candidateId === candidateProbe.id
          if (kept) {
            // The improved harness beat the one it replaced under the same fingerprint: it is validated now.
            validatedTree = tree
            contrasts.push({ improvementId: pending.improvementId, chosen: selection.candidateId })
          } else {
            // Restore the harness that was measured, and re-render it. Lessons filed during the run are
            // not part of the edit being undone: they live in the run's experience notes, not in the tree.
            tree = pending.tree
            baseline = rebaseBaseline(pending.baseline, tree, captured.components)
            compiled = compilePrompt({ tree, task: input.task })
            inventoryHash = buildToolInventory(tree).hash
          }
          selections.push({
            improvementId: pending.improvementId,
            chosen: selection.candidateId,
            reverted: !kept,
          })
          say(
            `selection ${pending.improvementId}: ${kept ? "kept" : "reverted"} (chose ${selection.candidateId})`,
          )
        } else {
          selections.push({
            improvementId: pending.improvementId,
            chosen: null,
            reverted: false,
            reason: `${selection.code}: ${selection.reason}`,
          })
          say(
            `selection ${pending.improvementId}: refused (${selection.code}); keeping the improvement`,
          )
        }
        pending = undefined
      }

      // A failure is the only thing worth reflecting on; a pass has no lesson to teach.
      const evidence = evidenceOf(executionId, record, executionOutcome).map((entry) => ({
      ...entry,
      body: redactSecrets(entry.body, secrets),
    }))
      if (executionOutcome !== "pass") {
        const reflection = await reflect({
          reflector: roles.reflector,
          failures: evidence,
          experience: currentExperience(),
        })
        if (reflection.status === "reflected") {
          const added = addLesson(library, reflection.lesson, { at: now().toISOString() })
          library = added.library
          experienceNotes.push(
            added.outcome === "added"
              ? `lesson filed (${reflection.lesson.confidence.level}): ${reflection.lesson.cue}`
              : `lesson ${added.outcome}: ${reflection.lesson.cue}`,
          )
          if (added.outcome === "added") {
            lessons += 1
            say(`lesson filed (${reflection.lesson.confidence.level}): ${reflection.lesson.cue}`)
          }
        } else {
          experienceNotes.push(`reflection refused: ${reflection.reason}`)
          say(`reflection refused: ${reflection.reason}`)
        }
      }

      // --- improvement -------------------------------------------------------
      // The Improver runs after every execution except the last of the round. That is what makes `4k`
      // executions and `3k` improvements describe *one* run instead of two counters racing: improving after
      // the final execution has no successor left to measure, and improving after every execution would make
      // `3k` bind first, so a `k=1` run would spend three of its four executions and stop early.
      if (budget.executions >= budget.maxExecutions || !mayStartImprovement(budget).ok) {
        say(`improvement skipped: ${budget.executions}/${budget.maxExecutions} executions, ${budget.improvements}/${budget.maxImprovements} improvements`)
        continue
      }

      let accepted = false
      const improvementId = `imp-${budget.improvements + 1}`
      // Opening the operation happens outside the `try`: if the append itself failed, the catch must not
      // close an improvement that was never opened, or the ledger refuses the closing event and the real
      // error is replaced by an invariant complaint.
      await ledger.append({ kind: "improvement.started", improvementId, stage: "improver" })
      try {
        const proposal = await proposeImprovement({
          improver: roles.improver,
          tree,
          evidence,
          experience: currentExperience(),
        })

        const foreign =
          proposal.status === "proposed"
            ? disallowedMutations(proposal.tree, tree, captured.components)
            : []
        if (proposal.status === "proposed" && proposal.changed.length > 0 && foreign.length === 0) {
          // Snapshot what this improvement is about to replace: if the Selector later prefers the incumbent,
          // reverting has to restore the exact state that was measured, not an approximation of it.
          pending = {
            improvementId,
            incumbent: {
              id: executionId,
              fingerprintSha256: record.probeFingerprintSha256,
              probe: record.text,
              environment,
            },
            tree,
            baseline,
          }
          tree = proposal.tree
          baseline = rebaseBaseline(baseline, tree, captured.components)
          compiled = compilePrompt({ tree, task: input.task })
          inventoryHash = buildToolInventory(tree).hash
          accepted = true
          improvements += 1
          await ledger.append({ kind: "improvement.finished", improvementId, outcome: "accepted" })
          say(`improvement ${improvementId}: accepted (${proposal.changed.length} file(s) changed)`)
        } else {
          await ledger.append({ kind: "improvement.finished", improvementId, outcome: "rejected" })
          // The code and the reason, not just "refused": a rejection that does not say why is a run that
          // stopped for a reason nobody can act on.
          const why =
            proposal.status === "proposed"
              ? foreign.length === 0
                ? "no change"
                : `disallowed mutations: ${foreign.join(", ")}`
              : `${proposal.code}: ${proposal.reason}`
          say(`improvement ${improvementId}: rejected (${why})`)
        }
      } catch (error) {
        accepted = false
        await ledger.append({ kind: "improvement.finished", improvementId, outcome: "error" })
        outcome = "failed"
        reason = "error"
        detail = error instanceof Error ? error.message : String(error)
        break
      }
      lastImprovementAccepted = accepted
    }

    // The run directory holds the harness the run ended with: the record of what produced the result.
    await materialiseTree({ dir: path.join(runDir, "tree"), tree })

    // The run's own experience is improver metadata: it sits beside the tree, never inside it.
    const experienceBody = renderRunExperience({
      runId,
      lessons: library.entries.map((entry) => entry.lesson),
      reflections: experienceNotes,
    })
    await mkdir(runDir, { recursive: true })
    await writeFile(path.join(runDir, "EXPERIENCE.md"), experienceBody, "utf8")

    // The repository gets the harness the run ended with — but only after the run directory holds it, so an
    // editing mistake cannot destroy the record of what produced it.
    let writtenBack: WriteBackResult | undefined
    if (input.writeBack === true) {
      writtenBack = await writeBackHarness({
        repo: input.repo,
        captured: captured.tree,
        // The validated harness, not the last one proposed: a trailing improvement nobody compared must
        // not reach the repository. `<runDir>/tree` still records the tree the run actually ended with.
        final: validatedTree,
        ...(input.ssotRoot === undefined ? {} : { ssotRoot: input.ssotRoot }),
      })
      const changedCount = writtenBack.written.length + writtenBack.deleted.length
      say(
        changedCount === 0
          ? `write-back: nothing changed (${writtenBack.unchanged.length} file(s) already current)`
          : `write-back: ${writtenBack.written.length} written, ${writtenBack.deleted.length} deleted (${[
              ...writtenBack.written.map((file) => file.path),
              ...writtenBack.deleted.map((file) => file.path),
            ].join(", ")})`,
      )
      for (const skip of writtenBack.skipped) say(`write-back: skipped ${skip.path} (${skip.reason})`)
    }

    // Promotion to the operator's library is gated on the contrast: the run completed, a Selector kept at
    // least one improvement, and write-back is on. Anything else is a recorded skip — publishing a harness
    // nobody validated would put an unproven change into the next run's starting point.
    let promotion: PromotionRecord
    if (outcome !== "completed") {
      promotion = { promoted: false, reason: `outcome was ${outcome}` }
    } else if (input.writeBack !== true) {
      promotion = { promoted: false, reason: "write-back is disabled" }
    } else if (contrasts.length === 0) {
      promotion = { promoted: false, reason: "no-validated-improvement" }
    } else {
      const promoted = await (deps.promoteLibrary ?? promoteToLibrary)({
        ssotRoot,
        repoName: path.basename(repoPath),
        runId,
        tree: validatedTree,
        experienceBody,
        meta: {
          outcome,
          detail,
          acceptedImprovements: improvements,
          keptValidations: contrasts.length,
        },
        now,
      })
      promotion = promoted.promoted
        ? {
            promoted: true,
            ...(promoted.reason === undefined ? {} : { reason: promoted.reason }),
            entryId: promoted.entryId,
            entryDir: promoted.entryDir,
            indexPath: promoted.indexPath,
          }
        : { promoted: false, ...(promoted.reason === undefined ? {} : { reason: promoted.reason }) }
    }
    say(
      promotion.promoted
        ? `promotion: promoted ${promotion.entryId ?? ""}`
        : `promotion: skipped (${promotion.reason ?? "unknown"})`,
    )
    await writeFile(
      path.join(runDir, "promotion.json"),
      `${JSON.stringify(promotion, null, 2)}\n`,
      "utf8",
    )

    const finished = await ledger.finishRun(outcome)
    if (finished.kind !== "run.finished") {
      throw new Error(`the ledger closed the run as ${finished.kind}, not run.finished`)
    }
    say(`${outcome}: ${detail}`)

    return {
      runId,
      runDir,
      outcome,
      reason,
      detail,
      executions: finished.executions,
      // Ledger counts are operations of each kind; `acceptedImprovements` is the subset that actually
      // changed the harness. Reporting the local counter as `improvements` disagreed with `run.finished`
      // as soon as a proposal was rejected.
      improvements: finished.improvements,
      acceptedImprovements: improvements,
      lessons,
      selections,
      contrasts,
      writeBack: writtenBack,
      reset,
      promotion,
      ledgerPath: path.join(runDir, "ledger.jsonl"),
    }
  } finally {
    // The ledger owns a lock and a file handle: a throw from grading, reflection, materialising the tree or
    // a caller's progress callback must not leave either behind. `close()` is idempotent, so the explicit
    // close on the happy path stays harmless.
    await ledger.close()
  }
}

/** Ledger counts are the only source of "how many so far"; a local counter could drift from the record. */
async function finishedCount(ledger: RunLedger, of: "execution" | "improvement"): Promise<number> {
  const counts = await ledger.counts()
  return of === "execution" ? counts.executions : counts.improvements
}

function thresholdsOf(config: RunConfig): {
  tailTokens: number
  targetTokens: number
  b1Tokens: number
  b2Tokens: number
} {
  return {
    tailTokens: config.tailTokens,
    targetTokens: config.targetTokens,
    b1Tokens: config.b1Tokens,
    b2Tokens: config.b2Tokens,
  }
}

/**
 * The conversation as the harness left it.
 *
 * Built from the turn result rather than read from `messagesPath`: the adapter records that path as
 * nullable, so a run that depends on the file would be measuring whatever the SDK happened to flush.
 */
function conversationOf(task: string, record: SessionBootstrapRecord): Record<string, unknown>[] {
  return [
    { role: "user", content: task },
    { role: "assistant", content: record.text },
  ]
}

function measureContext(
  config: RunConfig,
  systemPrompt: string,
  task: string,
  record: SessionBootstrapRecord,
): ContextAssessment {
  return detectContext({
    messages: conversationOf(task, record),
    thresholds: thresholdsOf(config),
    systemPrompt,
  })
}

/**
 * One execution, as the oracle sees it.
 *
 * Hand-built rather than `JSON.stringify(record)`: the record is wide, and the parts of it an Improver can
 * act on are the outcome, what the turn said, and why it stopped. Serialising everything would spend the
 * oracle's context on paths and counters.
 */
function evidenceOf(
  executionId: string,
  record: SessionBootstrapRecord,
  outcome: ExecutionOutcome,
): { path: string; body: string }[] {
  const body = [
    `execution: ${executionId}`,
    `outcome: ${outcome}`,
    `turns: ${record.turns}`,
    `tool calls: ${record.toolCallCount}`,
    `finish reason: ${record.finishReason ?? "(none)"}`,
    `compiled prompt: ${record.compiledPromptHash}`,
    `probe fingerprint: ${record.probeFingerprintSha256}`,
    "",
    "final text:",
    record.text,
    "",
  ].join("\n")
  return [{ path: `evidence/${executionId}.md`, body }]
}

/**
 * The baseline for an improved tree.
 *
 * An improvement changes the harness and nothing else: same repo, same commit, same lockfile, same SSOT
 * links, same components present. So exactly one field of the fingerprint moves — `treeSha` — and every
 * other field is carried over unchanged. Recomputing the whole fingerprint from the capture would have to
 * re-derive the association list, and a fresh `[]` there would silently claim the repo links to nothing.
 *
 * Without this the second execution would mount a tree its baseline never captured, and
 * `verifyHarnessBaseline` would refuse it — correctly, but only after the improvement had been recorded.
 */
export function rebaseBaseline(
  previous: HarnessBaseline,
  tree: HarnessTree,
  components: readonly Pick<ComponentSpec, "id" | "path" | "kind" | "required">[] = DEFAULT_COMPONENTS,
): HarnessBaseline {
  // Adding or removing a file changes what the manifest claims about the repository, not only the
  // bytes: recompute presence so `manifestSha` stays honest. On an unchanged key set the manifest is
  // left exactly as capture recorded it (a directory that existed empty is still present at capture).
  const keysMoved =
    Object.keys(previous.tree).length !== Object.keys(tree).length ||
    Object.keys(tree).some((key) => !Object.hasOwn(previous.tree, key))
  const manifestSha = keysMoved
    ? manifestShaOf(componentsOfTree(tree, components))
    : previous.fingerprint.manifestSha
  const fingerprint = baselineFingerprintSchema.parse({
    ...previous.fingerprint,
    manifestSha,
    treeSha: canonicalSha256(tree),
  })
  return { tree, baselineSha: baselineShaOf(fingerprint), fingerprint }
}

/**
 * A key that names exactly one file: no `.`/`..` segments, no empty segment, no trailing slash, no
 * backslash, and already in normalised POSIX form.
 *
 * `relPathSchema` enforces this on parsed patches; this repeats it because the tree object passed in may
 * not have come from a parser, and a key like `.clinerules/./project-rules.md` would pass a prefix check
 * while landing on the generated file.
 */
function isCanonicalRelative(relative: string): boolean {
  if (relative.length === 0 || relative.startsWith("/") || relative.endsWith("/")) return false
  if (relative.includes("\\") || relative.includes("\0")) return false
  const segments = relative.split("/")
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false
  return path.posix.normalize(relative) === relative
}

/** Does this tree key live inside one of the declared harness components? */
function belongsToComponent(
  relative: string,
  components: readonly Pick<ComponentSpec, "path" | "kind">[],
): boolean {
  return components.some((component) => {
    const root = component.path.replace(/\/+$/, "")
    return component.kind === "file" ? relative === root : relative.startsWith(`${root}/`)
  })
}

/**
 * Mutations a proposal may not make to the harness tree.
 *
 * A run improves the harness it captured, and what it may change is exactly what write-back could
 * persist: harness text (`isWriteBackPath`) inside a declared component. Adding or deleting such a file
 * is a first-class edit — the manifest is recomputed when the key set moves — but anything outside that
 * set is refused: `tools/**` and `.cline/skills/**` describe what the model may call and install code,
 * `.clinerules/project-rules.md` is generated by `sync-rules.mjs`, and a path no component declared was
 * never part of `e_0`. Each refusal names the path with `+`, `-` or `~` so the reason is actionable.
 */
export function disallowedMutations(
  next: HarnessTree,
  previous: HarnessTree,
  components: readonly Pick<ComponentSpec, "path" | "kind">[] = DEFAULT_COMPONENTS,
): string[] {
  const before = new Set(Object.keys(previous))
  const after = new Set(Object.keys(next))
  const keys = [...new Set([...before, ...after])].sort()
  const disallowed: string[] = []
  for (const relative of keys) {
    const inBefore = before.has(relative)
    const inAfter = after.has(relative)
    if (inBefore && inAfter && next[relative] === previous[relative]) continue
    const marker = inBefore && inAfter ? "~" : inAfter ? "+" : "-"
    if (!isCanonicalRelative(relative)) {
      disallowed.push(`${marker}${relative}`)
      continue
    }
    if (
      !isGeneratedPath(relative) &&
      isWriteBackPath(relative) &&
      belongsToComponent(relative, components)
    ) {
      continue
    }
    disallowed.push(`${marker}${relative}`)
  }
  return disallowed
}

/**
 * Every credential this run knows, for redaction at the boundaries that leave the process.
 *
 * `evidenceOf` omits the configuration entirely, so a key cannot arrive from there — but the *solver's own
 * text* is evidence too, and a turn that echoes a credential would otherwise forward it to the Improver and,
 * on failure, to the Reflector. Short values are ignored: redacting a two-character "secret" would mangle
 * ordinary text and hide nothing.
 */
function secretsOf(config: RunConfig): readonly string[] {
  return [config.apiKey, config.geminiApiKey, config.astraApiKey].filter(
    (value): value is string => typeof value === "string" && value.trim().length >= 8,
  )
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) out = out.split(secret).join("***")
  return out
}

/**
 * The invariant half of a probe's fingerprint.
 *
 * Composed with `composeProbeFingerprint` from the same inputs the session used, then projected down to the
 * fields a candidate is not allowed to change. Using the domain function rather than reading the record's
 * echoed fields means the harness and the session cannot disagree about what the environment was.
 */
function environmentOf(input: {
  readonly baseline: HarnessBaseline
  readonly compiled: CompiledPrompt
  readonly config: RunConfig
  readonly toolPolicySet: readonly string[]
  readonly toolInventoryHash: string
}): ProbeEnvironment {
  return probeEnvironmentOf(
    composeProbeFingerprint({
      baseline: input.baseline.fingerprint,
      prompt: input.compiled,
      toolPolicySet: input.toolPolicySet,
      toolInventoryHash: input.toolInventoryHash,
      config: input.config,
    }),
  )
}
