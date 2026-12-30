# Maintaining Pi Factory

Start in [index.ts](index.ts). Pi loads this extension once, registers tools and commands, and calls [`startSession`](pi/session.ts) for the active session branch. Each branch gets a `Factory` for live work and a `SessionState` reconstructed from Pi history. Tool handlers call `getFactory()` at execution time so switching sessions cannot leave them pointing at an old job.

For installation, model configuration and examples, see the [user guide](README.md). The [harness map](../HARNESS.md) explains how Factory and Pi Memory communicate.

## How a request moves through the harness

```text
pi-factory → launch.mjs → index.ts → pi/session.ts → pi/journal.ts → core/state.ts
                            │
                        pi/tools.ts
                            ├── delegate, await_results, ask, message, cancel → core/factory.ts
                            ├── workflow → core/workflow.ts → core/workflows/ → workers through core/factory.ts
                            ├── work → core/work.ts → requests, decisions and dependencies
                            ├── job → pi/job-tool.ts → core/operations.ts → core/jobs.ts
                            └── inspect → core/views.ts

core/factory.ts → core/assignments.ts → validated inputs, scope and workspace
                → core/scheduling.ts → execution slot across the session tree
                → pi/child-session.ts via FactoryHost.execute → child Pi session
core/jobs.ts    → workspace/patches.ts and workspace/git.ts → local worktree
core/state.ts   → journal entries (pi/journal.ts maps Pi session entries) and artifact files
pi/session.ts   → SessionState.subscribe → notifications, status, memory events and finished-job reports
```

The root and each domain lead use the same tools and job operations. [core/permissions.ts](core/permissions.ts) decides which ones each actor may use. A worker still runs a normal Pi session, with fewer tools and a smaller prompt.

For `pi-factory ui`, [ui/server.ts](ui/server.ts) serves the browser client on loopback. [ui/workspace.ts](ui/workspace.ts) binds the same extension to one public Pi SDK session in live RPC mode. [ui/projection.ts](ui/projection.ts) reads the selected branch, Factory records and public session events. A refresh never prompts an agent. Answers use the same path as `/answer`. [ui/settings.ts](ui/settings.ts) validates edits through the shared configuration parser and checks the file revision before replacement.

## Live coordination

The [Factory operating policy](OPERATING-POLICY.md) defines agent responsibilities, intake, cost and safety rules. Its compact live instructions come from [lead.md](roles/lead.md) and [shared.md](prompts/shared.md). A workstream is an outcome name on a task, independent of the job and run tree. `schedulingNote` records why a task runs now or waits. Both fields survive journal replay and stay outside the verification digest. [The board](ui/client/board.ts) groups by that name with a job or General fallback for legacy entries. A live edit requires inferred, inherited or explicitly named work. Read-only exploration can stand alone.

[Workstreams](ui/client/workstreams.ts) indexes each snapshot by task, job, decision and owner. Filters select entire streams. Counts and ordering come from those records, and only expanded rows build task cards. [Board view](ui/client/board-view.ts) updates the roster, lanes, controls, activity and composer independently. Record keys anchor focus and scroll through updates. All board preferences live in the current browser view.

Each screen has at most two levels. [Details](ui/client/details.ts), [tree](ui/client/tree.ts), [activity](ui/client/activity.ts) and the [inbox](ui/client/inbox.ts) show what the operator needs now, and `fold` in [common.ts](ui/client/common.ts) puts the rest one click away. A closed row says what is inside, and the app records each choice on the click, so a live update cannot undo it. Failed or outdated checks, rejections, blocked deliveries, questions and unreviewed patches are never folded. `standing` and `tally` give every screen the same words for what became of an agent.

[Strata](ui/client/strata.ts) requests data only when opened. [Context](ui/context.ts) separates a configured preview from the last observed request in this runtime. The observer retains system sections and applicable files in process memory. It never writes another prompt history. [Instructions](pi/instructions.ts) reads trusted lead preferences independently of the optional memory extension. Operator queries and revision-checked edits cross the local event bus. The memory package owns project and chat checks, eligibility, index updates and citation resolution.

The unit of ownership is one selected Pi branch. A **work item** identifies a requested outcome across revisions and retries. A **job** owns the local integration branch. Several items can share one job. A **run** is one attempt with a fixed parent, optional work and job IDs, permissions and input pins. A **decision** links affected items to exact waiting question IDs. An **operation** is a queued job action with an independent cancellation signal.

| Choice left to the agent | Invariant enforced by Factory |
| --- | --- |
| Amend, split, prioritize or defer | Stable work IDs, acyclic dependencies and immutable request revisions |
| Investigate directly, send scouts, seek a review or use a fresh execution lead | Separate child sessions, narrow capabilities, explicit artifact grants and fixed write scopes |
| Decide locally or escalate a group of questions | Steering is distinct from answering. A reply must still match the waiting question. An open decision blocks affected admission and finish. |
| Choose which edits to combine and when to verify | Job-targeted operations run serially per branch. Acceptance checks the patch and scope. A commit requires a matching verification tree and current requests and answers. |

The chat is available between lead turns. In TUI and RPC, the root returns after dispatch. Only children use blocking collection. [notifications.ts](pi/notifications.ts) holds events during a lead turn and batches direct results, unresolved direct questions and terminal operations for 75 ms once idle. A live lead may set `delegate.notify` to `batch`. Routine successes wait for the other direct members of the same dispatch, with a deadline 30 seconds after the earliest held completion. Questions, blocked siblings, failed or stale checks and findings release the group. Other dispatches remain independent. Before sending, it rechecks whether the lead already collected a result, answered a question or forwarded it to the user. Pi gets a hidden follow-up that can wake an idle lead. Delivery of the custom message marks its completed runs collected. Status rendering, queue changes and usage receipts never initiate inference. The foreground flag, print and JSON retain the root settlement hook.

[work.ts](core/work.ts) holds pure queries over recorded work (`blockers`, `workVersion`, `assertReadyToFinish`) and the `WorkCoordinator`, `factory.work`, which owns every change to work items and decisions. It keeps original requests and subsequent amendments available as exact artifacts. A live job and its first work item share one requirements artifact, and children pin its latest revision once. Amendments are granted to live owners, and races with completion are reported. Answers produce decision artifacts, resume waiting children and reach the next fresh assignment. Descendants inherit work ownership. Their direct parent chooses which additional evidence to pass down. A cancelled prerequisite reads as `<id>:cancelled` until the lead replaces the dependency, and new links to cancelled work are rejected. Deferred work never blocks a job's finish. The commit releases it from the job so a later job can take it. Unbound work completes by citing an artifact. The impact view matches changed paths, declared scopes and transitive input revisions. It is advisory. Git validates actual patches.

`Factory.steer` and `Factory.answer` are separate. Steering never answers a question. An answer must name the open question ID of a direct child. `Factory.message` routes the tool and `/message`: an explicit question ID answers, and a foreground parent without one answers its waiting direct child.

[scheduling.ts](core/scheduling.ts) admits eligible runs from one pool. Low, normal and urgent start at 0, 2 and 4 points. A prerequisite gets one extra point, and every 30 seconds waiting adds a point. Ties retain queue order. Questions and result waits release slots. A steering message wakes a waiting owner. The slots subscribe to recorded work, decision and job changes, and admit once per burst. No caller schedules by hand. Live edits allocate a worktree only after admission and share a snapshot per batch. `Factory.execute` checks `obsoleteEdit` at initial admission and after checkout, using the latest grants. An obsolete edit returns a cancelled result to its parent without running the model. The ordinary release check protects any changes made during checkout. Slot reacquisition inside a live session bypasses this startup check. Patch acceptance repeats the revision check unless recovering a pending write. A dependency orders work. To share code, use a common job, an explicit base or an evidence reference.

[operations.ts](core/operations.ts) runs one promise chain per job. Each action checks its own preconditions when it starts. Verification compares the digest of requests and decisions after the command, and finish requires a current check, so an unrelated amendment never fails a queued accept. A failed predecessor stops already queued successors. One cancelled before it started does not. New actions can follow an inspected failure. `reject` and `snapshot` on an idle branch return their result in the same tool call and are marked `awaited`, so they raise no notification. A verification names its running operation, so memory attributes late evidence to the chat that queued it. A short commit guard protects the final transition. `Factory.assertJobOpen` combines it with the stopped-session and finished-job checks. Changing the selected job cannot retarget in-flight work. The existing pending-write protocol handles interrupted patch application.

`host.live` selects one behavior, and Factory names each policy that follows from it: `detachedLead`, `tracksWork`, `baseAtAdmission`, `requiresDisposition` and `escalatesQuestions`. Search for those names instead of the flag.

On session shutdown Factory cancels its tasks and waits for cleanup. On replay the reducer reconstructs state without invoking a provider or resubmitting a command. Unfinished operations and runs appear as interrupted. An unanswered decision stays pending. A later answer remains available to a replacement even when the original session is gone. Pi tree navigation is blocked while live tasks own workspaces.

## Ready-made workflows

A workflow is a child run whose executor is code. `Factory.execute` calls [`runWorkflow`](core/workflow.ts) when an assignment names one, and the host's model runner otherwise. Everything else about the run is ordinary. It has an ID, a private worktree, a parent, pins, questions, a report and at most one candidate patch. Its workers are its own child runs, so scopes, patch acceptance, cancellation and cost attribution need no second implementation. Notifications only follow the lead's direct children, which is why one workflow causes one wake.

[define.ts](core/workflows/define.ts) holds the fields a lead can send and the `Workflow` shape. Each workflow has one file in [workflows/](core/workflows/) that states when to use it, which fields it needs, its default roles and workspace, and its steps. The [tool](pi/workflow-tool.ts) builds its description from those definitions. The steps only use `WorkflowRun`. [runs.ts](core/workflows/runs.ts) says which runs work for a workflow. Limits, totals, the board and overlap warnings all ask it, so a workflow stands for its workers everywhere the lead looks.

| Step | What the engine guarantees |
| --- | --- |
| `agent` | Starts one worker with the workflow's current pins and returns an outcome. A failed, refused or skipped worker is an outcome and never an exception. Limits are checked before each start. Changes in a review or experiment copy are saved as a patch, because the copy is thrown away |
| `check` | Runs a command in a worker's copy and saves the output as evidence. One check runs at a time per workflow |
| `verify` | Records a check on the workflow's own patch. It reuses a result only for the same command and tree |
| `problem` | Says why an attempt cannot be kept. It covers a failed worker, no changes, changed tests or check settings, and a failed check |
| `merge`, `discard` | Accept a patch, or mark a run `unused` with the reason. An unused run never counts as rejected work |
| `ask` | Asks the parent. A run can have one open question, so workers and the workflow take turns. `Factory.ask` withdraws a question once its asker is gone |

- The whole run waits outside the execution slots. A workflow holding a slot would block its own workers at a limit of one.
- `resolveProfile` gives a workflow an internal profile with the starter's team and callable roles, but without the `workflow` capability. It also removes that capability from every child of a role that lacks it. `assignmentBatch` requires it to start a workflow, whichever way the assignment arrives. Nothing under a workflow can therefore start another, even when its workers are domain leads.
- The first worker of each kind starts alone. Its siblings follow after its first response or five seconds, so they can reuse the cached start of its prompt.
- A worker can owe data in a set format through `assignment.output`. `submit_result` carries the schema, Pi rejects a mismatch in the same turn and the engine checks it again. The saved report keeps the data and the journal does not.
- `settle` gives every leftover patch a decision, because a parent cannot finish without one. After a success it removes unused, review and experiment copies. After a failure it keeps them all.

To add a workflow, write one file, add its name in [define.ts](core/workflows/define.ts) and register it in [index.ts](core/workflows/index.ts). Give it a situation that no other workflow covers, and test one success and one case where nothing worked. Every entry lengthens the lead's tool description, so remove one that the report shows nobody uses.

## Host boundary

`core/` and `workspace/` import nothing from Pi. They depend on Git, Node, `yaml` for role files and two ports. `FactoryHost` runs a child, runs a verification command and reports new lead checks. The journal is the list of `JournalEntry` records a `SessionState` replays, plus the `append` callback for new changes. The adapters under `factory/pi/` handle child sessions, tools, the user dialog, slash commands, lead usage measurement and the mapping to Pi session entries. Another runtime, such as one child process per assignment, is a second implementation of `FactoryHost.execute` and does not change the core.

## Where to make a change

| Question | Start here |
| --- | --- |
| How does Pi load this extension? | [bin/pi-factory](../bin/pi-factory) resolves the launcher path. [launch.mjs](launch.mjs) selects the lead defaults and invokes the pinned npm Pi. [setup.sh](../setup.sh) installs dependencies and the launcher. |
| What can a model ask for? | [pi/tools.ts](pi/tools.ts) registers the tools, words each one for the actor that reads it, and asks the user for the root. [pi/job-tool.ts](pi/job-tool.ts) derives the allowed fields and help from `jobRules`, then dispatches the action. |
| What does a role permit? | [roles/](roles/) defines the built-in profiles, one markdown file each. [core/config.ts](core/config.ts) loads them, user overrides and shared paths. [core/permissions.ts](core/permissions.ts) narrows capabilities for the workspace and lists allowed actions. [pi/workspace-tools.ts](pi/workspace-tools.ts) routes file and shell calls. |
| Which fields are saved or passed to a child? | [core/contracts.ts](core/contracts.ts) defines the assignment schema, job, run, result, artifact and session entry types. |
| How does an assignment start, finish or stop? | [core/assignments.ts](core/assignments.ts) resolves inputs, scope, profile and worktree. [core/scheduling.ts](core/scheduling.ts) manages priority and aging across execution slots. [core/factory.ts](core/factory.ts) owns live tasks, parent relationships, collection, questions, steering and cancellation. |
| Where do model calls happen? | [pi/child-session.ts](pi/child-session.ts) starts a Pi SDK session per child with Pi's public `DefaultResourceLoader`, selects its model, records usage, settles questions and results, and returns a missing result or out-of-scope edits to the child for repair. Pi runs the root conversation. |
| Where do I change instructions or context size? | Role instructions are in [roles/](roles/). Shared prompt text and follow-ups are `## key` sections in [prompts/](prompts/), read by [pi/prompts.ts](pi/prompts.ts) with `{name}` placeholders. A missing or unknown section stops startup, and headings inside a section use `###`. [pi/context.ts](pi/context.ts) selects sections for each role and workspace, gives the root its identity, projects stable previews of routine output and defines the `submit_result` tool that ends a child's turn. [pi/brief.ts](pi/brief.ts) writes the assignment and shares out the preview allowance. [core/views.ts](core/views.ts) prepares summaries, inspection results and continuation data. |
| How does a workflow run, and how do I add one? | [core/workflow.ts](core/workflow.ts) is the engine and [core/workflows/](core/workflows/) has one file per workflow. [pi/workflow-tool.ts](pi/workflow-tool.ts) offers them to leads. See [ready-made workflows](#ready-made-workflows). |
| What makes work eligible for a commit? | [core/jobs.ts](core/jobs.ts) creates and reopens jobs, publishes snapshots, accepts or rejects candidates, verifies and finishes. |
| When are worktrees removed? | `releaseWorktree` in [workspace/git.ts](workspace/git.ts) removes a child's worktree once its patch is accepted or it changed nothing. [core/cleanup.ts](core/cleanup.ts) coordinates live cleanup at lead settlement, selection or operation changes and shutdown. New workspace access waits for cleanup. It also plans and applies the operator's `/prune`. `Factory.workspaceFor` restores a committed job's worktree from its branch on demand. |
| How are files protected and patches applied? | [workspace/scope.ts](workspace/scope.ts) checks paths. [pi/workspace-tools.ts](pi/workspace-tools.ts) passes Pi's write and edit tools file operations that check the exact resolved target before writing. [workspace/git.ts](workspace/git.ts) manages worktrees, shared links, private indexes and commits. Every Git call is asynchronous because the lead and all children share one process. [workspace/patches.ts](workspace/patches.ts) captures, checks and applies diffs. |
| How does resume work? | [core/state.ts](core/state.ts) records and replays journal entries, indexes children, checks artifact access and detects superseded inputs. A run is journaled in full once, then as `runUpdate` deltas that also carry usage totals accumulated since the last record. `runRecords` in [core/contracts.ts](core/contracts.ts) folds both forms for readers of raw history. [pi/journal.ts](pi/journal.ts) turns the selected Pi branch into those entries. |
| Where are slash commands and status lines? | [pi/terminal.ts](pi/terminal.ts) registers slash commands and renders interactive state. |
| Where do job totals and the agent tree come from? | [core/report.ts](core/report.ts) attributes child usage and summarizes runs from measured lead totals. [pi/report.ts](pi/report.ts) measures the lead from Pi messages, formats pages and sends the report to the current Pi mode. |

## Changing a role or tool

For a new specialization, extend an existing profile in `factory.json`. A new built-in role is a new file in [roles/](roles/). Give either one a `purpose`, because leads choose a role by that line. For example, the [user guide](README.md#profiles-and-delegation) defines an API reviewer. No new agent loop is needed.

For a new job action, put permissions, field names and help together in `jobRules`. Implement the action in [core/jobs.ts](core/jobs.ts) and add its dispatch and any new argument types in [pi/job-tool.ts](pi/job-tool.ts). The `JobAction` type comes from the rules. Check an allowed role and a denied role in [permissions.test.ts](test/permissions.test.ts).

For example, a default worker has `edit` and `verify`. Its `job` tool offers `publish`, `snapshot` and `verify`. It cannot accept a patch or select a job. A read-only assignment retains `publish` and removes snapshot, verification, file writes and shell access.

## Follow one patch

Suppose a user asks for a pagination fix. A **job** owns the task branch and its worktree. An **assignment** describes what to do. A **run** is one execution of that assignment. The root actor is the constant `LEAD`. Every child, including a domain lead, acts under its own run ID. Choosing a profile changes its capabilities and instructions. It does not change its parent.

1. **Create the job.** The `job` tool calls `jobs.create`. It branches from committed `HEAD` by default, stores the original requirements as an artifact and selects the job. Root reads now use the job worktree.
2. **Decide whether to review.** The lead can publish a plan and give a reviewer its exact revision, such as `a-123@1`. When a new revision appears, the earlier review keeps its original input and is marked stale. A small live fix may use a single worker without a separate review.
3. **Delegate the edits.** `Factory.dispatch` prepares up to four assignments concurrently. `assignmentBatch` pins the parent job, validates shared references once, narrows inherited scope and memoizes one snapshot for editable children. Snapshot reviews of a specific tree use a separate base per tree. A launch failure preserves its index in the response. Each successful child has its own run ID. The operator sets the child models in `factory.json`. Both the schema and `resolveProfile` exclude per-assignment model overrides and the root profile is reserved.
4. **Answer questions and collect evidence.** `childRunner` sends a fresh assignment. `Factory.ask` wakes the direct parent. `collect` returns questions early. While a child waits on either operation, `ChildSlots` releases its slot and reacquires it before execution resumes. `message` can answer or steer, and a direct parent can grant accessible input revisions. `currentInputs` overlays these pins on the initial assignment. Reports and patches use the current pins, while prior artifacts keep their original dependencies. `settle` returns missed results through `promptUntilSettled` or the root’s `agent_before_settle` hook. In live mode a repeatedly ignored question escalates to the next parent. Only foreground mode supplies a fallback.
5. **Decide on the patch.** `jobs.reject` records a reason and retains the worktree. A new assignment can link back with `reassigns` to a direct child in the same job. The link is for reporting only. `jobs.acceptAll` stops on the first error. `acceptAndVerify` runs one combined command only after a full batch succeeds. `jobs.accept` checks direct parentage, job, scope and artifact digest. `prepareIntegration` rejects overlapping paths and tests the patch using a private Git index. The parent records the intended trees, applies the same bytes and records the resulting tree. A domain lead combines its own children's work this way before offering one candidate to its parent.
6. **Verify and finish.** `Factory.withVerification` reserves the job or child before the first asynchronous Git call. `jobs.verify` clears the previous pass and keeps that reservation until it records the new evidence. It records the command, output and Git tree. Success requires a zero exit and unchanged tree. `jobs.finish` checks the exact configured command for the original repository root when present, checks for live children and pending writes, then `commitVerifiedTree` checks the tree again before and after a local commit. A child's passing check applies only to that child's tree.
7. **Deliver a verified commit.** [core/delivery.ts](core/delivery.ts) reconciles recorded intent with the session grant, current operator settings, verified Git history and remote state. [workspace/remote.ts](workspace/remote.ts) limits transfers to the matching origin. [workspace/github.ts](workspace/github.ts) reads reviews and checks and [pins the PR head for merge](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request). [core/integration.ts](core/integration.ts) checks a changed base in an isolated worktree. The job journal records each stage, so a retry can recognize an existing PR or a completed merge without repeating it. A closed session stops polling.

The root gets a structured Factory section through `before_agent_start`. `leadIdentity` replaces Pi's default introduction there and keeps the rules other extensions attach to their tools. Children use a separate resource loader with only trusted workspace-root `AGENTS.md`, their role and assigned evidence. `assignmentPrompt` separates what binds a child from what only informs it. Requirements and plans bind when the root or a delegating run wrote them. Everything else sits in a block whose tag carries a hash of its text, so the text cannot close it. The 4,500-character preview allowance is shared across inputs. For a long plan with a later scoped path or reference, the worker sees the introduction and the relevant excerpt with its offset. Extra context providers run through `context_with_system` so automatic memory stays out of traces. `inspect` retrieves complete artifacts or pages of earlier output.

The three workspace modes share the same execution loop. A `read` child uses its parent's directory without write or shell tools. A `snapshot` child gets a detached worktree for isolated checks and cannot offer a candidate. An `edit` child can offer changes for acceptance. Shell commands run with the host user's permissions.

## State and recovery

| Location | Contents and lifetime |
| --- | --- |
| `Factory.tasks` | In-process promises, abort controllers, steering callbacks and pending answers. These disappear when the session ends. Recorded questions stay on the run. |
| Selected Pi session branch | `factory.v1` changes replace individual job, run, artifact or selection records. `factory.work.v1` changes replace work, decision or operation records. Pi usage entries identify the run in `note`. Replay marks unfinished runs and queued commands interrupted. |
| `<agent-dir>/factory/<session-id>/artifacts/` | Exact plans, patches, reports and verification output. A public reference is `id@revision`. The stored `Artifact.reference` and `Candidate.patch` fields are file paths. |
| `<agent-dir>/factory/<session-id>/traces/<run-id>/` | Child Pi sessions. Use `inspect` with the run ID and `trace: true` to investigate a response. |
| `<agent-dir>/factory/<session-id>/worktrees/` | Branch worktrees named by job ID and private worktrees named by run ID, each with symlinks to the configured `shared` paths. Pi history navigation leaves these files in place. `/prune` removes settled ones. A committed job's worktree is a cache of its branch. |

A **commit** records history. A **tree** identifies file contents and modes. A pending acceptance stores two tree IDs on the child run. Retry acceptance in the same parent worktree when it matches `before`. If it already matches `after`, the retry records success without rewriting files. A third tree stops recovery for inspection. Rejecting the run then abandons the pending write without touching files. Rejection refuses once the tree matches `after`. An interrupted domain's private worktree remains available for recovery and cannot be accepted directly by the root.

### Updating a run safely

Treat a `Run` as a snapshot. The initial record can already be outdated by the time a model or shell command returns. Use `state.updateRun(id, { check })` to merge only the changed fields into the current record. Use `state.run(id)` to read the latest values. This keeps a check from overwriting token counts, an accepted patch or a delivery marker.

Pi records usage separately for every inference. `state.addUsage` updates the live totals. Replay uses Pi's usage entries to reconstruct totals for interrupted runs. Completed runs already include the totals in their final record.

If report storage fails, the parent receives a failed result, earlier evidence remains available and the worker keeps its worktree. If the session log cannot record completion, the live run appears interrupted. Inspect its trace and files before reassigning it.

Keep durable format changes in `Change` and test both live updates and replay. For a display-only change, edit the prompt or view and preserve the original evidence.

[impact.ts](core/impact.ts) compares active write scopes and the exact paths of unsettled patches, excluding a lead and its own descendants from pairwise conflicts. The board and lead inspect the same advisory overlaps. The integration checks remain authoritative. Candidate capture records additions and removals in likely test and verification paths from Git. This is a review prompt, not a semantic test of coverage.

## Reporting without adding model context

The live session change callback in [pi/session.ts](pi/session.ts) queues newly finished job IDs. Reopening a job removes it from the queue. Pi's `agent_settled` event triggers the report after the final reply has been recorded. Session replay never queues a report.

`reportFor` in [pi/report.ts](pi/report.ts) measures the lead from the current Pi branch, then `buildReport` combines that with the latest run records. Tracked live jobs include child runs from prior unbound planning by joining work IDs. Shared lead costs appear once in the session report. In foreground mode, selection events determine which job gets a lead response. A successful create, select or reopen request belongs to the destination job. After a commit, the lead's final response still counts. A later user turn starts outside that finished job until it is explicitly selected or reopened. The session view includes work outside jobs.

[measurements.ts](core/measurements.ts) folds transitions, unique verification evidence, decisions and delivered notification metadata into branch-local facts. [report.ts](core/report.ts) computes shared totals for Activity and terminal reports. The session-checked `GET /api/metrics?session=<id>` exports `factory.metrics.v1` only on request. It projects metadata from the branch without another transcript, metrics database, provider request or Git operation. Older journals may lack check durations, review flags and resolution times.

The journal tracks queued, running and waiting phases. Replay derives peak concurrent execution, unique failed checks and lead turns after the first direct dispatch. A batch contributes the time until its final successful launch. Queue totals sum time spent waiting for slots, including reacquisition. Older journals omit these optional fields, so old timing and peak values can be incomplete.

Each child run holds only its own usage. The report sums those totals once and skips Pi's corresponding subagent receipts. It counts other usage entries, tool usage and compactions on the lead side. JSON and RPC reports use `factory.report.v1` custom entries, which are separate from the `factory.v1` state changes and from messages sent to models.

## Testing a change

Run `./check.sh` from the repository root for formatting, type checking and both offline suites. Pass test files to run only those.

```sh
./check.sh factory/test/jobs.test.ts
```

Factory uses only Pi's public exports, so it runs against the pinned npm release. Do not import Pi source paths.

| Suite | What it exercises |
| --- | --- |
| [jobs.test.ts](test/jobs.test.ts) | Commit checks, overlap, batch acceptance, recovery, original checkout preservation, shared links, cleanup and pruning |
| [board.test.ts](test/board.test.ts) | 50 streams, lazy task cards, priority, search, filtering, nested owners, navigation and fold state |
| [coordination.test.ts](test/coordination.test.ts) | Per-batch delivery, mixed intake, focused handoffs, advisory overlaps and verification edits |
| [orchestration.test.ts](test/orchestration.test.ts) | Wide and grouped batches, nested slot sharing, revision grants, failed integration and required checks |
| [delegation.test.ts](test/delegation.test.ts) | Nested ownership, scopes, cancellation, patch rejection, reassignment, result collection and three-tier escalation |
| [artifacts.test.ts](test/artifacts.test.ts) | Access, pinned revisions, stale reviews and snapshot isolation |
| [permissions.test.ts](test/permissions.test.ts) | Model defaults, profile overrides, workspace restrictions, tool schemas and instructions |
| [prompts.test.ts](test/prompts.test.ts) | Required and absent rules per role, no repeated rule, tool text per actor, role descriptions and the root's identity |
| [brief.test.ts](test/brief.test.ts) | Assignment layout, binding and informing inputs, sealed blocks, resuming after compaction and trimmed results |
| [screens.test.ts](test/screens.test.ts) | What each screen shows first, what it folds and what it never hides, plus partial role saves |
| [state.test.ts](test/state.test.ts) | Session replay, run update deltas, legacy full run records, usage totals, report storage and interrupted writes |
| [command.test.ts](test/command.test.ts) | Verification output, exit codes, abort and process-group timeout |
| [workflow.test.ts](test/workflow.test.ts) | Every ready-made workflow with a success and a failure, plus limits, questions, steering, cancellation, cleanup, domain leads and typed results from real Pi sessions |
| [work.test.ts](test/work.test.ts) | Live intake, priority, blocked edits, amendments, grouped questions, interrupted work, operation ordering, deferred and cancelled work, steering versus answers, shared requirements and inline quick actions |
| [research.test.ts](test/research.test.ts) | Trust, the research capability, endpoint validation, query encoding, bounded previews and cited evidence without network access |
| [pi.test.ts](test/pi.test.ts) | Message projection, SDK sessions, tool visibility, usage and child self-repair |
| [report.test.ts](test/report.test.ts) | Attribution across job switches, verification freshness, reopening and agent tree pages |
| [cli.test.ts](test/cli.test.ts) | Launcher, JSON report events, separate print streams, one-shot completion and resume |

[fixture.ts](test/fixture.ts) provides a temporary Git repository and an in-memory Pi history. Replace `host.execute` to test a coordination rule. Use Pi's faux provider to test actual model requests. [provider.ts](test/provider.ts) supplies scripted responses for CLI and terminal tests only when loaded explicitly with `-e`.

## Comparing planning strategies

Run `./check.sh factory/test/comparison.test.ts` for the same isolated Git task through a single worker, a read-only planner plus fresh worker, and a planner with independent review before implementation. It verifies identical final trees and reports child requests, tokens, cache reads and time queued. The fixture scripts the model choices. Its measurements test the accounting and the additional calls each path entails. They cannot predict the value of planning on a real task.

For a workload comparison, use matched starting commits, acceptance tests, role models and concurrency. Include a small fix, cross-domain change, amendment, conflicting patch, late user decision and a failed check. Capture `/report session` from a fresh chat per trial. Compare total cost for the same requested results, throughput, user questions, reassignments and failures together. The per-task figure changes with decomposition. Record abandoned runs and partial work in the numerator. Separate cold and warm cache samples. Keep planning or refinement where its reduction in failed work justifies its calls. The runtime leaves these choices to the lead.
