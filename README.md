# TERN Coding Agent

TERN V1 is a terminal assistant for one developer working in one local Git repository. Use it to investigate a failing test, fix a reproduced problem, or make a small change with an agreed check. You review the evidence, decide whether to accept the result, and handle commits and publication.

The [Stage 1 specification](spec.md) defines the scope and acceptance criteria.

## Run a first review

Use Node.js 24 and Git on your PATH. TERN uses Node built-ins, so you can run it directly after cloning. The commands below use PowerShell.

```powershell
git clone https://github.com/Soham801/Tern.git
Set-Location Tern
$ternCli = (Resolve-Path .\src\tern.mjs).Path
node $ternCli
```

Check the printed Git root. If TERN finds multiple roots, enter `confirm <number>` for the one you want. Try this read-only review in the TERN checkout, one line at a time.

```text
status
request Investigate how TERN finds local checks
answer review
answer src
answer Identify the test discovery function
answer Keep the project read-only
discover-checks
answer node --test tests/investigation.test.mjs
answer yes
review-file src/investigation.mjs discoverChecks
review-report
quit
```

The report should include a matching line in `src/investigation.mjs`. This example locates code and lists candidate checks. To execute the agreed test with its local imports, run `node --test tests/investigation.test.mjs` in PowerShell.

To review another project, change to its Git working tree and run `node $ternCli` in the same PowerShell window. TERN selects the project from the current directory. Inside TERN, use `close` followed by `open <directory>` to switch projects.

## Work with checks and edits

Start with `request <goal>`, choose `answer review`, `answer fix` or `answer change`, then answer the prompts for the affected area, expected outcome, constraints and success check.

- **Review.** Use `discover-checks`, `review-file <path> <text>` and `review-report` to inspect evidence. For a check you ran yourself, use `record-review-check` with the exact agreed command and the actual result. The report labels developer-run evidence separately.
- **Fix.** Reproduce the failure before proposing an edit. Record developer-run results with `record-fix-check` and inspect `fix-report`.
- **Change.** Capture a baseline before editing when possible. Use `record-change-check` and `change-report` to compare the results.

`propose-edit <JSON>` accepts one project-relative edit. A routine edit within scope can apply immediately. For a protected proposal, review the exact change, impact and alternative before using `approve-edit <id>`. Use `undo-edit [path]` to reverse an eligible edit. After reviewing the focused check and full suite, choose `accept-result`, `revise-result` or `reject-result`. Rejection preserves edits for review.

## Optional isolated check

`run-check` runs one agreed `node --test <relative-file>` command in a network-disabled Linux container. V1 uses Docker Desktop on Windows at its default installation path. Start the Linux engine and set `TERN_CHECK_IMAGE` to a locally cached Node image without declared volumes before launching TERN.

```powershell
docker image inspect node:22-bookworm-slim --format '{{.Id}}'
$env:TERN_CHECK_IMAGE = 'node:22-bookworm-slim'
node $ternCli
```

The runner stages only the selected JavaScript test file. Use a self-contained test for this mode. For tests that import project files or packages, run the agreed check in your own development environment and record its result. An isolated missing import can indicate a setup issue.

## Optional hosted diagnosis

Local review works without a provider. To enable hosted requests, set these environment variables in the shell that launches TERN.

| Variable | Value |
| --- | --- |
| `TERN_PROVIDER` | Provider name shown in the consent prompt |
| `TERN_MODEL` | Model identifier sent to the endpoint |
| `TERN_PROVIDER_URL` | HTTPS endpoint without embedded credentials, query parameters or a fragment |
| `TERN_PROVIDER_ALLOW` | Comma-separated categories chosen from `intent`, `worktree` and `diagnosis` |

The endpoint must accept a JSON POST containing `model` and `context`. The [hosted adapter](src/hosted.mjs) sends no authentication header. Review the recipient and sharing limits with `share`, then choose `share yes` or `share no`.

For a confirmed review failure, use `prepare-diagnosis <finding> <source:start-end> <test:start-end>` to preview the task summary, expected behavior, check result and two excerpts of up to 12 lines each. Inspect the preview for sensitive material before sending it with `reason diagnosis`. The endpoint must return a diagnosis, citations and a single-file edit in the [expected response format](src/investigation.mjs). To use a draft, start a scoped fix and submit it through the edit flow.

## Test TERN

From the TERN checkout, run the suite in PowerShell.

```powershell
node --test --test-concurrency=1
```

The live Docker test is opt-in. To include it, start Docker Desktop with the cached image described above and run the following in a fresh PowerShell window at the checkout root.

```powershell
$env:TERN_CHECK_IMAGE = 'node:22-bookworm-slim'
$env:TERN_T4_LIVE = '1'
node --test --test-concurrency=1
```

The tests use temporary Git repositories and stubbed hosted responses. Some checks require Windows or permission to create filesystem links.
