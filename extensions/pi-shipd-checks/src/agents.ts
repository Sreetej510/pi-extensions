/** The `--solve` fairness and test-gap reviewer: one read-only local Codex CLI session over all solver runs. */

import { runCodex } from "./codex-cli.js";
import { buildSolverReviewPrompt } from "./prompts.js";
import type { SolverReviewConfig, SolverReviewResult, SolverRunResult } from "./types.js";

/** Reviews benchmark fairness and test gaps as one read-only local Codex CLI session, like the auditor reviewers. */
export async function runSolverReview(opts: {
  tempDir: string;
  config: SolverReviewConfig;
  taskPrompt: string;
  solverResults: SolverRunResult[];
  testGuidelines: string;
  fairnessRules: string;
  gapRules: string;
  /** Whether our solution.patch is in the workspace, so the reviewer also suggests improvements from the solvers. */
  hasReferenceSolution: boolean;
  cancelSignal: AbortSignal;
}): Promise<SolverReviewResult> {
  const run = await runCodex({
    cwd: opts.tempDir,
    prompt: buildSolverReviewPrompt(
      opts.taskPrompt,
      opts.solverResults,
      opts.testGuidelines,
      opts.fairnessRules,
      opts.gapRules,
      opts.hasReferenceSolution,
    ),
    config: opts.config,
    signal: opts.cancelSignal,
  });
  const text = run.text.trim();
  const tokenUsage = run.tokenUsage ? { tokenUsage: run.tokenUsage } : {};
  if (run.status !== "ok") {
    return { status: run.status, text, ...tokenUsage, ...(run.error ? { error: run.error } : {}) };
  }
  if (!text) return { status: "error", text: "Local Codex reviewer returned no text.", error: "No reviewer output." };
  return { status: "ok", text, ...tokenUsage };
}
