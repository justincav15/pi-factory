# Pi Factory

Run `pi-factory` in a trusted project. Give the lead an outcome in ordinary language. It can investigate directly, make a small fix itself, or coordinate other Pi sessions. Planning and independent review are optional. Factory runs in the foreground Pi process. A separate memory extension can refine saved knowledge in scheduled batches.

The [harness map](../HARNESS.md) connects both extensions and their storage. The [Factory maintainer guide](ARCHITECTURE.md) maps each responsibility to its source and tests, follows one patch from assignment to commit, and explains recovery.

## Start here

This repository pins Pi 1.10.0 from npm. Run `./setup.sh` from the repository root once (see the [root README](../README.md)). The launcher loads Factory and, when present, the sibling [Pi Memory package](../pi-memory/README.md). Ordinary Pi can install that package independently.

Use an OpenAI API key through `OPENAI_API_KEY` or save it with Pi's interactive prompt. The default profiles use the `openai` provider. Account access to the configured models is required. Keep credentials out of `factory.json`.

```sh
pi-factory auth login openai --api-key
pi-factory auth check --provider openai --no-refresh
cd /path/to/project
pi-factory
```

For a first run, try a read-only request.

> Have a scout locate the pagination code and its tests. Tell me how the client treats an empty page with a continuation cursor. Cite file paths and flag any uncertainty.

For implementation, try a task with a specific acceptance criterion.

> Fix pagination for empty pages that still have a cursor. Keep the public interface stable. Plan the change and decide whether a second opinion would help. Delegate independent work where useful. Run regression tests, then report the task branch, commit, and evidence.

The lead might inspect the API, publish a short plan, and ask a reviewer about termination conditions. It could then pass the exact plan revision to a worker editing the client and another writing the regression tests. Each gets a separate worktree. The lead accepts their patches, runs the combined checks, and commits on a local task branch. A small fix can take the direct route through the same verification and commit steps.

### Memory for this chat

Memory starts on for trusted, saved chats. Use `pi-factory --no-memory` before the first turn or `/memory off` during a chat. This stops both recall and capture, discards this chat's unprocessed excerpts and persists on resume. `/memory on` starts again with future turns. Other chats keep their own settings. Pi session files and previously published memories remain in place.

Use `/memory status` to inspect the queue, `/memory core` to preview the primary context and `/memory help` for commands. Storage is private to the Pi agent directory. Children get read-only access to matching project documents. The memory extension also works without Factory.

Memory curates itself. `setup.sh` configures the scout model as the dream model with a six-hour timer, so it learns from your chats and prunes stale knowledge without approvals. Use `/memory configure provider/model 6` to choose another model, or add `--manual` for manual runs only. See [configuration, evidence and privacy](../pi-memory/README.md).

### One-shot and resumed sessions

```sh
pi-factory --print "Review the parser for poor error messages. Give evidence only."
pi-factory --mode json --print "Use two scouts to compare the client and server validation rules."
pi-factory --continue
pi-factory --resume
```

Pi's JSON mode emits native events. Filter `entry_appended` events for custom entries named `factory.v1` and usage entries with kind `subagent`. The usage note is the assignment ID. Each child inference and automatic child compaction is accounted for once at the root. Cost figures use Pi's provider or catalog data. A provider can report zero or incomplete cost.

The lead may work while children run. Before the run settles, outstanding results return to their parent. One-shot mode waits for this process. Escape interrupts the active operation. Use `/cancel` to address an individual assignment.

| Interactive command | What it shows or does |
| --- | --- |
| `/factory` | Profile defaults, configuration path, and session storage |
| `/memory` | Chat and project memory settings, queued work and dream status when the package is loaded |
| `/jobs` | Selected job, branches, commits, and worktree paths |
| `/agents` | Parent and child relationships, status, and delegated cost |
| `/report` | Active job report, or the session report if no job is selected |
| `/report <job-id>` or `/report session` | A specific job or the entire selected Pi branch. Append a page number for large agent trees |
| `/artifacts` | Latest artifact revisions and stale dependencies |
| `/inspect <id>` | A job, an assignment, or an exact artifact such as `a-…@2` |
| `/message <id> <text>` | Answer a waiting direct child, or send a correction to any running descendant |
| `/cancel <id>` | Stop an assignment and its descendants |
| `/compact` | Use Pi compaction and restore a concise job summary |

## Reading a report

When the lead finishes a job, Pi shows a report after the final reply. In print mode it goes to stderr so scripts can use stdout for the answer. JSON and RPC consumers can read the `factory.report.v1` custom entry. The report stays outside the model conversation and takes no extra model call. Run `/report` at any time, including after resuming a session.

- **Elapsed time** runs from job creation to its latest finish, or to now for an open job. It includes idle time. Each agent has its own duration. Parallel durations can overlap.
- **Tokens and cost** include the lead and each descendant once. Peak lead context is the largest recorded lead response usage, including its input, cache and output. The delegated share is the fraction of all tokens used by children. Lead inference time uses available response timings. Provider pricing can be missing, so zero reported cost does not establish that a run was free.
- **Patches** count decisions at every level. A worker patch accepted by a domain lead and the combined patch accepted by the root count separately. An unreviewed patch has no recorded decision. A pending patch has an unfinished integration. Only explicit replacement assignments count as reassignments.
- **Verification** refers to the job's combined tree. A new edit can make a passing check stale. Use `/inspect` with the evidence ID for the command and output, or a run ID to see the assignment, checks and any rejection reason.

Use `/report session` to include read-only investigations and planning before a job exists. Use `/jobs` to find an earlier job ID. For example, `/report job-123 2` shows the second page of that job's agent tree with the same totals.

## Workspaces and recovery

- Reading and planning can start without Git. Edits, shell access, and writable delegation use a task worktree. New independent jobs start at committed `HEAD`. Dirty, staged, untracked, and ignored files in the original checkout stay there. Paths listed in `shared` (default `node_modules`) are symlinked from the original checkout into every worktree, so children can run checks without installing. A path is linked only if Git ignores the link: `.gitignore` must use `node_modules`, not `node_modules/`, which matches directories only. Installing into a linked path changes your checkout, so agents treat dependency changes as a decision to ask about.
- For an empty project the lead can initialize an empty Git base after you confirm it in a dialog. Without an interactive interface, initialization is refused. That operation leaves local files untracked or staged as they were. Commit any existing project files you want included in the base first.
- A follow-up can reopen a finished branch, select another open job, or create a dependent branch from a previous job's commit or current snapshot. A running assignment keeps its original job when the lead switches tasks.
- File writes check the worktree boundary and any repository-relative scope. The complete worker diff is checked again before it becomes eligible for acceptance. Commands execute locally with your user permissions. **Git worktrees provide file separation only.** Shell commands, Git hooks, other extensions, and project code can reach the host, credentials, network, and other paths. Use a separate container or VM for untrusted code. Use a single writer for each session and task branch.
- Acceptance checks for overlapping changes and records the expected trees before and after applying the patch. After a crash during acceptance on the job branch, inspect the pending assignment and repeat acceptance. It recognizes an already applied patch. If the tree has diverged, reconcile the worktree before resuming. A pending write inside an interrupted domain belongs to that domain’s private worktree. Inspect its files and explicitly reassign any work worth recovering. Interrupted model runs are marked for inspection and explicit reassignment. They never restart automatically.
- A passing verification command must leave the Git tree unchanged. A later edit invalidates it. Starting a new check clears the previous pass, even if the command fails to start. Finishing stages the verified paths and uses normal local Git commit hooks. Only the local task branch advances. The factory never automatically merges or pushes. Use `git diff HEAD...<task-branch>` to review a finished branch or work directly in the path from `/jobs`.
- Task worktrees stay available for follow-ups. Child worktrees are removed when their work exists elsewhere: an accepted patch that still matches, or no changes at all. Ignored files such as build output and shared links do not prevent removal. Failed, rejected, conflicting and unexpectedly changed worktrees are retained. Inspect with `git worktree list`. Use `git worktree remove <path>` only after checking the work and deciding you no longer need that workspace. The local branch remains.
- Pi's active session branch records job and assignment state. Exact artifacts, command output, and child session traces live under `<agent-dir>/factory/<session-id>/`. These can contain sensitive project data. Keep this directory private and outside the repository. Pi's `--no-session` disables normal parent resumption. It does not erase the child artifacts or worktrees. Pi tree navigation changes conversation state and leaves Git files in place.

## Profiles and delegation

Edit `~/.pi/agent/factory.json` and restart. `--agent-dir` and `PI_CODING_AGENT_DIR` select another configuration directory. See [the installed defaults](factory.example.json) and [profile definitions](core/config.ts). Override just the fields you need. Arrays replace inherited arrays. The optional top-level `shared` array lists ignored repository paths, with globs, to link into worktrees, for example `["node_modules", "packages/*/node_modules"]`.

| Profile | Default model | Thinking | Responsibility |
| --- | --- | --- | --- |
| lead | openai/gpt-6.3-astra | high | Own the outcome and final branch |
| domainLead | openai/gpt-6.2-sol | high | Plan and integrate an entire slice, with optional nested delegation |
| scout | openai/gpt-6.1-terra | low | Read-only investigation |
| worker | openai/gpt-6.1-sol | medium | Scoped implementation and verification |
| reviewer | openai/gpt-6.2-sol | high | Independent assessment of requirements, plans, patches, or evidence |

```json
{
  "profiles": {
    "worker": { "thinking": "low" },
    "apiReviewer": {
      "extends": "reviewer",
      "instructions": "Check backwards compatibility and error semantics. Cite exact contracts and tests."
    }
  }
}
```

Custom profiles inherit from a built-in profile. They can change `model`, `thinking`, `instructions`, `tools`, and `capabilities`. The capabilities are `delegate`, `edit` and `verify`. Accepting or rejecting a patch needs `delegate` and `edit`. Every role can publish artifacts. A lead can override the model or thinking level for one assignment. The launcher's `--model` and `--thinking` flags apply to the interactive lead. An unknown child model fails explicitly. Pi may adapt thinking levels to model support.

The [permission rules](core/permissions.ts) combine the profile, workspace and actor. A child with the `lead` profile still has a parent. Only the root can create, select, reopen, initialize or finish a job.

| Default profile | Workspace | Job actions | Can delegate |
| --- | --- | --- | --- |
| Lead | Selected task branch for edits | All actions | Yes |
| Domain lead | Private editable worktree | Publish, snapshot, accept, reject, verify | Yes |
| Worker | Private editable worktree | Publish, snapshot, verify | No |
| Scout | Read-only | Publish | No |
| Reviewer | Read-only by default | Publish, and verify in a snapshot | No |

The model sees only the job actions and fields that apply to its role. A default worker can edit scoped files and run checks. Its parent decides whether to accept or reject the patch.

Seven tools provide the model interface.

| Tool | Purpose |
| --- | --- |
| `job` | Create, select, reopen, initialize, publish, snapshot, accept (a batch), reject, verify, or finish within the caller's capabilities |
| `delegate` | Dispatch one or more assignments, returning IDs immediately |
| `inspect` | Retrieve inventory, exact artifacts, full results, traces, or earlier tool output by call ID, with paging |
| `await_results` | Collect selected children, the next result, or all uncollected children. Returns early when a child asks a question |
| `ask` | Ask the parent for a decision and wait for the answer. The root asks you |
| `message` | Answer a waiting direct child, or correct any running descendant |
| `cancel` | Cancel a subtree |

Children start with their role, assignment, original job requirements, selected artifacts, and trusted root project instructions when available. Parent transcripts stay separate. Read-only reviewers get no shell. For isolated tests, give a reviewer `workspace: "snapshot"` and the exact patch reference from a worker or `job snapshot`. These references include the Git tree to test. A manually published diff has no tree. The parent assigns file or directory scope to a worker. A domain lead can narrow that scope for descendants.

### What the lead passes to a worker

The lead decides whether delegation is worth the cost. A small edit can stay with the lead. For a larger task, the lead settles the design, identifies independent changes and chooses a capable profile. The default model usually suffices for a well-defined edit. A lead can increase model effort for unresolved complexity or risk. Review remains optional.

For example, the lead could send this `delegate` request for the pagination fix. Only `profile` and `objective` are required. A scout can take a short question.

```json
{
  "assignments": [{
    "profile": "worker",
    "objective": "Continue fetching after an empty page with a valid cursor.",
    "decisions": ["Stop when the cursor is absent. Keep the existing loop guard."],
    "references": ["src/client.ts#fetchPage", "test/pagination.test.ts"],
    "scope": ["src/client.ts"],
    "acceptance": ["Run the pagination tests. Confirm the next page's records are returned."],
    "escalateIf": ["The API uses an empty cursor to mean something other than end of results."]
  }]
}
```

`references` point to useful examples. They grant no write access. `scope` lists writable files or directories. Use `inputs` for exact artifact revisions, such as a reviewed plan. A child returns `completed` or `failed`, with the `decisions` it made on its own and its `findings`. Partial work from a failed run stays in its private directory and cannot be accepted.

A missing `submit_result` call or edits outside the scope go back to the same child first, up to two times. The parent only sees the problem if the child cannot fix it.

### Escalation: only contract changes move up

Every layer applies the same rule. Its contract is its assignment: objective, decisions, constraints, scope and acceptance. For the root, it is your original requirements. A layer decides anything inside its contract and lists those choices under `decisions`. It uses `ask` only when an answer would change its contract, an `escalateIf` condition applies, or the choice is costly to reverse.

`ask` keeps the asking child's session alive while it waits, so no work is lost. The parent sees the question in `await_results` with status `waiting`. It answers with `message`, or forwards a decision it may not make with its own `ask`, then relays the answer.

With three tiers, a worker's question about a helper name stops at its domain lead. A question that would change the public API goes on to the primary lead. Only a question that changes your requirements reaches you, as a dialog that pauses the lead. In `--print` and JSON modes there is no dialog: the lead decides within the original requirements and reports the assumption. A parent that tries to finish twice while ignoring the same question sends the child that fallback answer.

To decline a patch, its parent calls `job` with `{"action":"reject","id":"run-123","reason":"Drops the next page."}`. This keeps the patch and worktree for inspection and prevents future acceptance. A corrected assignment can set `"reassigns":"run-123"`. It starts from the parent's current tree. Restate the corrected decisions, scope and inputs. The previous transcript and changes are never copied automatically.

Publishing a plan or taking a combined diff snapshot returns an immutable reference. To revise it, pass the previous reference to the same action. Earlier reviews keep their original inputs and show a stale dependency. Leads choose when to seek another review. There are no factory-imposed limits on agent count, delegation depth or spending. Children use Pi's default provider retries, so rate limits during wide fan-out are retried before a run fails. Each child ends its turn by calling `submit_result`. Large batches get a compact digest and remain inspectable. Large tool outputs older than the last few turns (three for the lead, eight for children) are shortened in later requests, while the full session retains the evidence.

## Rebuild and test

Use Linux, Bash, Git, Node 24 or later, npm, `fd`, and `rg`. Set a local Git author identity for task commits. From the repository root:

```sh
./setup.sh
./check.sh
```

Setup preserves an existing launcher or configuration. It adds a symlink in `~/.local/bin` when absent. The repository must remain at the linked location. You can always use the absolute path to `bin/pi-factory`. To upgrade Pi, change the pinned `@earendil-works/*` versions in the root `package.json`, run `npm install --ignore-scripts` and then `./check.sh`.

The [test map](ARCHITECTURE.md#testing-a-change) explains what each suite covers. The harness tests use temporary Git repositories, separate Pi sessions, and Pi's local faux provider. To try the delegated terminal path without an API key, run the following from the repository root. It performs a read-only scripted assignment.

```sh
FACTORY_TEST_CASE=delegate ./bin/pi-factory --offline --no-skills \
  --model faux/faux-1 --thinking off -e "$PWD/factory/test/provider.ts" \
  --print "Run the offline scout test"
```

`--offline` disables Pi's startup network activity. The explicit faux provider makes this example local. A normal model prompt can incur provider charges even when Pi is in offline startup mode.
