import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";

// Run the real analysis tools with scripted Pi sessions and a disposable Git repository.
const mocks = new Map([
  [
    "@earendil-works/pi-coding-agent",
    `
    export const getAgentDir = () => "";
    export class DefaultResourceLoader { async reload() {} }
    export const SessionManager = { inMemory() {} };
    export let createAgentSession;
    export function setSessionFactory(factory) { createAgentSession = factory; }
  `,
  ],
  ["@earendil-works/pi-tui", "export class Text {}"],
  [
    "./config.js",
    `
    export const isAnalyzeProjectEnabled = () => true;
    export const loadAnalyzeGapConfig = () => ({ concurrency: 1, timeoutMinutes: 1 });
    export const getShellExecutable = () => "unused";
  `,
  ],
  ["./report.js", "export function formatDuration() {}"],
]);
const bundle = await build({
  stdin: {
    contents: `export * from "./src/analyze.ts";
      export {buildSolverReviewPrompt} from "./src/prompts.ts";
      export * from "./src/rubric.ts";
      export {setSessionFactory} from "@earendil-works/pi-coding-agent";`,
    resolveDir: process.cwd(),
  },
  platform: "node",
  format: "esm",
  write: false,
  bundle: true,
  plugins: [
    {
      name: "scripted-pi",
      setup(api) {
        api.onResolve({ filter: /.*/ }, ({ path }) => (mocks.has(path) ? { path, namespace: "mock" } : undefined));
        api.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks.get(path) }));
      },
    },
  ],
});
const {
  registerAnalysisTools,
  setSessionFactory,
  buildSolverReviewPrompt,
  loadFairnessRules,
  loadGapRules,
  loadSolutionRules,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);

test("solver reviewer separates fairness, false passes and optional reference comparisons", () => {
  for (const reference of [false, true]) {
    const prompt = buildSolverReviewPrompt(
      "Update one invoice.",
      [{ index: 1, status: "ok", baseTests: { passed: true }, newTests: { passed: false } }],
      reference,
    );
    assert.match(prompt, /Agent 1: process=ok; base=PASS; new=FAIL/);
    assert.match(prompt, /even with no passing solver/);
    assert.match(prompt, /compliant alternative it rejects/);
    assert.doesNotMatch(prompt, /P1: Aligns|S4: It contains/);
    assert.ok(prompt.includes(loadFairnessRules()));
    assert.ok(prompt.includes(loadGapRules()));
    assert.equal(prompt.includes(loadSolutionRules()), reference);
    assert.equal(prompt.includes("Suggested improvements to our solution"), reference);
  }
});

function fixture(t, problem, respond) {
  const cwd = mkdtempSync(join(tmpdir(), "shipd-analysis-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  run("init", "-q");
  // Create a disposable HEAD containing a deleted file without touching the index.
  execFileSync("git", ["fast-import", "--quiet"], {
    cwd,
    input:
      "commit HEAD\ncommitter Test <test@example.org> 1700000000 +0000\ndata 4\nbase\nM 100644 inline old[1].ts\ndata <<END\nexport const removed = 1;\nEND\n\ndone\n",
  });
  writeFileSync(join(cwd, "agent_prompt.md"), problem);
  writeFileSync(join(cwd, "new.ts"), "export const added = 2;\n");
  const tools = new Map();
  registerAnalysisTools({
    registerTool: (tool) => tools.set(tool.name, tool),
    exec: async (_, args) => ({ code: 0, stdout: run(...args) }),
  });
  setSessionFactory(({ customTools: [report], tools }) => ({
    session: {
      async prompt(prompt) {
        assert.deepEqual(tools, ["read", "grep", "find", "ls", report.name]);
        await report.execute("id", respond(report.name, prompt));
      },
      dispose() {},
    },
  }));
  return (name, params = {}) =>
    tools.get(name).execute("id", params, undefined, undefined, {
      cwd,
      model: {},
      modelRegistry: { hasConfiguredAuth: () => true },
    });
}

test("a single paragraph gets workflow review and verification, gaps only", async (t) => {
  const calls = [];
  const review = fixture(t, "Reject duplicate offers.", (name, prompt) => {
    calls.push(name);
    if (name === "submit_verified_findings") {
      assert.match(prompt, /another guard/);
      return { decisions: [{ id: 1, verdict: "retain", reason: "Capacity masks duplicate offers in test_offer." }] };
    }
    assert.match(prompt, /Do not search for or report unfair tests/);
    assert.doesNotMatch(prompt, /old\[1\].ts/);
    return {
      gaps: prompt.includes("Review the whole task")
        ? [
            {
              description: "Duplicate offers",
              closestCoverage: "test_offer",
              mutation: "Remove the duplicate guard",
              justification: "another guard masks duplicates",
            },
          ]
        : [],
    };
  });
  const result = await review("gap-finder");
  assert.deepEqual(result.details.testGaps, ["Duplicate offers"]);
  assert.equal(result.details.verification[0].candidate.closestCoverage, "test_offer");
  assert.match(result.content[0].text, /Remove the duplicate guard/);
  assert.deepEqual(calls, ["submit_test_gaps", "submit_test_gaps", "submit_test_gaps", "submit_verified_findings"]);
});

test("solution review sees deleted and new files, keeps fences together and skips empty synthesis", async (t) => {
  const prompts = [];
  const review = fixture(t, "# Heading\n\nFirst\n\n~~~\na\n\nb\n~~~", (name, prompt) => {
    assert.equal(name, "submit_solution_audit_findings");
    assert.match(prompt, /-export const removed/);
    assert.match(prompt, /\+export const added/);
    prompts.push(prompt);
    return { findings: [] };
  });
  assert.deepEqual((await review("solution-precheck")).details, { solutionAuditFindings: [], verification: [] });
  assert.equal(prompts.length, 4);
  assert.match(prompts[0], /Review the whole task/);
  assert.match(prompts[1], /Independent fixture and production-default review/);
  assert.match(prompts[3], /a\n\nb\n~~~/);
});

test("precheck preserves traces and separates rejected, duplicate and unresolved candidates", async (t) => {
  const review = fixture(t, "Resolve endpoints.", (tool, prompt) => {
    assert.match(prompt, /Previously fixed rollback/);
    if (tool === "submit_verified_findings") {
      assert.match(prompt, /lookup missing/);
      return {
        decisions: [
          { id: 2, verdict: "retain", reason: "No catch for lookup failure." },
          { id: 1, verdict: "refuted", reason: "Already guarded." },
          { id: 3, verdict: "duplicate", duplicateOf: 2, reason: "Same as 2." },
          { id: 4, verdict: "uncertain", reason: "Unavailable deployment config." },
        ],
      };
    }
    return {
      findings: prompt.includes("Independent fixture")
        ? ["guard", "lookup", "lookup again", "deployment"].map((subject) => ({
            category: "regression",
            subject,
            problem: "Fails",
            evidence: "service.py lookup missing",
            requiredBehavior: "Return endpoints",
          }))
        : [],
    };
  });
  const result = await review("solution-precheck", { priorDecisions: "Previously fixed rollback" });
  assert.deepEqual(result.details.solutionAuditFindings, ["lookup: Fails"]);
  assert.equal(result.details.verification.length, 4);
  assert.match(result.content[0].text, /service.py lookup missing/);
  assert.match(result.content[0].text, /Unavailable deployment config/);
  assert.doesNotMatch(result.content[0].text, /Already guarded/);
});

test("verification cannot silently drop candidates or link to missing findings", async (t) => {
  let decisions = [];
  const review = fixture(t, "Validate.", (name, prompt) => {
    if (name === "submit_verified_findings") return { decisions };
    return {
      gaps: prompt.includes("Independent fixture")
        ? [
            {
              description: "Invalid input",
              mutation: "Skip validation",
              closestCoverage: "test_valid",
              justification: "Only valid input",
            },
          ]
        : [],
    };
  });
  await assert.rejects(review("gap-finder"), /every candidate ID/);
  decisions = [{ id: 1, verdict: "duplicate", duplicateOf: 2, reason: "Same" }];
  await assert.rejects(review("gap-finder"), /retained ID/);
});
