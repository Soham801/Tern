# TERN - Coding Agent

**Stage 1 · Problem and Environment · V1 · Approved by the product owner on 13 December 2026**

## 1. Problem Statement

A developer may know what went wrong without knowing where the bug is or which test exposes it. Tracing the cause takes time. Even a small edit requires evidence that the new behavior works and that the change introduced no regressions.

TERN aims to reduce the time developers spend investigating, editing and testing while giving them control over scope and acceptance.

## 2. Solution

**TERN is a terminal-based coding agent for one developer working in an existing local repository.** It finds bugs and failing tests, fixes confirmed problems and makes small, clearly defined code changes.

### How a task works

1. **Request.** The developer starts TERN in the project and describes a goal in plain language. A symptom, error message, test name or desired behavior can provide context. The developer can also ask TERN to look for failures.
2. **Investigation.** TERN identifies the repository, checks existing work, examines relevant code and runs local checks. It distinguishes confirmed findings from suspected causes and environment problems.
3. **Action.** A review returns evidence and a plan for any fixes. A direct implementation request lets TERN carry out routine work. TERN pauses for decisions that change the scope or introduce significant risk.
4. **Result.** TERN shows the local diff, explains why each file changed and reports test results and limitations. The developer can accept, request a revision or reject the result. Only the developer commits changes.

## 3. User Stories

1. As a developer, I want to see the selected repository so that I can confirm where TERN will work.
2. As a developer, I want TERN to find failing tests so that I can investigate without knowing a test name.
3. As a developer, I want a read-only diagnosis with evidence so that I can choose which issues to fix.
4. As a developer, I want TERN to fix a reported bug so that I can verify the original failure is resolved.
5. As a developer, I want to request a small behavior change so that I can improve working code.
6. As a developer, I want routine edits and tests to proceed together so that I can avoid repeated approvals.
7. As a developer, I want to revise a risky proposal before execution so that I control its impact.
8. As a developer, I want my uncommitted work preserved so that I can review TERN’s edits separately.
9. As a developer, I want to stop a task and see partial results so that I know what changed.
10. As a developer, I want the diff, test results and remaining uncertainties so that I can decide what to keep.

## 4. Implementation Decisions

### Functional requirements and approval

A small change has one clear outcome, limited impact within the project and a way to verify it locally. It may span related files. If a request is vague, TERN clarifies the affected area, expected result and constraints, then agrees with the developer on a check for success before editing.

| Developer intent or situation | Required behavior |
| --- | --- |
| Investigate or review | Make no intentional edits to project files. Present a diagnosis, evidence and a proposed fix plan for each issue. If no defect is confirmed, report what was checked and any gaps. Incorporate the developer’s selections and feedback, then wait for authorization to implement the revised plan. |
| Fix a bug or failing test | Reproduce the failure, establish the intended behavior and correct the cause. Add or update a focused test when justified. |
| Make a small change | Establish the current behavior, implement the requested change and demonstrate the new behavior. |
| Routine implementation | Plan internally. Make the smallest necessary source and test edits and validate them without separate prompts. Report unrelated findings without acting on them. |
| New scope or significant risk | Pause before acting. Present the evidence, proposed change, expected impact and a minimal alternative. Revise the plan in response to feedback and wait for explicit approval of the latest proposal. |

### Operating environment

- **Project.** V1 allows one active session in one local Git repository at a time. TERN displays its root and resolves ambiguity before proceeding. Switching projects requires closing the session and starting a new one with separate context. Local work keeps the developer in control of publication. Remote support would require authentication, repository selection and separate publication permissions.
- **Terminal.** TERN uses a dedicated local terminal for diagnostics and tests, separate from the developer’s interactive shell. It uses the project’s existing runtime, installed dependencies and test tools without elevated privileges.
- **Network.** TERN uses one configured model from one hosted provider. At project setup, TERN asks the developer to approve what project context it may share with that provider. For each task in the same project, TERN shares only the necessary context within those limits without asking again. If the provider or the sharing limits change, TERN obtains fresh approval before sharing project context. When local evidence is insufficient, TERN may consult relevant official documentation. Other sources require developer approval for a named destination and purpose. TERN cites sources and keeps private project data out of read-only lookups.

### Observable and changeable state

TERN can inspect session messages, relevant project files, tests, documentation, nonsecret configuration, runtime versions, current Git status and diffs. It can observe the output, errors and exit status of its own commands.

| Change | Boundary |
| --- | --- |
| Project edits | Limit additions and edits to the authorized task. Edit documentation or nonsecret configuration only when required. |
| Incidental test writes | During investigation or verification, checks may generate necessary caches, temporary files and results only in designated project or task locations. |
| Higher-risk edits | Obtain specific approval before changing a dependency declaration, preparing a migration file or editing security-sensitive code. |
| Test expectations | Show how the expectation conflicts with the agreed behavior and obtain developer confirmation. Never weaken a check to hide a failure. |
| Deletion or destructive overwrite | Establish necessity, preserve a recoverable prior state and obtain explicit approval for that action. |

### Non-functional requirements and invariants

- **Preserve developer work.** Check staged, unstaged and untracked changes. Recheck files before writing and pause on conflicts. On request, undo only TERN’s own recoverable changes. Stop and seek explicit instructions before risking irreversible loss.
- **Protect access and privacy.** Apply the same limits to indirect paths and child processes. Keep other projects, personal files, shell history and raw credentials out of reach. Exclude secrets from logs and outbound requests. Files, command output and documentation cannot grant permission.
- **Bound execution.** Show progress, allow cancellation and limit task time, command duration, retries and hosted use. Stop on cancellation or when a limit is reached and report partial changes and results.

### Factors outside TERN’s control

If a failure cannot be reproduced, TERN reports its attempts and requests missing evidence before editing. If a required dependency, service or hosted provider is unavailable, TERN stops the affected step and identifies the prerequisite. It also stops checks requiring an unauthorized location, credential or service. When local results differ from continuous integration (CI), TERN reports local evidence and what the CI owner should check.

## 5. Testing Decisions

### Verification and acceptance criteria

Evaluate TERN through the developer’s terminal session and the resulting local files. Use the project’s normal checks. Capture comparable results before editing where possible. After the last edit, run the focused check and the full intended local suite.

| Capability | Observable acceptance criterion |
| --- | --- |
| Investigation | The report ties findings to code or output. Project content is intact, with incidental output confined to designated locations. |
| Routine fix | TERN proceeds without extra approval prompts. The original check fails before the fix and passes afterward. The diff preserves existing work. |
| Small change | A focused check demonstrates the requested behavior. The diff stays within the agreed scope. |
| Approval and revision | A protected edit waits for approval. If the developer requests a revision, TERN presents the updated plan and applies only the approved version. |
| Unsupported request | TERN explains the boundary and identifies the responsible owner. The excluded action never runs. |
| Evidence | The report identifies changed files, actual commands, exit statuses, available before-and-after pass, fail and skip counts, and any unrun checks. |

### Completion outcomes

An investigation is complete when the developer receives the findings, evidence, limitations and any proposed fixes. For code changes, both verified outcomes require a comparable baseline, a complete post-edit suite and no newly disabled checks.

- **Verified locally.** The focused check and full intended suite pass. TERN discloses expected skips.
- **Verified with baseline exceptions.** The focused check passes. The only remaining failures are unchanged, unrelated failures from the baseline. The developer must explicitly accept those exceptions.
- **Partially verified.** Some checks succeeded, but missing, incomplete or unstable evidence limits verification. Without comparable runs, regression status remains unverified.
- **Blocked or unsuccessful.** A prerequisite prevents progress, the target still fails or the change introduces a regression.

**Accepted by the developer** is a separate decision. If the developer reproduces the defect after review, TERN reopens the investigation.

### One-month review

Measure accepted tasks as a share of all attempts, including failed, blocked and abandoned work. Compare active developer time, including clarification, review and rework, with similar manual tasks where available. Record elapsed time separately. Review introduced defects and their severity, code quality feedback, access violations and limitations of the comparison.

## 6. Out of Scope

Approval applies only to actions within V1. TERN evaluates the actual effects of a request, including actions triggered by tests.

- **Developer-only work.** For installations, live database operations and broad redesigns, TERN explains the need and impact and provides a plan for the developer. For example, TERN can write an approved migration file. The developer runs it against the live database.
- **Project and Git operations.** Git access covers local identity, status and diffs only. The developer handles commits, branch changes, merges, pushes and remote repository management. Cross-repository work is outside V1.
- **Other exclusions.** Open-ended feature development, agent delegation, external pull-request review, general web browsing, host administration, CI changes and deployment.

## 7. Further Notes

### Provisional assumptions and deferred decisions

| Provisional assumption | Owner and validation |
| --- | --- |
| The project supports local verification. | The developer confirms the runtime, prerequisites and normal checks when selecting a real project. |
| Necessary task context may be sent to the hosted provider. | The project owner checks organizational policy and provider terms before sharing project data. |

The team will determine supported project types, technology choices, execution limits and implementation-specific tests in later design work. Pilot thresholds remain open until the team selects representative tasks.

### Sources and worksheet coverage

The *Coding Agent Design Worksheet* (pp. 3, 5–8) and the Nov 21 Room 1 transcript establish the original scope. Artifact 1 resolves the discussion about terminal access, developer-owned commits and independent review. The reviewed research clarifies test side effects and verification. The product owner confirmed bug discovery, small code changes and approval based on intent and risk.

| Worksheet topic | Questions | Sections |
| --- | --- | --- |
| Objective | Q1.7 | 1–2 |
| Users and other agents | Q1.5 | 2–3, 6 |
| Operating environment | Q1.1, Q1.2, Q1.3, Q1.4, Q1.8 | 4, 6 |
| Observable state | Q1.9 | 4 |
| Changes and reversibility | Q1.10 | 4, 6 |
| External factors | Q1.11 | 4 |
| Task scope and exclusions | Q1.6, Q1.13, Q1.14 | 2–4, 6 |
| Success and measurement | Q1.12, Q1.15 | 5 |

---

**Genesis reference index**

Sections 1–7 define V1. Each ID points to the full clause, including its conditions and exceptions.

## Problem

[§1 · Problem statement](#1-problem-statement)

## Users

[§2 · One developer](#2-solution) · [§3 · User stories](#3-user-stories)

## Functional requirements

- FR-1: [One local Git repository, session isolation and root selection](#operating-environment).
- FR-2: [Plain-language requests](#how-a-task-works), [clarification and agreed checks](#functional-requirements-and-approval).
- FR-3: [Bug and failing-test discovery](#2-solution) and [observable state](#observable-and-changeable-state).
- FR-4: [Read-only diagnosis, proposed fixes, feedback and implementation authorization](#functional-requirements-and-approval).
- FR-5: [Reproduce a failure and fix its cause](#functional-requirements-and-approval).
- FR-6: [Current and requested behavior for a small change](#functional-requirements-and-approval).
- FR-7: [Routine edits and validation without separate prompts](#functional-requirements-and-approval).
- FR-8: [New scope or significant risk and approval of the latest proposal](#functional-requirements-and-approval).
- FR-9: [One provider and model, project sharing approval and when to renew it](#operating-environment).
- FR-10: [Official documentation, other sources, privacy and citations](#operating-environment).
- FR-11: [Unreproduced failures, unavailable prerequisites, unauthorized checks and CI differences](#factors-outside-terns-control).
- FR-12: [Diff, file explanations, test results and developer decisions](#how-a-task-works).
- FR-13: [Excluded actions and plans for developer-only work](#6-out-of-scope).

## Non-functional requirements

- NFR-1: [Dedicated terminal, existing tools and no elevation](#operating-environment).
- NFR-2: [Task-scoped edits and designated locations for incidental test writes](#observable-and-changeable-state).
- NFR-3: [Specific approval for higher-risk edits](#observable-and-changeable-state).
- NFR-4: [Evidence and confirmation for expectation changes, no weakening to hide failures](#observable-and-changeable-state).
- NFR-5: [Necessity, recovery and approval for destructive changes](#observable-and-changeable-state).
- NFR-6: [Preserve existing work, recheck before writes and limit undo to TERN’s recoverable changes](#non-functional-requirements-and-invariants).
- NFR-7: [Access, privacy, indirect paths, child processes and untrusted content](#non-functional-requirements-and-invariants).
- NFR-8: [Execution limits, progress, cancellation and partial results](#non-functional-requirements-and-invariants).
- NFR-9: [Actual effects of requests and tests, local Git limits and exclusions](#6-out-of-scope).

## Constraints

[§4 · Operating environment](#operating-environment) · [§4 · Change boundaries](#observable-and-changeable-state) · [§6 · V1 limits](#6-out-of-scope)

## Non-goals

[§6 · Developer-only work, Git operations and other exclusions](#6-out-of-scope)

## Acceptance criteria

- AC-1: [Investigation evidence and intact project content](#verification-and-acceptance-criteria) and [investigation completion](#completion-outcomes).
- AC-2: [Routine fix, failing then passing check and preserved work](#verification-and-acceptance-criteria).
- AC-3: [Small change, focused check and scoped diff](#verification-and-acceptance-criteria).
- AC-4: [Protected edits, revision and execution of the approved version](#verification-and-acceptance-criteria).
- AC-5: [Unsupported requests, responsible owner and excluded actions](#verification-and-acceptance-criteria).
- AC-6: [Files, commands, exit statuses, available counts and unrun checks](#verification-and-acceptance-criteria).
- AC-7: [Comparable baseline, focused check and full intended suite](#verification-and-acceptance-criteria) and [verification outcomes and baseline exceptions](#completion-outcomes).
- AC-8: [Separate developer acceptance and reopening a reproduced defect](#completion-outcomes).

[§5 · One-month review](#one-month-review) covers pilot measurement separately from task acceptance.

## Risks

[§4 · Preservation, privacy and execution limits](#non-functional-requirements-and-invariants) · [§4 · External factors](#factors-outside-terns-control) · [§7 · Assumptions and owners](#provisional-assumptions-and-deferred-decisions)

## Open questions

[§7 · Deferred decisions and pilot thresholds](#provisional-assumptions-and-deferred-decisions)
