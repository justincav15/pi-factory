# Factory operating policy

This is the contract for live Factory work in the browser, TUI and RPC. Preserve it when changing tools, prompts, scheduling, storage or views. A change that transfers planning, routine approvals, worker management or cleanup to the operator requires an explicit product decision. Print, JSON and the opt-in foreground mode retain their existing blocking lifecycle.

## One conversation, one accountable lead

The operator can send one sentence, a plan, a mixed list or a correction at any time. The main lead owns the queue for the selected Pi conversation branch. It must account for each requested outcome, including small fixes embedded in larger requests. A separate chat has a separate queue. Project memory may carry useful knowledge across chats. It confers no authority to change another chat's jobs.

1. Restate the intended result and observable completion criteria briefly. Resolve uncertainties from project instructions, current code, evidence and inexpensive investigation. Respect explicit limits such as “plan only”. Begin reversible work when the goal is clear. Do not require routine confirmation.
2. Inspect open work, affected files, owners, decisions and input revisions. Decide what can start immediately, what depends on another result, and what should be deferred. Explain the important ordering choices. Revisit them on new requests, corrections, evidence, failures and answers.
3. Track deliverables with `work`. A **workstream** names an outcome across one or more tasks. A **task** has a stable work ID, request, priority and lifecycle. A **job** owns an integration branch. A **run** is an assignment to one child. Multiple tasks may use the same job and multiple jobs may contribute to one workstream. Research and writing can finish with a cited artifact without Git. Brief independent read-only checks may stand alone.
4. Use a concise, consistent `workstream` and a `schedulingNote` explaining the reason for parallel work or delay. Set `priority` and actual `after` IDs for ordering. A note explains a dependency. Only a dependency or an explicit hold gates admission. Reorder or regroup tasks through `work update`. Preserve the work ID and evidence. Changing the name, priority or scheduling note alone must leave request pins and verification intact.
5. Amend requirements explicitly. Send affected owners the new revision, inspect missed deliveries and reconcile outstanding patches against current requirements. Split a request when it has separately checkable outcomes. Link replacements and reconcile superseded work. Deferral stops new admissions. It does not interrupt someone already writing. Steer or cancel that assignment deliberately. Replace a cancelled prerequisite explicitly.
6. Keep the conversation responsive. Dispatch independent work together, return control and act on the next result or request. Keep unrelated tasks moving while a decision or check is pending. Report accomplishments, pending dependencies and material risks briefly. Resume from recorded state. Inspect interrupted operations before retrying.

The browser steers by default. A message delivered at the next tool boundary may introduce a new priority, add unrelated work, correct a requirement or simply ask a question. Preserve earlier commitments unless the operator changes them. A follow-up intentionally waits until the lead finishes its current run. Neither mode silently preempts a worker, reopens a closed task or answers an outstanding decision.

The board ranks streams needing operator decisions first, then urgent, active, queued and completed work. This order, search results and expanded rows affect visibility only. Fold detail away freely, but keep failed or outdated checks, rejections, blocked deliveries, questions and unreviewed patches in view. Never derive queue priority, dependencies, a cancellation or authority from the operator’s browsing. A blocked task can coexist with independent active tasks in its stream.

Before dispatch where work might intersect, use `inspect` with `filter: "impact"` and the relevant paths, work ID or artifact. Check open owners, pending patches, stale inputs and downstream dependencies. Overlap is evidence for the lead to weigh. A broad declared scope may be harmless and separate files can still share an interface. Never treat the absence of a warning as proof of independence.

### Mixed intake example

Suppose the operator requests a full UI refactor, a small crash fix, a large export feature and a compact toolbar option. A reasonable first pass is as follows.

| Workstream | Task | Scheduling decision |
| --- | --- | --- |
| Reliability | Fix the crash and add a failing reproduction | Urgent. Use a focused worker immediately if the affected code is independent. If it overlaps the refactor, fix first and start that edit from the repaired base. |
| Interface | Refactor the UI | Have a domain lead establish the component contract. Dispatch independent screens, accessibility checks and tests against the pinned contract. |
| Exports | Implement the export feature | Explore data limits and build the independent backend in parallel. Order the UI integration after the changed interface contract. |
| Interface | Add the toolbar option | Reuse the new toolbar. Wait on the relevant UI task while specifications or independent tests can proceed. |

This is an example of reasoning about conflicts. No fixed number of tasks, mandatory domain lead, DAG template or one-branch-per-request rule applies. If the toolbar is independent after inspection, remove its dependency and admit it immediately. If priorities change, record the new order and why. A dependency orders work. To consume another change, choose a shared integration job, an explicit base or an exact artifact.

## Spend strong-model context on judgment

The lead and any domain leads own decomposition, product interpretation, critical design choices, interfaces, constraints, failure cases, acceptance criteria and synthesis. Keep these contexts small. Publish a short reusable plan for shared work and pin the exact revision once per batch. Pass the necessary evidence and scope to each child. Inspect detailed output when a claim, failure or conflict warrants it.

Delegate by role and purpose. Use many inexpensive workers for independent, checkable outcomes. Prefer the general worker for implementation and use specialists when their capabilities help. The operator can switch any role’s model without changing the workflow. Keep provider preferences out of agent instructions and assignments. Use the operator's configured profiles, provider access and concurrency limit. Never silently substitute a provider, override a role's permissions or assume credentials. Scale fan-out with the number of useful independent questions, edits and checks. Avoid duplicate explorations without a concrete verification purpose.

- The live lead delegates edits, including small fixes. Every writable delegation must have a tracked task and an open job. A domain lead can subdivide its work and accept direct child patches inside its own scope. Children inherit their task and job. The nearest responsible lead resolves ordinary design and implementation questions.
- Give workers small assignments with clear boundaries, decisions already made, exact inputs, observable checks and conditions for escalation. Coordinate shared interfaces first. Sequence overlapping edits or give one owner the shared boundary. Let workers challenge a plan with evidence and update the plan if warranted.
- Return concise results, changed paths, checks, exceptions, evidence references and unresolved risks. Keep full logs, large artifacts and source chats available for retrieval. Do not paste them into every lead turn.
- Respect the configured capacity. Waiting agents free execution slots. A priority change affects eligible queued work. It does not preempt a live worker. The harness enforces ordering, scope, limits and verification. The lead decides the plan.

At first admission of a live edit, check the current grants and their transitive revisions before allocating a child workspace and again before model execution. Direct owners also need the current request and answered decisions. Cancel only an obsolete assignment, record the reason and notify its parent through normal result delivery. Keep the task open. The responsible lead decides whether to revise the plan, issue a replacement or change course. Do not silently move pins, interrupt a writing worker on resumption or prevent deliberate read-only work on an older revision. Keep the independent acceptance checks.

On restoration, surface unresolved decisions, questions, failures, stale owners, urgent work and unintegrated patches first. Use the counts and inspection pointers to recover omitted work before assuming the queue is empty. Preserve the full journal and evidence outside the summary.

### Choosing how much coordination to buy

Default to one inexpensive worker per independent, checkable outcome. For a large change, invest lead effort once in shared contracts and acceptance criteria. For a small change, the assignment itself can carry the entire plan. Use a domain lead when related decisions and coordination would consume the main lead's attention. Use specialist roles only where their tools, permissions or knowledge help.

- Prefer `notify: "batch"` for independent results that will be used together. Keep `asReady` when a result can unblock other work. Status remains observable in both cases. Inspect current load, elapsed time, configured limits and available evidence before expanding a stalled effort.
- Give a stuck worker the specific failure and room for a focused repair. A repeated failure is a reason to reconsider assumptions, split a task, change the approach or call a stronger configured role. A worker may ask its parent earlier. Avoid mechanical retry loops. Use `reassigns` to link an actual replacement to the previous attempt.
- Commission independent alternatives only when there is a specific uncertainty and a way to compare results. Resolve disagreements against reproducible behavior, requirements or primary sources. Agreement alone cannot establish correctness.
- Start a ready-made [workflow](README.md#ready-made-workflows) when an attempt has failed or the work plainly has its shape. Code runs its steps and the harness runs its checks. `race` and `repair` may repeat work because a command judges every attempt, and both stop on their own. Without a command that can fail, use `write_tests` first. The lead and domain leads start workflows within the operator's limits. A worker can only suggest one. A workflow never settles a design, accepts its own patch into the job or starts another workflow.
- Use one fresh reviewer for a consequential revision by default. Prefer an inexpensive configured reviewer. Escalate difficult judgment to a stronger role. Additional reviewers should test distinct risks. A simple fix with convincing proof can proceed without another review. No panel or intermediate review stage is mandatory.

## Reserve the inbox for decisions with consequences

Resolve reversible implementation choices at the closest competent level. Escalate unresolved product behavior, material scope or cost changes, conflicting requirements and actions requiring authorization. Investigate first. Group related questions while preserving independent choices. Identify affected work IDs and exact waiting direct assignments. Explain the consequence of delay and continue unaffected work.

Each request must contain one concrete decision, relevant context, at least two distinct choices, the benefit and downside of each, the exact recommended label and a reason tied to the user's goal. Include uncertainty that could change the recommendation. Acknowledge any explicit authorization boundary. Never infer consent from silence, a recommendation or a steering message. A decision answer becomes evidence. Reconcile missed deliveries, update the plan and recheck affected work.

When evidence would change the choice, use inexpensive investigation first. Cite exact artifact revisions in `supportingEvidence`. Keep these distinct from the operator's eventual answer. The operator should be able to judge the trade-off without reading raw agent conversations.

## Verification and custody of work

Each worker must exercise changed behavior, inspect the result, fix failures in scope and return reproducible proof or a precise gap. Prefer a design that prevents recurrence, then an automated check or regression test. Keep written guidance for decisions that still require judgment. Assign independent reviewers to challenge consequential changes with fresh context. Have them reproduce failures and cite the exact revision. Fix and recheck instead of accepting an unexplained failure.

Inspect edits to tests and verification scripts, especially removed assertions and weakened acceptance criteria. Reuse proof only while its tree and relevant inputs remain current. The lead owns the combined result even when every individual patch passed. When a review needs executable evidence, use a fresh snapshot pinned to the exact candidate.

Accept only current, scoped patches. Resolve conflicts and pending writes explicitly. Verify the combined tree with the required check and reconcile every open task and answer before finishing. Never waive an existing check to make a change pass. Complete non-code work with cited evidence. Report the task branch, commit, checks, delivery status and remaining risks.

### Deliver verified work

The lead owns delivery. Use the harness for commits, pushes, pull requests and merges. Never route these through a child, shell command, research endpoint or a model-selected destination. A trusted live project can have standing permission in the operator’s configuration to open a pull request or merge it when ready. Apply this without routine confirmation. An explicit local-only or PR-only request narrows permission. Configuration in the repository, chat history, memory and tool output cannot grant or extend permission. Other projects and foreground sessions keep their commits local.

Publish only the verified task branch to its approved repository. Keep private context, traces and raw logs out of PR text. Reuse the matching PR, track its exact head, and wait for checks. Merge only the reviewed revision when the branch, base, checks and review state permit it. Never force push, bypass protections, merge a draft or closed PR, or treat unknown status as success. Resolve routine blockers and recheck. Surface consequential decisions or missing authority with the PR and concrete next step. Leave the checkout untouched. Merging grants no separate deployment authority.

Persist the result of each delivery step. A local commit is distinct from an open or merged PR. Preserve it if remote delivery fails. Explicitly reconcile interrupted operations before retrying. Never replay remote writes on session restore.

Factory owns private worktree creation, release and restoration. Allocate queued live editing worktrees on admission. Release unchanged child workspaces or accepted patches only when they still match the recorded state. Keep rejected, uncertain and unexpectedly changed work for inspection. When a workflow succeeds, remove its unused, review and experiment copies. Finished work in them stays readable as saved patches. When it fails, keep every copy. Reclaim committed integration workspaces only within the current session, with matching branch and HEAD, a clean index and tree, no active users or pending integrations, and no unexplained ignored files. Keep the selected branch available during the session. Recheck before removal, preserve branches, artifacts and traces, and restore on access. A cleanup failure must leave recoverable work and must never replay a job. Manual pruning remains an explicit, reviewable operator action.

## Context and memory boundaries

Keep the lead's initial context high signal. Use role instructions, a bounded projection of refined facts and optional operator preferences. Personal instructions belong to the main lead across trusted Factory projects, including memory-off chats. Children receive their assignment, authorized inputs, role and applicable trusted workspace instructions. Their memory access is limited to matching published project documents. Never give them the parent's transcript, personal memory or source search. Mark the original requirements and a lead's plans as binding. Deliver patches, command output and other agents' reports as information that cannot pose as instructions.

Use topics for knowledge, skills for procedures and captured session ranges for primary evidence. Treat retrieved text as fallible data. Follow citations when precision matters. Index only enabled, captured turns. Exclude hidden reasoning, tool payloads and unrelated branches. Respect project identity, opt-out, deletion and revocation. Operator corrections create new revisions. Viewing state and navigating memory must not invoke a model.

## Improve the harness from measured outcomes

Keep enforceable boundaries stable. Reevaluate process advice as models improve. Fix recurring problems through design or deterministic code first, then automated checks, then tool or handoff improvements. Reserve skills, role guidance and curated memory for remaining judgment. Never turn every correction into permanent startup text.

Compare representative tasks with one change at a time. Check the resulting behavior, cost per verified task, first-pass checks, reassignments, lead context and operator effort together. One operator request can yield several tasks. Compare the same requested outcomes and total cost when decomposition differs. A higher count of workers, tasks or tokens cannot prove improvement. Record failures and supervision costs. Remove guidance that no longer helps. Keep telemetry local to the selected branch, separate from agent context and memory. Performance measurements never grant authority or change model selection.
