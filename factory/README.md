# Pi Factory

Run `pi-factory` in a trusted project. Give the lead an outcome in ordinary language. The lead handles small fixes directly. For larger jobs it plans the interfaces, hands independent changes to workers and verifies the combined result. A domain lead can own a complex part of the design. Independent review is optional. Factory runs in the foreground Pi process. A separate memory extension can refine saved knowledge in scheduled batches.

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
| `/prune [--yes]` | List, confirm and remove worktrees of committed jobs and settled assignments |
| `/compact` | Use Pi compaction and restore a concise job summary |

## Reading a report

When the lead finishes a job, Pi shows a report after the final reply. In print mode it goes to stderr so scripts can use stdout for the answer. JSON and RPC consumers can read the `factory.report.v1` custom entry. The report stays outside the model conversation and takes no extra model call. Run `/report` at any time, including after resuming a session.

- **Elapsed time** runs from job creation to its latest finish, or to now for an open job. It includes idle time. Each agent has its own duration. Parallel durations can overlap.
- **Tokens and cost** include the lead and each descendant once. Peak lead context is the largest recorded lead response usage, including its input, cache and output. The delegated share is the fraction of all tokens used by children. Lead inference time uses available response timings. Provider pricing can be missing, so zero reported cost does not establish that a run was free.
- **Delegation** shows usage by profile, peak active children across all levels, and the number of lead replies after its first dispatch. Dispatch time sums each batch’s time to its last successful launch. Queue time adds up the waits for execution slots across children. Both can overlap other work.
- **Patches** count decisions at every level. A worker patch accepted by a domain lead and the combined patch accepted by the root count separately. An unreviewed patch has no recorded decision. A pending patch has an unfinished integration. Only explicit replacement assignments count as reassignments.
- **Verification** refers to the job's combined tree. The failed check count also includes child checks and earlier failed attempts. A new edit can make a passing check stale. Use `/inspect` with the evidence ID for the command and output, or a run ID to see the assignment, checks and any rejection reason.

Use `/report session` to include read-only investigations and planning before a job exists. Use `/jobs` to find an earlier job ID. For example, `/report job-123 2` shows the second page of that job's agent tree with the same totals.

## Workspaces and recovery

- Reading and planning can start without Git. Edits, shell access, and writable delegation use a task worktree. New independent jobs start at committed `HEAD`. Dirty, staged, untracked, and ignored files in the original checkout stay there. Paths listed in `shared` (default `node_modules`) are symlinked from the original checkout into every worktree, so children can run checks without installing. A path is linked only if Git ignores the link: `.gitignore` must use `node_modules`, not `node_modules/`, which matches directories only. `job create` warns about any shared path it could not link. Installing into a linked path changes your checkout, so agents treat dependency changes as a decision to ask about.
- For an empty project the lead can initialize an empty Git base after you confirm it in a dialog. Without an interactive interface, initialization is refused. That operation leaves local files untracked or staged as they were. Commit any existing project files you want included in the base first.
- Worktrees stay on disk until you run `/prune`. It removes worktrees of committed jobs other than the selected one, and of finished assignments whose patch was accepted, rejected, made obsolete by a commit, or never existed. It keeps running work, pending integrations, patches a live parent can still accept, uncommitted changes and anything whose HEAD moved. Branches, artifacts and traces stay. Selecting or reopening a pruned job checks its branch out again at the same path. `/prune` judges only the selected Pi branch's records.
- A follow-up can reopen a finished branch, select another open job, or create a dependent branch from a previous job's commit or current snapshot. A running assignment keeps its original job when the lead switches tasks.
- File writes check the worktree boundary and any repository-relative scope. The complete worker diff is checked again before it becomes eligible for acceptance. Commands execute locally with your user permissions. **Git worktrees provide file separation only.** Shell commands, Git hooks, other extensions, and project code can reach the host, credentials, network, and other paths. Use a separate container or VM for untrusted code. Use a single writer for each session and task branch.
- Acceptance checks for overlapping changes and records the expected trees before and after applying the patch. After a crash during acceptance on the job branch, inspect the pending assignment and repeat acceptance. It recognizes an already applied patch. If the tree has diverged, reconcile the worktree and resume, or reject the assignment to abandon the pending write and keep the files as they are. A pending write inside an interrupted domain belongs to that domain’s private worktree. Inspect its files and explicitly reassign any work worth recovering. Interrupted model runs are marked for inspection and explicit reassignment. They never restart automatically.
- A passing verification command must leave the Git tree unchanged. A later edit invalidates it. Starting a new check clears the previous pass, even if the command fails to start. Finishing stages the verified paths and uses normal local Git commit hooks. Only the local task branch advances. The factory never automatically merges or pushes. Use `git diff HEAD...<task-branch>` to review a finished branch or work directly in the path from `/jobs`.
- Task worktrees stay available for follow-ups. Child worktrees are removed when their work exists elsewhere: an accepted patch that still matches, or no changes at all. Ignored files such as build output and shared links do not prevent removal. Failed, rejected, conflicting and unexpectedly changed worktrees are retained. Inspect with `git worktree list`. Use `git worktree remove <path>` only after checking the work and deciding you no longer need that workspace. The local branch remains.
- Pi's active session branch records job and assignment state. Exact artifacts, command output, and child session traces live under `<agent-dir>/factory/<session-id>/`. These can contain sensitive project data. Keep this directory private and outside the repository. Pi's `--no-session` disables normal parent resumption. It does not erase the child artifacts or worktrees. Pi tree navigation changes conversation state and leaves Git files in place.

## Profiles and delegation

Edit `~/.pi/agent/factory.json` and restart. `--agent-dir` and `PI_CODING_AGENT_DIR` select another configuration directory. See [the installed defaults](factory.example.json) and the built-in [role files](roles/). Override just the fields you need. Arrays replace inherited arrays. The optional top-level `shared` array lists ignored repository paths, with globs, to link into worktrees, for example `["node_modules", "packages/*/node_modules"]`.

| Profile | Default model | Thinking | Responsibility |
| --- | --- | --- | --- |
| lead | openai/gpt-6.3-astra | high | Own the outcome and final branch |
| domainLead | openai/gpt-6.2-sol | high | Plan and integrate an entire slice, with optional nested delegation |
| scout | openai/gpt-6.1-terra | low | Read-only investigation |
| worker | openai/gpt-6.1-sol | medium | Scoped implementation and verification |
| reviewer | openai/gpt-6.2-sol | high | Independent assessment of requirements, plans, patches, or evidence |

```json
{
  "maxConcurrentChildren": 8,
  "verifyTimeoutMinutes": 30,
  "requiredChecks": { "/absolute/path/to/project": "./check.sh" },
  "profiles": {
    "worker": { "thinking": "low" },
    "apiReviewer": {
      "extends": "reviewer",
      "instructions": "Check backwards compatibility and error semantics. Cite exact contracts and tests."
    }
  }
}
```

Custom profiles inherit from a built-in profile. They can change `model`, `thinking`, `instructions`, `tools`, and `capabilities`. The capabilities are `delegate`, `edit` and `verify`. Accepting or rejecting a patch needs `delegate` and `edit`. Every role can publish artifacts. Only the operator configures child models and thinking levels. Assignments choose a profile. This also applies to nested delegation. The launcher's `--model` and `--thinking` flags apply to the interactive lead. An unknown child model fails explicitly. Pi may adapt thinking levels to model support.

The [permission rules](core/permissions.ts) combine the profile, workspace and actor. The `lead` profile is reserved for the root. Only the root can create, select, reopen, initialize or finish a job.

Both additional settings in the example are optional.

- `maxConcurrentChildren` limits active children across this session’s entire tree. The default is unlimited. Waiting on a question or other children releases the slot, so a domain lead can supervise workers even at a limit of one. Worktree preparation runs in groups of up to four concurrent operations per dispatch. The execution limit does not cap disk usage or total spend.
- `verifyTimeoutMinutes` stops a `verify` command that runs longer, together with every process it started, and records it as a failed check. Processes a check leaves running in the background are also stopped when it ends. The default is 30 minutes. A request that cannot start a command, such as one with no command and no required check, keeps the previous result.
- `requiredChecks` maps the absolute path of the original checkout root to an exact command. A configured job can run `{"action":"verify"}` to use it. Other checks can still run. Only a successful required command on the current combined tree permits `finish`. With no mapping, the lead chooses the command. Configuration comes from the agent directory. Restart after edits.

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
| `delegate` | Launch parallel assignments with shared or individual inputs. Set `wait` to collect in the same call |
| `inspect` | Show load and inventory, filter by `active`, `patches`, `attention` or `stale`, or page through an ID, trace or prior tool result |
| `await_results` | Collect selected children, the next result, or all uncollected children. Returns early when a child asks a question |
| `ask` | Ask the parent for a decision and wait for the answer. The root asks you |
| `message` | Answer a waiting direct child, grant it revised inputs or steer a running descendant |
| `cancel` | Cancel a subtree |

### What reaches each model

Each built-in role is a markdown file in [roles/](roles/): model, thinking, tools and capabilities in the frontmatter, instructions in the body. [lead.md](roles/lead.md) also holds the root's own prompt sections. [prompts/](prompts/) holds the text every child receives, guidance shared by leads and children, and the follow-up messages sent when a model must answer children or submit a result. [context.ts](pi/context.ts) decides which sections apply. The root receives Factory’s Pi prompt section alongside its normal Pi instructions. Each child starts a separate Pi session with its role, assignment, original job requirements, selected artifacts and the trusted `AGENTS.md` at its workspace root when present. The parent conversation, `APPEND_SYSTEM.md`, user extensions and skills stay out of child sessions. Matching memory is added only to outgoing requests.

All artifact previews share 4,500 characters per assignment. The full text stays available by exact ID through `inspect`. Large older tool outputs become pointers after three lead turns or eight child turns. Pi keeps the full results in the original session.

### Planning and dispatch

For substantial work, write the decisions once. Publish a plan with the interface, reasons, examples, failure cases, unknowns and checks that matter to downstream workers. Use a domain lead where an area needs its own design judgment. Group a long list of requests by file ownership and account for every item. For example, twenty UI fixes touching four components might need four workers. Tightly coupled changes can stay with one owner.

For the pagination example, suppose `job publish` returned `a-123@1`. The following `delegate` call shares that plan with two workers.

```json
{
  "inputs": ["a-123@1"],
  "wait": true,
  "assignments": [
    {
      "profile": "worker",
      "objective": "Follow the cursor across empty pages.",
      "scope": ["src/client.ts"],
      "references": ["src/client.ts#fetchPage"],
      "acceptance": ["Keep the loop guard and public signature."]
    },
    {
      "profile": "worker",
      "objective": "Cover a blank page followed by records, and a repeated cursor.",
      "scope": ["test/pagination.test.ts"]
    }
  ]
}
```

Only `profile` and `objective` are required per assignment. Use `scope` for allowed file or directory paths, `references` for examples and individual `inputs` for additional evidence. Editable children receive independent worktrees from one parent snapshot. A read-only reviewer has no shell. For isolated tests, give the reviewer `workspace: "snapshot"` and one exact patch reference from a worker or `job snapshot`.

The default reply lists each launch ID or error in request order. With `wait: true` a successful launch returns collected `results` and `outstanding` IDs, waking early on a question. A launch error returns the launch list immediately. Successful siblings keep running. Use `await_results` to continue after a question or collect detached work. Large digests retain questions, problems and patch IDs. Inspect individual runs for exact evidence.

### Revisiting a decision

Workers choose local details and report consequential choices. When a design fails, the worker calls `ask` with evidence, impact and an alternative. The nearest responsible lead evaluates the evidence independently. For example, it can overturn a plan to stop at an empty page after confirming that the server returned a continuation cursor.

To change a shared plan, the author publishes a new revision with `previous: "a-123@1"`. The parent sends each affected live direct child a `message` such as `{"id":"run-123","text":"Follow the cursor. The fixture reproduces the missing records.","inputs":["a-123@2"]}`. Original revisions remain readable. Other workers and earlier reviews keep their pins and show stale dependencies. Use `inspect` with `filter: "stale"` to decide which work to revisit. Changing write scope requires a new assignment. A grant never changes a profile or widens permissions.

A child waits in its existing session. An issue beyond the parent’s authority goes up through `ask`. Only the root asks the user about changed requirements or irreversible choices. Without a dialog the root stays within the original request and reports assumptions. A parent that twice tries to finish while ignoring a question sends a fallback answer.

### Integration and verification

Children end with `submit_result`. Missing submissions and out-of-scope edits go back to the same child for up to two repairs. Pi handles transient provider retries. Failed work remains inspectable in its private directory.

After reviewing candidates, call `job` with `{"action":"accept","ids":["run-123","run-456"],"command":"npm test"}`. Acceptance stops at the first conflict. Earlier patches stay applied and the remaining IDs are returned. The command runs once after the whole batch succeeds. A failed check leaves the edits available for repair. Omit `command` for acceptance alone. Finishing always requires a separate `job finish`.

To decline a patch, call `job` with `{"action":"reject","id":"run-123","reason":"Drops the next page."}`. A replacement can set `"reassigns":"run-123"`. It starts from the parent’s current tree, so restate the scope and revised inputs. The old worktree and evidence remain available.

## Rebuild and test

Use Linux, Bash, Git, Node 26 or later, npm, `fd`, and `rg`. Set a local Git author identity for task commits. From the repository root:

```sh
./setup.sh
./check.sh
```

Setup preserves an existing launcher or configuration. It adds a symlink in `~/.local/bin` when absent. The repository must remain at the linked location. You can always use the absolute path to `bin/pi-factory`. To upgrade Pi, change the pinned `@earendil-works/*` versions in the root `package.json`, run `npm install --ignore-scripts` and then `./check.sh`.

The [test map](ARCHITECTURE.md#testing-a-change) explains what each suite covers. The harness tests use temporary Git repositories, separate Pi sessions, and Pi's local faux provider. To exercise the launcher, parallel dispatch, revision grants and combined verification without credentials, run `./check.sh factory/test/cli.test.ts factory/test/orchestration.test.ts`. The CLI fixture configures both the root and the child with faux models in a temporary agent directory. Pi’s `--offline` flag alone only disables startup network activity.
