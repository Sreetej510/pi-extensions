# @sreetej510/pi-shipd-checks

A [pi](https://github.com/earendil-works/pi) coding agent extension for benchmark-test analysis and Shipd quality checks.

## What it does

For `/checks --solve`:

1. Snapshots only the current git `HEAD` into a throwaway temp directory; the source checkout is never modified.
2. Sends the exact contents of `agent_prompt.md` as each solver's sole first user message. No prompt file, task Dockerfile, `test.patch`, `solution.patch`, or uncommitted test files are overlaid into a solver workspace. The Dockerfile is used only by the harness to provision the Fargate environment.
3. Runs several configurable (default 3) independent Codex CLI (`codex exec`) solver invocations in parallel, each with its own isolated clean-HEAD workspace. Captures each solver's `--json` event trace of agent messages, commands and file changes (reasoning items are dropped). There is no test-driven repair loop, and the test patch remains unavailable until that solver exits.
4. After a solver finishes, the harness applies `test.patch` to its workspace, then runs `bash test.sh --output_path <file> base` and `bash test.sh --output_path <file> new` as an unprivileged user with a fresh writable `HOME` and cache. It captures both full logs.
5. After all solvers exit and their tests run, a read-only local Codex CLI reviewer (`codex exec --sandbox read-only`; your local `codex` login) receives an untouched clean-HEAD tree plus `agent_prompt.md`, all patch files, standalone copies of new test files, each solver's patch, and every solver's test logs. No patch is applied in the review workspace.
6. Runs the Codex CLI solvers inside one AWS ECS Fargate Spot task. A Spot interruption retries the task and resumes completed solver indexes. The solvers use your local ChatGPT Codex login (`$CODEX_HOME/auth.json`, default `~/.codex/auth.json`). Before each run the extension reads the access token's expiry and, when the login might expire (or be old enough for Codex to refresh it) before the task and its Spot retries can finish, forces a refresh through `codex app-server` first; a refresh on Fargate would rotate the refresh token and sign out your local login. The checked login is transferred through a private, server-side-encrypted S3 object and copied into each solver's private `CODEX_HOME` (`cli_auth_credentials_store=file`). Each Codex process runs under its own unprivileged UID with a private `CODEX_HOME`, a scrubbed environment (no AWS or transport variables), and `--dangerously-bypass-approvals-and-sandbox`, because Fargate lacks the user-namespace/Landlock support Codex's own Linux sandbox needs. `shell_environment_policy.exclude` keeps credential, AWS and harness variables out of every command Codex runs; the solver's commands share its UID and can read that solver's copy of `auth.json`. The temporary login copy and run objects are deleted after the task stops.
7. Posts a chat summary and logs results in `.pi/shipd-checks/<runId>/`, including `agent_steps.jsonl` per solver, and `shipd_report.json` in your project root.

The reviewer uses the embedded audit rules in `src/rubric.ts`. It checks for unfair assertions even when everyone passes and for missing coverage even when nobody passes. It distinguishes observed false passes from plausible gaps and reports setup problems separately. With a reference patch it also applies the solution rules to the comparison of implementation logic.

Gap Finder and Solution Precheck can run together, with one active run of each tool. **Parallel analysis workers** applies independently to each tool. With a limit of 4, each review can run four workers at once, for up to eight in total. Each run uses the limit in effect when it starts.

Each analysis tool runs a workflow review, an independent review of fixture assumptions and production defaults, and one read-only Pi session per paragraph of `agent_prompt.md`. Blank lines separate paragraphs. Wrapped lines, uninterrupted lists and fenced code blocks stay together. All sessions share the configured concurrency limit for that tool. Workers use embedded rules with automatic project context loading disabled. Callers can supply up to 3,000 characters of `priorDecisions` for rechecking earlier findings. Reviews run independently when omitted.

- `gap-finder` reports missing behavioral coverage in `details.testGaps`. It checks whether a specific broken implementation could pass, including cases where an unrelated guard masks the failure. Fairness rules filter proposed gaps. The tool does not audit tests for unfairness.
- `solution-precheck` reports defects in the changed implementation in `details.solutionAuditFindings`. It traces concrete inputs and outcomes, checks compatibility and compares work against HEAD. Performance findings rely on code inspection. The tool runs no benchmarks.

If workers submit candidates, a final session classifies every candidate. Expand the result to see supporting evidence and unresolved cases. Only retained findings count toward the original string arrays. `details.verification` preserves each candidate, decision, reason and duplicate link in the tool result. Both tools reason about hypothetical faults statically. They run no mutations and write no separate report.

Each run calls `create_patches.sh` and requires both outputs. Gap Finder reviews coverage in `test.patch`. Solution Precheck audits `solution.patch`. Each uses the other patch for context. Generation and capture run one at a time across these two tools. Workers and verification share immutable snapshots with file indexes and read relevant hunks through `read_review_diff` in 12,000-character pages. Unrelated working tree files are excluded from automatic discovery.

If a worker finishes without submitting a valid report, it gets one follow-up in the same session within the original timeout. Provider errors, cancellation and timeouts skip this follow-up. A missing report fails the review. The error identifies the stage, model and available stop or failure category, including overflow recovery failures removed from the session history.

`quality-check` consumes Shipd tokens. Run one invocation per challenge at a time.

## Commands

`/checks --solve` runs the benchmark using `agent_prompt.md`; it requires `create_patches.sh`, that prompt file, and `Dockerfile`. Like the `quality-check` tool, it first runs `create_patches.sh` in the working directory to create `test.patch` (which supplies `test.sh` and the test files) and `solution.patch`, and stops if the script fails or does not create `test.patch`. The solver sees only clean `HEAD` plus the prompt text; the harness applies `test.patch` after the solver exits. `solution.patch` is not required by the solver; when present, the local reviewer receives it as our reference solution: it stays context only for the fairness review, and the reviewer also compares its non-test code logic with every solver's patch and lists, under "Suggested improvements to our solution", edge cases or logical errors a solver handles correctly that ours does not (no tests, docs, or style). `/checks --config` is separate and configures the Codex solver, reviewer and analysis settings. Both analysis tools are enabled per project with `/analyze:on`.

The reviewer independently checks each solver's prompt compliance, prioritizing agents that passed both base and new tests. The `Test gaps` section in `fairness_review.md` and `shipd_report.json` identifies incorrect solutions that slipped through, cites the solver and test code responsible, and proposes fair public-behavior tests to catch them. It also examines required coverage even when all solvers appear compliant. These findings are based on read-only analysis of the patches, clean HEAD, and recorded test results.

| Command | Effect |
|---|---|
| `/checks` | Open a menu for config or solve |
| `/checks --solve` | Run isolated Codex CLI solvers and base/new tests, then review test fairness, solver prompt compliance, and test gaps |
| `/checks --config` | Configure Solver model, Codex solver effort, solver and test timeouts, parallel agent count, the Codex reviewer, and the analysis tools |
| `/shipd:auth` | Open a browser for first-time Shipd sign-in and save the session |
| `/shipd:link <url>` | Save the Shipd job link for the current chat session |
| `/analyze:on` | Enable `gap-finder` and `solution-precheck` for the current project |
| `/analyze:off` | Disable `gap-finder` and `solution-precheck` for the current project |

**Shortcut:** `Ctrl+Shift+X` cancels an in-progress `/checks` run, stopping its active Fargate task or local Codex review. A cancelled run skips final report writing.

## Configuration

`/checks --config` opens the row-based settings menu with two sections:

- **Solver**: Solver model (`gpt-6-luna`, `gpt-6.2-sol`, or `gpt-6.3-astra`; default `gpt-6.2-sol`), solver effort (`low`, `medium`, `high`, `xhigh`, or `max`), one-shot timeout (10–90 minutes), test timeout per suite (5–60 minutes; default 15; the base and new test runs after each solver each get this limit), parallel agent count, and the Codex reviewer model (default `gpt-6.3-astra`), effort (default `high`), and timeout (10–60 minutes; default 20), stored under `solverReview` in `checks-config.json`. Solver effort defaults to `low` when unset and is passed to Codex as `-c model_reasoning_effort=<level>`. Any other Codex model ID saved in `checks-config.json` is passed through unchanged; Claude aliases saved by earlier versions map to `gpt-6-luna` (`haiku`), `gpt-6.2-sol` (`sonnet`) and `gpt-6.3-astra` (`opus`). Diffs, agent output, `agent_steps.jsonl` traces, base/new logs, and the local reviewer assessment are saved under `.pi/shipd-checks/<runId>/` and summarized in `shipd_report.json`.
- **Analysis Tools** enable both reviews per project. **Analysis model** and **Analysis thinking level** control the parallel workers and default to the current Pi settings. **Synthesis model** and **Synthesis thinking level** control the final verification pass. Both follow the analysis settings by default. You can set a different thinking level even when both stages share a model. Both model pickers list only Pi’s scoped models. The per-session timeout is 10–60 minutes (default 15) and the parallel worker limit is 1–8 (default 4).

For each Codex solver, `shipd_report.json` records the CLI-reported input/cached-input/output/reasoning token totals, the final and peak request-context token counts, the model context-window size and utilization, and the model-request count. Context sizes come from the `token_count` events in the solver's Codex session rollout (each request's input tokens, cached tokens included), which is written to the solver's private `CODEX_HOME` and deleted with it. `totalTokens` subtracts reasoning tokens from raw input-plus-output, and the raw total is recorded alongside it. The local Codex reviewer records the CLI-reported usage. Per-agent, reviewer, and aggregate usage appears once under `solverTokenUsage`; `solverRunSummary` contains outcomes, aggregate test counts, and per-suite JUnit counts, while `solverReview` contains the assessment and reviewer model settings.

AWS credentials stay local. Configure the AWS CLI profile, then set `AWS_PROFILE`/`AWS_REGION` (or add
`fargate.awsProfile`/`fargate.region` to `checks-config.json`). The runner discovers the default
VPC, public subnets, security group, ECS cluster, and an account-scoped private S3 bucket unless
explicit IDs are configured. It uses the `FARGATE_SPOT` capacity provider only; there is no
On-Demand fallback. Spot interruptions are retried according to `fargate.maxRetries`.

### Fargate setup

1. Create a dedicated, least-privilege IAM user in the AWS Console (do not use root), create an
   access key under **Security credentials**, and save it locally in
   `%USERPROFILE%\\.aws\\credentials`—no AWS CLI is required:

   ```ini
   [shipd-static]
   aws_access_key_id = YOUR_ACCESS_KEY_ID
   aws_secret_access_key = YOUR_SECRET_ACCESS_KEY
   ```

   Use `"awsProfile": "shipd-static"` in the checks config. The AWS SDK reads this file directly.
   Keep it outside the repository, rotate the key periodically, and never paste it into chat or
   commit it. The IAM user needs the runtime ECS, S3, EC2-discovery, STS, and `iam:PassRole`
   permissions for the configured task/execution roles.

   Alternatively, AWS CLI browser login/SSO profiles work and are automatically refreshed by the
   SDK; CLI setup is optional.

2. Create an ECS task role with this trust policy (`ecs-tasks.amazonaws.com`) and an inline S3
   policy. Use an explicit bucket name so the policy stays narrow:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Action": ["s3:GetObject", "s3:PutObject"],
       "Resource": "arn:aws:s3:::BUCKET_NAME/runs/*"
     }]
   }
   ```

   The task role is recommended for long-running jobs because temporary presigned URLs can expire
   while dependencies or agents are running; it is needed if a run may exceed the URL lifetime.

3. Create an ECS execution role trusted by `ecs-tasks.amazonaws.com`, attach the AWS-managed
   `service-role/AmazonECSTaskExecutionRolePolicy`, and create the CloudWatch log group. The
   execution role is used for `awslogs` and image startup; the task role is used for S3 data.

4. Add the role ARNs and bucket to `~/.pi/agent/checks-config.json`:

   ```json
   {
     "fargate": {
       "awsProfile": "shipd-static",
       "region": "us-east-1",
       "bucket": "BUCKET_NAME",
       "taskRoleArn": "arn:aws:iam::ACCOUNT_ID:role/pi-shipd-checks-task",
       "executionRoleArn": "arn:aws:iam::ACCOUNT_ID:role/pi-shipd-checks-execution",
       "logGroup": "/aws/ecs/pi-shipd-checks",
       "resourceProfile": "medium",
       "adaptiveResourceProfile": true,
       "maxRetries": 1
     }
   }
   ```
   `cluster`, `subnetIds`, and `securityGroupId` are optional when a default VPC is available.
   With `adaptiveResourceProfile: true`, solver-gap runs use `resourceProfile` initially and adapt
   on later runs (unless `projectProfiles` already overrides the repository). They upgrade when
   normalized CPU is at least 95% for more than seven minutes, downgrade when CPU is at least 95%
   for under two minutes, and otherwise retain the profile. Only the selected next profile is
   written to `projectProfiles`; CPU telemetry is included in `shipd_report.json` for Codex
   benchmark runs, but no telemetry history is retained. Quality patch prechecks always use the `medium`
   profile and do not update adaptive sizing. Set `projectProfiles` to override solver-gap
   resources per repository: `{"C:/path/to/repo":"large"}`.

5. Install the Codex CLI (`npm install --global @openai/codex`) and sign in once with `codex login` using your ChatGPT account, keeping the default file credential storage so `~/.codex/auth.json` exists. Before each run the extension checks that login and refreshes it with `codex app-server` when it might expire or be refreshed during the run (the run window is at least an hour and covers the task timeout and every Spot retry). The runner transfers the login through a private, server-side-encrypted S3 object, does not place it in the ECS task definition or bootstrap JSON, and deletes the local temporary copy and run object after the task stops. If the refresh fails, run `codex login` again. The worker installs `@openai/codex` with `npm`, so the project image needs Node.js. Configure the Solver model, thinking/effort level, count, and solver and test timeouts in `/checks --config` (the Fargate task may run for the solver timeout plus two test timeouts plus 30 minutes of setup slack), then run `/checks --solve`. Projects need `Dockerfile`, `agent_prompt.md`, and `create_patches.sh`, whose `test.patch` should add `test.sh` with `--output_path <file> base` and `--output_path <file> new` modes. A task role is required for runs that may exceed the 55-minute pre-signed URL lifetime; configure it before using longer solver timeouts.

Use `/analyze:on` and `/analyze:off` to control both analysis tools per project. The
enabled project list is stored alongside the other settings in `~/.pi/agent/checks-config.json`.

The patch precheck always uses the `medium` Fargate profile. It applies `test.patch`, creates isolated workspaces with and without `solution.patch`, and runs the base suites concurrently in both workspaces followed by the new suites concurrently in both workspaces. It requires
`./test.sh base` to pass, requires every `./test.sh new` testcase to fail or error individually (with no suite-level error)
before `solution.patch`, then requires both base and new suites to pass after the solution patch. Pytest subtest totals are not treated as passing testcase records; emitted `<testcase>` statuses and explicit `SUBPASSED` records are used for the pre-solution invariant. A failed precheck aborts
before Shipd is opened and includes the Linux platform, a human-readable phase, and failed/errored test names in the tool error.



```json
{
  "enabledProjects": ["/path/to/project"]
}
```

Use ↑/↓ to select a row and Enter/Space to change it. Settings are saved to `~/.pi/agent/checks-config.json`; solver
settings are nested under `solverGap`, the solve reviewer under `solverReview`, and the analysis tools under `analyzeGap`.

## Install

```bash
npm install -g @sreetej510/pi-shipd-checks
```

Then add it to your pi `settings.json`:

```json
{
  "packages": ["npm:@sreetej510/pi-shipd-checks"]
}
```

Or, for local development, point at the entry point directly:

```json
{
  "extensions": ["/absolute/path/to/pi-extensions/extensions/pi-shipd-checks/src/index.ts"]
}
```

## File layout

| File | Responsibility |
|---|---|
| `src/index.ts` | Extension entry point: message renderer, cancel shortcut, command registration |
| `src/submit.ts` | `quality-check`: Playwright draft syncing, Shipd's staged checks, scheduled polling, and report extraction |
| `src/command.ts` | The `/checks` command: argument parsing, `--config` flow, run orchestration |
| `src/agents.ts` | Runs the `--solve` benchmark review through the local Codex CLI |
| `src/analyze.ts` | Read-only Pi sessions for gap-finder and solution-precheck |
| `src/codex-cli.ts` | Read-only local Codex CLI runner for the solve reviewer |
| `src/codex-auth.ts` | Checks the local Codex ChatGPT login before Fargate runs and forces a refresh through `codex app-server` when needed |
| `src/solvergap.ts` | Benchmark artifact-directory constant |
| `src/fargate-docker.ts` | Supported Dockerfile parsing for remote solver setup |
| `src/fargate-runner.ts` | ECS Fargate Spot/S3 orchestration for Codex CLI benchmark runs and patch-prechecks; retries and cleanup |
| `src/fargate-worker.ts` | ESM worker that runs isolated Codex CLI solvers or patch prechecks in the shared task |
| `src/resource-usage.ts` | Container CPU sampling for adaptive profile selection |
| `src/prompts.ts` | Focus-reviewer and `--solve` reviewer prompt text |
| `src/tools.ts` | Report-submission tool for the focus reviewers |
| `src/rubric.ts` | Embedded guidelines/fairness rubric text + per-role section loaders |
| `src/roles.ts` | The 3 reviewer roles (description/tests/solution) metadata |
| `src/report.ts` | `shipd_report.json` load/merge/summary logic |
| `src/config.ts` | `~/.pi/agent/checks-config.json` + `settings.json` helpers (models, reasoning efforts, shell path) |
| `src/git.ts` | Clean, non-mutating git `HEAD` snapshot into a scratch directory |
| `src/progress.ts` | Progress-bar widget rendering |
| `src/state.ts` | Shared "run in progress" / cancel state between the command and the shortcut |
| `src/types.ts` | Shared TypeScript types |

To change reviewer strictness or wording, edit `prompts.ts`. To change the rubric/fairness text
itself, edit `rubric.ts`. Agent result-submission tools are defined in `tools.ts` and wired up in `agents.ts`; direct
extension tools are registered from their feature modules and synchronized in `tool-sync.ts`.

## Development

```bash
npm install
npm run --workspace @sreetej510/pi-shipd-checks check     # biome + typecheck
npm run --workspace @sreetej510/pi-shipd-checks test:analysis
npm run --workspace @sreetej510/pi-shipd-checks format
```
