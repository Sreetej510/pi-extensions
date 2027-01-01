import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";

// Run the real analysis tools with scripted Pi sessions and a disposable workspace.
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

function fixture(t, problem, respond, setup) {
  const cwd = mkdtempSync(join(tmpdir(), "shipd-analysis-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "agent_prompt.md"), problem);
  writeFileSync(join(cwd, "new.ts"), "export const added = 2;\n");
  const generate =
    setup?.(cwd) ??
    (() => ({
      "test.patch": "diff --git a/spec.ts b/spec.ts\n+test_marker",
      "solution.patch":
        "diff --git a/old[1].ts b/old[1].ts\n-export const removed = 1;\ndiff --git a/new.ts b/new.ts\n+export const added = 2;",
    }));
  const tools = new Map();
  registerAnalysisTools({
    registerTool: (tool) => tools.set(tool.name, tool),
    exec: async (_, args, options) => {
      assert.deepEqual(args, ["create_patches.sh"]);
      assert.equal(options.cwd, cwd);
      const outputs = await generate();
      if (!outputs) return { code: 1, stderr: "script failure" };
      for (const [file, contents] of Object.entries(outputs)) writeFileSync(join(cwd, file), contents);
      return { code: 0 };
    },
  });
  setSessionFactory(({ customTools: [report, reader], tools }) => ({
    session: {
      messages: [],
      subscribe(listener) {
        this.emit = listener;
        return () => {
          this.emit = undefined;
        };
      },
      async prompt(prompt) {
        assert.deepEqual(tools, ["read", "grep", "find", "ls", report.name, "read_review_diff"]);
        const params = await respond(report.name, prompt, this.messages, this.emit, reader);
        if (params !== undefined) await report.execute("id", params);
      },
      dispose() {},
    },
  }));
  return (name, params = {}) =>
    tools.get(name).execute("id", params, undefined, undefined, {
      cwd,
      model: { provider: "test", id: "scripted" },
      modelRegistry: { hasConfiguredAuth: () => true },
    });
}

test("review inputs exclude solver artifacts and page large diffs for workers and verification", async (t) => {
  const calls = [];
  const review = fixture(
    t,
    "Check endpoints.",
    async (tool, prompt, _messages, _emit, reader) => {
      assert.doesNotMatch(prompt, /shipd_report|agent_steps|TRACE_MARKER|PRIVATE_DIFF_END/);
      assert.ok(prompt.length < 80000);
      if (tool === "submit_test_gaps") {
        assert.match(prompt, /Review coverage in test.patch/);
        assert.match((await reader.execute("id", { file: "test.patch", offset: 0 })).content[0].text, /test_marker/);
        return { gaps: [] };
      }
      calls.push(tool);
      const offset = Number(prompt.match(/(\d+) diff --git a\/huge.ts/)[1]);
      const page = async (pos) => (await reader.execute("id", { file: "solution.patch", offset: pos })).content[0].text;
      assert.match(await page(offset), /Next offset:/);
      assert.match(await page(offset + 96000), /PRIVATE_DIFF_END/);
      assert.match(await page(0), /-export const removed/);
      if (tool === "submit_verified_findings") return { decisions: [{ id: 1, verdict: "refuted", reason: "guarded" }] };
      return {
        findings:
          calls.length === 1
            ? [{ category: "regression", subject: "A", problem: "B", evidence: "C", requiredBehavior: "D" }]
            : [],
      };
    },
    (cwd) => {
      writeFileSync(join(cwd, "shipd_report.json"), "TRACE_MARKER");
      return () => ({
        "test.patch": "diff --git a/spec.ts b/spec.ts\n+test_marker",
        "solution.patch":
          "diff --git a/old.ts b/old.ts\n-export const removed\ndiff --git a/huge.ts b/huge.ts\n+" +
          "a".repeat(100000) +
          "PRIVATE_DIFF_END",
      });
    },
  );
  await review("gap-finder");
  await review("solution-precheck");
  assert.equal(calls.length, 4);
});

test("script failures and missing outputs stop analysis before any session starts", async (t) => {
  for (const [outputs, error] of [
    [null, /script failure/],
    [{ "test.patch": "x" }, /did not create solution.patch/],
    [{ "solution.patch": "x" }, /did not create test.patch/],
  ]) {
    const review = fixture(
      t,
      "Check endpoints.",
      () => assert.fail("unexpected session"),
      () => () => outputs,
    );
    await assert.rejects(review("solution-precheck"), error);
  }
});

test("concurrent analyses isolate snapshots and serialize script calls", async (t) => {
  let running = false;
  let count = 0;
  const review = fixture(
    t,
    "Check endpoints.",
    async (tool, _prompt, _messages, _emit, reader) => {
      const gaps = tool === "submit_test_gaps";
      await new Promise((resolve) => setTimeout(resolve, 5));
      const result = await reader.execute("id", { file: "solution.patch", offset: 0 });
      assert.equal(result.content[0].text.split("\n")[0], gaps ? "first" : "second");
      return gaps ? { gaps: [] } : { findings: [] };
    },
    () => async () => {
      assert.equal(running, false);
      running = true;
      await Promise.resolve();
      running = false;
      return { "test.patch": "", "solution.patch": ++count === 1 ? "first" : "second" };
    },
  );
  await Promise.all([review("gap-finder"), review("solution-precheck")]);
  assert.equal(count, 2);
});

test("worker reports overflow even when Pi discards the assistant message", async (t) => {
  let calls = 0;
  const review = fixture(t, "Review.", (_tool, _prompt, _messages, emit) => {
    calls++;
    emit({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "context_length_exceeded private" },
    });
    emit({ type: "compaction_end", reason: "overflow", willRetry: false });
  });
  await assert.rejects(review("solution-precheck"), /workflow .*overflow recovery failed.*prompt characters/);
  assert.equal(calls, 1);
});

test("a missing solution report is retried only in its original session", async (t) => {
  let retries = 0;
  const review = fixture(t, "Check endpoints.", (_tool, prompt, messages) => {
    if (prompt.includes("Review the whole task")) {
      messages.push({ role: "assistant", stopReason: "stop" });
      return;
    }
    if (messages.length) {
      retries++;
      assert.match(prompt, /Call submit_solution_audit_findings/);
    }
    return { findings: [] };
  });
  assert.deepEqual((await review("solution-precheck")).details.solutionAuditFindings, []);
  assert.equal(retries, 1);
});

test("missing results never become a clean review and retries are bounded", async (t) => {
  let calls = 0;
  const review = fixture(t, "Check endpoints.", (_tool, _prompt, messages) => {
    calls++;
    messages.push({ role: "assistant", stopReason: "length" });
  });
  await assert.rejects(review("gap-finder"), /gap-finder workflow .*test\/scripted.*after one retry .*stop=length/);
  assert.equal(calls, 2);
});

test("provider errors show the failing stage without exposing the raw response", async (t) => {
  const review = fixture(t, "Check endpoints.", (_tool, prompt, messages) => {
    if (prompt.includes("Limit findings")) {
      messages.push({ role: "assistant", stopReason: "error", errorMessage: "429 rate limit token=private" });
      return;
    }
    return { findings: [] };
  });
  await assert.rejects(review("solution-precheck"), (e) => {
    assert.match(e.message, /solution-precheck paragraph 1 .*rate or quota limit.*attempt 1/);
    assert.doesNotMatch(e.message, /private/);
    return true;
  });
});

test("verification can correct a rejected report without rerunning workers", async (t) => {
  let workers = 0;
  const review = fixture(t, "Check endpoints.", (tool, prompt, messages) => {
    if (tool === "submit_verified_findings") {
      if (!messages.length) {
        messages.push({ role: "toolResult", toolName: tool, isError: true }, { role: "assistant", stopReason: "stop" });
        return;
      }
      assert.match(prompt, /validation feedback/);
      assert.match(prompt, /ID from 1 to 1/);
      return { decisions: [{ id: 1, verdict: "retain", reason: "Verified" }] };
    }
    workers++;
    return {
      gaps:
        workers === 1
          ? [{ description: "Missing", mutation: "Skip", closestCoverage: "none", justification: "Missing check" }]
          : [],
    };
  });
  assert.deepEqual((await review("gap-finder")).details.testGaps, ["Missing"]);
  assert.equal(workers, 3);
});

test("a single paragraph gets workflow review and verification, gaps only", async (t) => {
  const calls = [];
  const review = fixture(t, "Reject duplicate offers.", (name, prompt) => {
    calls.push(name);
    if (name === "submit_verified_findings") {
      assert.match(prompt, /another guard/);
      return { decisions: [{ id: 1, verdict: "retain", reason: "Capacity masks duplicate offers in test_offer." }] };
    }
    assert.match(prompt, /Do not search for or report unfair tests/);
    assert.match(prompt, /solution.patch only as context/);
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
  const review = fixture(
    t,
    "# Heading\n\nFirst\n\n~~~\na\n\nb\n~~~",
    async (name, prompt, _messages, _emit, reader) => {
      assert.equal(name, "submit_solution_audit_findings");
      const page = (await reader.execute("id", { file: "solution.patch", offset: 0 })).content[0].text;
      assert.match(page, /-export const removed/);
      assert.match(page, /\+export const added/);
      prompts.push(prompt);
      return { findings: [] };
    },
  );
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
