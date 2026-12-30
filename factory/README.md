# Pi Factory

Run `pi-factory ui` in a trusted project for the [browser workspace](#browser-workspace), or `pi-factory` for the terminal. Send new requests to the lead while agents are working. The lead can amend an assignment, start independent work, defer a request, or queue it behind a dependency. Related changes can share a verified local task branch. The lead stays in one Pi process and delegates even small edits in live mode.

The [harness map](../HARNESS.md) connects both extensions and their storage. The [Factory maintainer guide](ARCHITECTURE.md) maps each responsibility to its source and tests, follows one patch from assignment to commit, and explains recovery.

## Start here

Follow the [quick start](../README.md#quick-start) to install the pinned Pi release and sign in. The launcher loads Factory and the sibling [Pi Memory package](../pi-memory/README.md) when present. The default roles use OpenAI. Keep credentials in Pi’s credential store or your environment, outside `factory.json`.

Run one of these commands from the project you want the agents to work on.

| Command | Session |
| --- | --- |
| `pi-factory ui` | Start a fresh chat in a local browser workspace |
| `pi-factory ui --continue` | Open the most recent session for this directory, or start a new chat if none exists |
| `pi-factory` | Start Pi in the terminal with Factory’s live lead |
| `pi-factory --resume` | Choose a saved session in the terminal |
| `pi-factory --help`, `pi-factory ui --help`, `pi-factory memory --help` | Inspect the commands for each interface |

Both interfaces use the same Pi sessions and role settings. Close one before opening the same chat in another process. For a separate Pi directory, put `--agent-dir /path/to/agent` before the command. That directory has its own credentials, configuration, sessions and memory.

### Browser workspace

Open the complete private URL that `pi-factory ui` prints, including the part after `#`. Keep the process running. Closing a tab leaves work running. Pressing `Ctrl+C` in the terminal stops the server and its agents. Anyone with local access and the URL can read project data and direct agents with your permissions. Keep the URL private and avoid port forwarding.

#### Send work

Describe a goal and how you’ll know it works. Press `Enter` to send or `Shift+Enter` for a new line. A read-only request is a useful first step.

> Locate the pagination code and its tests. What does the client do with an empty page that still has a continuation cursor? Cite file paths and flag uncertainty. Leave the files unchanged.

Once you know the behavior, add the implementation request to the same chat.

> Follow the cursor across empty pages. Keep the public interface stable, cover a repeated cursor and run the regression tests. Report the task branch, commit and evidence.

The lead can publish a plan, ask a reviewer about termination conditions and split the client and test changes between workers. It can also send a small fix straight to one worker. While the lead is busy, **Steer now** delivers your message at the next turn boundary. **Follow up** waits until the current lead run finishes. The conversation shows queued messages and records delivered messages in the transcript.

#### Follow workstreams

A **workstream** groups related tasks on the [work board](../docs/design/factory-board.png). A **task** tracks an outcome, owners and dependencies. A **job** holds a Git branch for related changes. Several tasks can share a branch, and a read-only task can finish without one.

| Find | Where to look |
| --- | --- |
| A large backlog | Up to five unfinished streams start expanded. With more, use the [compact overview](../docs/design/factory-overview.png). Expand a row to reveal its tasks. Each row shows its three newest finished tasks and one button for the rest. |
| A specific task | Press `/` and search by stream, task, agent or branch. Status and team filters keep each matching stream together. `Ctrl+K` or `⌘K` searches the whole session and can reveal a filtered row. |
| A task | Open its card. Anything that needs attention comes first, then the latest result and who is working on it. Goals, evidence and the branch open below. Follow overlap warnings and dependencies to the other tasks. |
| An agent | Expand a domain lead in the sidebar or open the **Agent tree**. Finished branches fold into a chip such as **3 agents, 1 kept**. Failures, questions and patches nobody has reviewed always stay in view. Select an agent to see what it is doing now, give it guidance or stop it and the agents under it. |
| A change | Open an agent’s **Changes** for the files and the patch. Edits to tests or check settings are flagged above it. Select a branch in an expanded row to see worktree and cleanup status. |
| Usage | **Activity** starts with verified tasks, first-check passes and cost, then groups agents by task. **More numbers** covers tokens, lead context, coordination, throughput and quality. **Export JSON** downloads [session metrics](#reading-a-report) without chat text. |

Streams needing a decision appear first, followed by urgent, active, queued and completed work. Sorting and filters never change the lead’s queue. **Expand all** and **Collapse all** affect visible rows. The tab remembers your view for the open chat across live updates. Column counts reflect visible streams. The inbox count covers the whole chat.

Every closed section says what is inside, such as **Changes · 2 files, kept**. The tab remembers the ones you open.

#### Answer a decision

Open **Decisions** or the [Decision inbox](../docs/design/decision-inbox.png). The lead handles routine agent questions. For a new escalation, read the context and compare the options. The lead’s recommendation is marked on its option with the reason. **Supporting evidence** and **Affected work** open below. Choose an option, add a note or write your own answer. **Send decision** records your answer as evidence for linked work. **History** keeps answered and dismissed requests.

#### Configure roles

Open [**Roles**](../docs/design/factory-roles.png) in the navigation. Pick an existing role or use **New role** to start from a built-in profile. Set its model, thinking level and instructions. Leads choose a role by its **When to use it** line, so say what the role is for. **Permissions** and **Team** open below. **Team settings**, above the roles, holds the agent limit and project delivery. **Save changes** writes the same [`factory.json`](#profiles-and-delegation) used by the terminal. Changes take effect when you start or reopen a session.

Choose **Worker → Model** to switch implementations. The lead sees callable role names and their purposes. It decides how to split and sequence the work. You control the model behind each role. Keep provider names out of role instructions if you want to switch without rewriting them.

The optional Hybrid preset configures several roles at once.

1. Before launching the UI, run `pi-factory auth login deepseek --api-key`. Check credentials with `pi-factory auth check --provider deepseek --no-refresh`. Keep credentials for the models your other roles use.
2. Choose **Hybrid preset → Preview hybrid preset**. The draft sets scouts, workers, researchers and writers to `deepseek/deepseek-flash`. It preserves lead, domain lead and reviewer models. It adds a Flash `fastReviewer` and research and writing roles when missing.
3. Optionally set **Team settings → Agents working at once**. Blank leaves concurrency to the lead. The limit applies across the session tree and does not cap spend.
4. Review the draft and choose **Save changes**. After active work settles, open **Session history → New session** or reopen a saved chat.

Research and writing roles can use local material and approved `researchSources`. A writer can publish a document without a Git job. Changing the scout model here leaves the [memory refinement model](../pi-memory/README.md#choose-a-dream-model) unchanged.

#### Inspect context

Open **Strata → Context** to compare the configured preview with the last observed request in this runtime, when available. Inspect system and role instructions, appended prompts, core memory and personal instructions separately. Personal instructions live in `<agent-dir>/factory-instructions.md`. They apply to the main lead in every trusted Factory project from the next turn, even with `--no-memory`. Use [Topics, Skills and Source chats](../pi-memory/README.md#explore-strata) for the underlying evidence.

#### Troubleshoot startup

| Symptom | What to check |
| --- | --- |
| `pi-factory` is missing or opens another checkout | Run `command -v pi-factory`. Put `~/.local/bin` first on `PATH` or use this checkout’s absolute `bin/pi-factory` path. Setup preserves existing launchers. |
| `Invalid JSON in …/factory.json` | Compare the file named in the error with the [example](factory.example.json). Remove trailing commas or comments, then retry. `pi-factory --help` is available while you repair the file. |
| A provider is missing or a model fails | Run `pi-factory auth check --provider openai --no-refresh` for the default provider. A `ready` result checks credentials. Confirm account access to each [role model](#profiles-and-delegation) too. |
| Project instructions are missing | Run `pi-factory` in the terminal to review Pi’s trust prompt. Use the terminal for interactive Git initialization too. Exit before reopening the chat in the UI. |
| The URL fails or a port is busy | Open the latest printed URL in full. Omit `--port` for an available loopback port, or use `pi-factory ui --port 8787` for a fixed one. |
| The original checkout looks unchanged | Inspect the reported branch with `git diff HEAD...<task-branch>`. New independent jobs start at committed `HEAD`. The [worktree guide](#workspaces-and-recovery) explains review and recovery. |
| Work stopped after a restart | Use **Session history** to open the saved chat. Inspect and reassign interrupted work. Reopening restores recorded state without restarting agents. |

### Keep working in the same chat

The [Factory operating policy](OPERATING-POLICY.md) includes a worked example with four requests and the rules for delegation, decisions and cleanup.

While the pagination fix is running, you might send another message.

> Also cover an empty last page in the same fix. Start the unrelated docs typo now. Queue the CLI update until the client contract is settled. Ask me if the public return type needs to change.

The lead can grant the test owner a revised request, use a separate job for docs and give the CLI item a dependency. It decides how much planning each needs. Say “plan only” to stop at the design. Otherwise the lead can proceed once consequential decisions are settled. The closest owner handles reversible implementation details. The lead groups questions that require your judgment and presents recommendations in chat. Answer normally or use `/answer <decision-id> <text>` to target one explicitly. A correction sent with `/message` steers work without answering a pending live question.

**Live mode is the TUI and RPC default.** One selected Pi session branch owns the queue. Keep that Pi process open. Other chats have independent state and cannot steer this tree. Closing Pi stops its runs. On resume, inspect interrupted work and explicitly reassign it. Previously queued commands never run just because you reopened a chat. Use `pi-factory --factory-foreground` for the original blocking interaction and direct lead edits. Print and JSON mode always drain assignments before settling.

### Memory for this chat

Memory starts on for trusted, saved chats. Use `pi-factory --no-memory` before the first turn or `/memory off` during a chat. This stops both recall and capture, discards this chat's unprocessed excerpts and persists on resume. `/memory on` starts again with future turns. Other chats keep their own settings. Pi session files and previously published memories remain in place.

Use `/memory status` to inspect the queue, `/memory core` to preview the primary context and `/memory help` for commands. Storage is private to the Pi agent directory. Children get read-only access to matching project documents. The memory extension also works without Factory.

On first install, `setup.sh` selects the scout model for memory refinement. With a working systemd user session, the model processes eligible excerpts every six hours. This can incur charges. Otherwise, run `/memory dream` manually in the terminal. Use `pi-factory memory unschedule` to stop scheduled runs without turning off chat memory. See [configuration, evidence and privacy](../pi-memory/README.md).

### One-shot and resumed sessions

```sh
pi-factory --print "Review the parser for poor error messages. Give evidence only."
pi-factory --mode json --print "Use two scouts to compare the client and server validation rules."
pi-factory --continue
pi-factory --resume
```

Pi's JSON mode emits native events. Filter `entry_appended` events for custom entries named `factory.v1` and usage entries with kind `subagent`. The usage note is the assignment ID. Each child inference and automatic child compaction is accounted for once at the root. Cost figures use Pi's provider or catalog data. A provider can report zero or incomplete cost.

In live mode, Escape or RPC abort interrupts the lead turn. Dispatched work remains active. `/cancel` targets a work ID, operation or run. It leaves accepted changes in place. A commit already in progress must finish.

RPC clients can send a new `prompt` after the lead settles. During a streaming reply set `streamingBehavior` to `steer` or `followUp` as appropriate. A live `agent_settled` marks a chat turn. Track outstanding work through `entry_appended` for `factory.work.v1` (work, decisions and operations) and `factory.v1` (jobs, runs and artifacts). A `run` change holds the complete record when a run starts. Each later `runUpdate` carries the run `id`, the changed fields in `set` and the cleared field names in `unset`. Merge them in order. Sessions written before updates existed contain only complete `run` records, which replay unchanged. Rebuild from the selected branch on reconnect. Use `get_entries` and follow parent IDs from the current leaf. Commands such as `/work` are ordinary RPC prompts. Child questions, results and completed operations can start a new lead turn.

| Interactive command | What it shows or does |
| --- | --- |
| `/factory` | Profile defaults, configuration path, and session storage |
| `/memory` | Chat and project memory settings, queued work and dream status when the package is loaded |
| `/work` | Open requests, owners, priorities, blockers and operations |
| `/decisions` | Pending questions, choices, recommendations and affected work |
| `/answer <decision-id> <text>` | Record an answer and resume linked agents |
| `/jobs` | Selected job, branches, commits, and worktree paths |
| `/agents` | Parent and child relationships, status, and delegated cost |
| `/report` | Active job report, or the session report if no job is selected |
| `/report <job-id>` or `/report session` | A specific job or the entire selected Pi branch. Append a page number for large agent trees |
| `/artifacts` | Latest artifact revisions and stale dependencies |
| `/inspect <id>` | A job, an assignment, or an exact artifact such as `a-…@2` |
| `/message <id> <text>` | Steer a descendant. In foreground mode this also answers a waiting direct child |
| `/cancel <id>` | Cancel a work item, operation or assignment subtree |
| `/prune [--yes]` | List, confirm and remove worktrees of committed jobs and settled assignments |
| `/compact` | Use Pi compaction and restore a concise job summary |

## Reading a report

When the lead finishes a job, Pi shows a report after the final reply. In print mode it goes to stderr so scripts can use stdout for the answer. JSON and RPC consumers can read the `factory.report.v1` custom entry. The report stays outside the model conversation and takes no extra model call. Run `/report` at any time, including after resuming a session.

- **Elapsed time** runs from job creation to its latest finish, or to now for an open job. It includes idle time. Each agent has its own duration. Parallel durations can overlap.
- **Session tokens and cost** include the lead and each descendant once, including failed attempts. Live job reports include the assigned runs and earlier planning tied to their work IDs. Shared lead usage stays in the session total. Peak lead context is the largest recorded lead response usage, including its input, cache and output. The delegated share is the fraction of all tokens used by children. Lead inference time uses available response timings. Provider pricing can be missing, so zero reported cost does not establish that a run was free.
- **Delegation** shows usage by profile, peak active children across all levels, and the number of lead replies after its first dispatch. Dispatch time sums each batch’s time to its last successful launch. Queue time adds up the waits for execution slots across children. Both can overlap other work.
- **Patches** count decisions at every level. A worker patch accepted by a domain lead and the combined patch accepted by the root count separately. An unreviewed patch has no recorded decision. A pending patch has an unfinished integration. Only explicit replacement assignments count as reassignments.
- **Verification** refers to the job's combined tree. The failed check count also includes child checks and earlier failed attempts. A new edit can make a passing check stale. Use `/inspect` with the evidence ID for the command and output, or a run ID to see the assignment, checks and any rejection reason.

- **Verified tasks** count completed work items with evidence on committed, verified jobs, plus unbound work completed with cited evidence in a session report. A legacy job counts once. Each work item also lists its runs and cost, and descendants are charged to their root assignment's item. Splitting one request into several tasks can reduce the displayed cost per task even when total spend stays the same. Session cost per verified task divides total reported spend by that count, including unfinished work. Throughput uses elapsed wall time, including idle time. Read-only cost includes research and review. It can overlap unsuccessful run cost. Cache reads, writes and compactions come from Pi usage and session entries.
- **First checks** count the first recorded lead verification per job and requirements revision. Subsequent failures after a completed review count within the same job. They do not establish that the reviewer missed the defect. Verification duration sums timed commands. Earlier records can lack timing.
- **Rework cost** sums explicit replacement runs and their descendants once. It can overlap failed run cost. Inline repairs stay in the original run. Agent time sums running intervals and excludes queued or waiting periods. Decision wait sums each open or resolved interval. Parallel durations overlap.
- **Results per wake** counts completed child results per delivered live Factory notification, including wakes for questions and operations. Look at lead turns and response latency alongside this value. The lead may collect a result directly without a wake.
- **Pricing** is incomplete if a receipt has tokens but no confirmed charge. Pi can report zero for both free usage and missing rates. The UI marks partial sums and omits cost per verified task in those cases. A job with shared lead usage includes only its attributable work. Use `/report session` for total cost.
- **Export JSON** uses `factory.metrics.v1`. For compatibility, `verifiedOutcomes`, `costPerVerifiedOutcome` and `verifiedPerHour` still refer to verified tasks. It includes model and role IDs, assignment lineage, pinned revision IDs, outcomes, checks, timings and usage. It excludes paths, prompts, answers, verification output, commands and credentials. There is no project-wide metrics store. Compare matched tasks with the same acceptance criteria when changing a model or removing a rule.


Use `/report session` to include read-only investigations and planning before a job exists. Use `/jobs` to find an earlier job ID. For example, `/report job-123 2` shows the second page of that job's agent tree with the same totals.

## Workspaces and recovery

- Reading and planning can start without Git. Edits, shell access, and writable delegation use a task worktree. New independent jobs start at committed `HEAD`. Dirty, staged, untracked, and ignored files in the original checkout stay there. Paths listed in `shared` (default `node_modules`) are symlinked from the original checkout into every worktree, so children can run checks without installing. A path is linked only if Git ignores the link: `.gitignore` must use `node_modules`, not `node_modules/`, which matches directories only. `job create` warns about any shared path it could not link. Installing into a linked path changes your checkout, so agents treat dependency changes as a decision to ask about.
- For an empty project the lead can initialize an empty Git base after you confirm it in a dialog. Without an interactive interface, initialization is refused. That operation leaves local files untracked or staged as they were. Commit any existing project files you want included in the base first.
- Live Factory automatically releases clean, inactive committed worktrees when the lead moves on, and can release the selected committed worktree on shutdown. It preserves job branches, artifacts, traces, dirty files, unexplained ignored files and workspaces whose ownership or state is uncertain. Reading or reopening a released job restores its branch at the same path. `/prune` previews further candidates in the current Pi branch. Review carefully before confirming. Explicit pruning can discard rejected and superseded child workspaces, including files inside them.
- A follow-up can reopen a finished branch, select another open job, or create a dependent branch from a previous job's commit or current snapshot. A running assignment keeps its original job when the lead switches tasks.
- File writes check the worktree boundary and any repository-relative scope. The complete worker diff is checked again before it becomes eligible for acceptance. Commands execute locally with your user permissions. **Git worktrees provide file separation only.** Shell commands, Git hooks, other extensions, and project code can reach the host, credentials, network, and other paths. Use a separate container or VM for untrusted code. Use a single writer for each session and task branch.
- Acceptance checks for overlapping changes and records the expected trees before and after applying the patch. After a crash during acceptance on the job branch, inspect the pending assignment and repeat acceptance. It recognizes an already applied patch. If the tree has diverged, reconcile the worktree and resume, or reject the assignment to abandon the pending write and keep the files as they are. A pending write inside an interrupted domain belongs to that domain’s private worktree. Inspect its files and explicitly reassign any work worth recovering. Interrupted model runs are marked for inspection and explicit reassignment. They never restart automatically.
- A passing verification command must leave the Git tree unchanged. A later edit invalidates it. Starting a new check clears the previous pass, even if the command fails to start. Finishing stages the verified paths and uses normal local Git commit hooks. By default only the local task branch advances. [GitHub delivery](#github-delivery) can take a verified commit through a pull request. Use `git diff HEAD...<task-branch>` to review a finished branch or work directly in the path from `/jobs`.
- Child worktrees are removed when their work exists elsewhere: an accepted patch that still matches, or no changes at all. Ignored files such as build output and shared links do not prevent removal. Failed, rejected, conflicting and unexpectedly changed worktrees are retained. Inspect with `git worktree list`. Use `git worktree remove <path>` only after checking the work and deciding you no longer need that workspace. The local branch remains.
- Pi's active session branch records job and assignment state. Exact artifacts, command output, and child session traces live under `<agent-dir>/factory/<session-id>/`. These can contain sensitive project data. Keep this directory private and outside the repository. Pi's `--no-session` disables normal parent resumption. It does not erase the child artifacts or worktrees. Pi tree navigation changes conversation state and leaves Git files in place.

### GitHub delivery

Use **Roles → Team settings → Project delivery** in a trusted project. Check the repository and base branch shown under the selector. **Save changes** and open a new session or reopen the current one. The browser and terminal share this setting.

| Setting | What the live lead does after verification |
| --- | --- |
| Keep verified commits local (default) | Commits on the task branch and stops there |
| Push and open a pull request | Pushes the verified revision, opens or updates its PR and leaves the merge to you |
| Open a pull request and merge when ready | Also waits for GitHub checks, required approvals and a clean merge before merging the verified revision |

**Connect the project.** Use a single GitHub.com `origin` with Git push access. Both fetch and push must point to the same repository. If the default branch is missing locally, run `git remote set-head origin --auto` after fetching. For API access, use [GitHub CLI](https://cli.github.com/manual/gh_auth_login) with `gh auth login` or launch Factory with `GH_TOKEN` or `GITHUB_TOKEN`. The account needs repository write access, permission to read checks, statuses and reviews, and permission to create and merge pull requests. Keep credentials out of settings, prompts and PR text.

**Set a required check.** To pin the exact local command, add `requiredChecks` to `<agent-dir>/factory.json`. The example includes the equivalent of saving merge permission in the browser. Use the original checkout’s absolute path, the repository name and its actual base branch. Keep your existing profiles.

```json
{
  "requiredChecks": { "/absolute/path/to/project": "./check.sh" },
  "delivery": {
    "/absolute/path/to/project": {
      "repository": "team/project",
      "base": "main",
      "mode": "merge"
    }
  }
}
```

Use `"mode": "pr"` to stop at the PR. Remove the checkout’s delivery entry to keep future work local. New grants take effect on session open. The harness rechecks the current grant before remote writes. Foreground runs and untrusted projects stay local. Only the lead can use Factory’s delivery actions. Worktrees and tool permissions do not sandbox shell commands.

**Give a narrower instruction when needed.** Say “keep this fix local” or “open a PR and leave the merge to me.” The lead can restrict `job finish` with `delivery: "local"` or `delivery: "pr"`. It supplies a public title and summary. Reopening a job with local-only commits keeps its history local. Delivery runs on the job’s queue, so independent work can continue.

**Follow progress.** Open a branch on the board for the PR link, blocker or merge commit. In the terminal, use `/jobs` or `/report`. The harness checks GitHub every 15 seconds for up to 15 minutes. It needs two clean observations of the same base and verified head. A project with no GitHub checks still needs local verification and clean mergeability. If another change lands first, Factory verifies the combined tree in a separate worktree. A merge updates GitHub. It leaves your checked-out branch and files alone.

**Recover safely.** Failed checks, open review threads, missing access or changed refs stop delivery. The local commit is preserved. After resolving the cause, ask the lead to retry delivery for the job ID. Its `job` tool uses `{"action":"deliver","jobId":"job-…"}` to reconcile the branch and PR before any write. Session restore never retries automatically. For code changes, reopen the job and verify again. Start a new job after a merge.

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

Custom profiles inherit from a built-in profile. They can change `model`, `thinking`, `instructions`, `tools`, and `capabilities`. The capabilities are `delegate`, `edit`, `verify`, `research` and `workflow`. `research` applies only to read-only assignments. `workflow` lets a delegating role start [ready-made workflows](#ready-made-workflows). Accepting or rejecting a patch needs `delegate` and `edit`. Every role can publish artifacts. Only the operator configures child models and thinking levels. Assignments choose a profile. This also applies to nested delegation. The launcher's `--model` and `--thinking` flags apply to the interactive lead. An unknown child model fails explicitly. Pi may adapt thinking levels to model support.

Use `purpose` for a short description the parent sees when choosing a role. The main lead can call every child role. Other delegating roles can call members of their own `team` (default `Engineering`) and named exceptions listed in `alsoCalls`. For example, a research lead with `"alsoCalls": ["reviewer"]` can request an engineering review. Team membership never grants tools or write access.

The [permission rules](core/permissions.ts) combine the profile, workspace and actor. The `lead` profile is reserved for the root. Only the root can create, select, reopen, initialize or finish a job.

The following settings are optional.

- `maxConcurrentChildren` optionally limits active children across the session tree. Without it, all eligible assignments can run in parallel. Explicit limits still apply. Dependencies, deferrals and unanswered decisions still block related work. Waiting on a question or other children releases the slot, so a domain lead can supervise workers even at a limit of one. Queued live edits acquire a slot before creating a private worktree. At capacity, eligible work uses priority, a boost for dependencies and waiting time. Priority changes never preempt running children. The execution limit does not cap disk usage or total spend.
- `workflowLimits` caps [ready-made workflows](#ready-made-workflows). The defaults are `{"workersAtOnce":12,"workers":100,"costUsd":5,"sessionCostUsd":20}`. The first three apply to each workflow, and the last one covers every workflow in the session. At a limit a workflow starts no more workers, keeps what is finished and reports what is left. Workers already running can finish, so spending can pass a limit slightly. Usage without a reported price counts at ten cents per million tokens.
- `verifyTimeoutMinutes` stops a `verify` command that runs longer, together with every process it started, and records it as a failed check. Processes a check leaves running in the background are also stopped when it ends. The default is 30 minutes. A request that cannot start a command, such as one with no command and no required check, keeps the previous result.
- `requiredChecks` maps the absolute path of the original checkout root to an exact command. A configured job can run `{"action":"verify"}` to use it. Other checks can still run. Only a successful required command on the current combined tree permits `finish`. With no mapping, the lead chooses the command. Configuration comes from the agent directory. Restart after edits.

- `researchSources` maps names to user-approved HTTPS search endpoints, for example `{"docs":"https://docs.example.org/search?q={query}"}`. With no sources the tool is absent. Only a read-only assignment whose profile has the `research` capability can use it in a trusted project. The built-in scout has it, and a custom profile can add it. Each call sends the chosen query to the configured service, so enable only sources you trust with those terms. Use public queries and credential-free URLs. Requests use GET, omit credentials, reject redirects, time out after 15 seconds and retain up to 64 KiB of text or JSON. The artifact records the URL, retrieval time, truncation and the full response. The tool result shows a bounded preview with HTML tags removed. Treat external material as untrusted and inspect the original citations.

| Default profile | Workspace | Job actions | Can delegate |
| --- | --- | --- | --- |
| Lead | Read and coordinate live, direct edits in foreground | All actions | Yes, and can start workflows |
| Domain lead | Private editable worktree | Publish, snapshot, accept, reject, verify | Yes, and can start workflows |
| Worker | Private editable worktree | Publish, snapshot, verify | No |
| Scout | Read-only | Publish | No |
| Reviewer | Read-only by default | Publish, and verify in a snapshot | No |

The model sees only the job actions and fields that apply to its role. A default worker can edit scoped files and run checks. Its parent decides whether to accept or reject the patch.

Tools follow the active role and mode.

| Tool | Purpose |
| --- | --- |
| `work` | Live lead can create, update, defer, resume, cancel or complete an outcome |
| `research` | Read-only assignments with the `research` capability can query a configured source and save cited evidence |
| `job` | Create, select, reopen, initialize, publish, snapshot, accept (a batch), reject, verify, or finish within the caller's capabilities |
| `delegate` | Launch parallel assignments with shared or individual inputs. The live lead always gets IDs immediately |
| `workflow` | The lead and domain leads can start a [ready-made workflow](#ready-made-workflows). Returns a run ID that `inspect`, `message` and `cancel` accept |
| `inspect` | Show load and outstanding work (open jobs, live or undecided agents, recent artifacts and omitted counts), filter by `work`, `impact`, `active`, `patches`, `attention`, `stale` or `all`, or page through an ID, trace or prior tool result |
| `await_results` | Poll at the live lead. Other parents can wait for selected children, any result or all results. Returns early when a child asks a question |
| `ask` | A child waits for its parent. A live root records a question for you and keeps working |
| `message` | Answer a waiting direct child, grant it revised inputs or steer a running descendant |
| `cancel` | Cancel a subtree, work item or operation |

### What reaches each model

Each built-in role is a markdown file in [roles/](roles/): purpose, model, thinking, tools and capabilities in the frontmatter, instructions in the body. [lead.md](roles/lead.md) also holds the root's own prompt sections. [prompts/](prompts/) holds the text every child receives, guidance shared by leads and children, and the follow-up messages sent when a model must answer children or submit a result. [context.ts](pi/context.ts) decides which sections apply, so each rule is written once and reaches only the roles it concerns. Leads see each role they can call with its purpose. The lead's own prompt replaces Pi's default introduction. A system prompt you set in Pi and the rules of your other extensions stay. Each child starts a separate Pi session with its role, assignment, original job requirements, selected artifacts and the trusted `AGENTS.md` at its workspace root when present. The parent conversation, `APPEND_SYSTEM.md`, user extensions and skills stay out of child sessions. Matching memory is added only to outgoing requests.

An assignment is a short brief: the outcome, the files in scope, how to tell it is done, what is decided and when to ask. Requirements and a lead's plans follow as binding. Patches, command output and other agents' reports come last, marked as information, in blocks their contents cannot close.

All artifact previews share 4,500 characters per assignment. The full text stays available by exact ID through `inspect`. Routine text output from read, grep, find, ls and bash above 8,000 characters gets the same head and tail preview from its first request onward. `inspect` with the original `toolCallId` retrieves the saved output. Errors, images, explicit inspections and handoffs stay intact. This keeps old previews stable as the chat grows. Actual prefix reuse depends on the provider.

Pi controls automatic compaction. Trusted children inherit the launch project's merged Pi compaction settings at session start, including `compaction.modelOverrides` in `settings.json`. The threshold is the model context window minus `reserveTokens`. For a 400,000-token model, a reserve of 50,000 targets 350,000. A 272,000-token model with the default 16,384 reserve compacts around 255,616. Choose overrides per exact provider/model and preserve enough output headroom. The default recent tail is 20,000 tokens. Factory restores work and decision pointers after compaction, and a child gets its whole assignment again with the IDs of agents it has not collected.

### Planning and dispatch

A request can exist before it needs a branch. The following are example tool calls. The lead can skip or combine steps according to the task.

| Situation | Tool call |
| --- | --- |
| Record a request | `work {"action":"create","request":"Support cursor pagination","priority":"normal"}` |
| Find existing owners | `inspect {"filter":"impact","paths":["src/client"]}` |
| Delegate design without writes | `delegate {"work":"work-a","assignments":[{"profile":"domainLead","workspace":"read","objective":"Resolve the cursor contract and publish a kickoff"}]}` |
| Bind that request after planning | `job {"action":"create","work":"work-a","objective":"Pagination"}` |
| Try a hard fix several ways | `workflow {"name":"race","work":"work-a","task":"Fix the cursor","check":"npm test -- pagination"}` |
| Start fresh with a reviewed revision | `delegate {"work":"work-a","inputs":["a-plan@2"],"assignments":[{"profile":"domainLead","objective":"Implement and verify the contract"}]}` |
| Revise a live request | `work {"action":"update","id":"work-a","request":"Cover empty last pages","priority":"urgent"}` |
| Add dependent work to the same branch | `work {"action":"create","jobId":"job-a","request":"Update the CLI","after":["work-a"]}` |
| Group one consequential choice | `ask {"question":"May the return type change?","context":"Existing clients expect an array.","ids":["run-a","run-b"],"choices":[{"label":"Keep the array","pros":"No client changes.","cons":"Needs a separate cursor API."},{"label":"Return a page","pros":"One call includes the cursor.","cons":"Breaks existing clients."}],"recommendation":"Keep the array","rationale":"We can ship pagination without forcing an upgrade."}` |

Queued live edits check their effective plan, request and decision inputs before starting. If a revision is obsolete, the assignment returns a cancellation with the affected references. The task stays open for the lead to reconcile or reassign. Current grants supersede old pins. Running edits keep their workspaces and must still pass acceptance. Read-only workers can inspect historical materials.

Use the returned IDs. `after` controls admission and never merges branches. It can be replaced with `[]`. A cancelled prerequisite shows as `<id>:cancelled` until the lead changes the dependency. New links to cancelled work are rejected. `defer` pauses admission, including reacquisition after a wait. A running agent can still reach its next wait or finish. Use `work complete` with an artifact reference, such as a scout's report, as evidence for read-only outcomes. Deferred work never blocks `job finish`. The commit releases it for a later job, and `update` with `jobId` binds it again. On a shared branch the lead can mark a prerequisite complete after verifying its contribution. A final `job finish` checks the combined tree and closes remaining reconciled work.

For substantial work, write the decisions once. Publish a plan with the interface, reasons, examples, failure cases, unknowns and checks that matter to downstream workers. Use a domain lead where an area needs its own design judgment. Group a long list of requests by file ownership and account for every item. For example, twenty UI fixes touching four components might need four workers. Tightly coupled changes can stay with one owner.

For the pagination example, suppose `work-a` is bound to the pagination job and `job publish` returned `a-123@1`. The live lead can send that exact plan to two workers in one `delegate` call.

```json
{
  "work": "work-a",
  "inputs": ["a-123@1"],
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

The live lead always receives the launch IDs or errors immediately in request order. For a child or foreground lead, with `wait: true` a successful launch returns collected `results` and `outstanding` IDs, waking early on a question. A launch error returns the launch list immediately. Successful siblings keep running. Use `await_results` to continue after a question or collect detached work. Large digests retain questions, problems and patch IDs. Inspect individual runs for exact evidence.

### Ready-made workflows

One worker handles an ordinary task. A workflow runs several workers through fixed steps when a task has one of these shapes. Code decides what happens next and the harness runs every check itself, so the lead gets one result and one wake instead of a report from each worker.

| Workflow | Use it when | What happens |
| --- | --- | --- |
| `fan_out` | There are many different pieces | One worker per item. Patches are merged and checked together, or findings become one report |
| `migrate` | The same change is needed in many places | Workers find every place and change one tricky case. After the lead approves that example, the rest follow in small checked batches |
| `race` | One hard task has a check that fails now | Several workers try it. The first patch to pass wins and the rest stop. If none pass, a second round sees the failures |
| `repair` | A command keeps failing | Workers fix and rerun it until it passes or two rounds make no progress. A round is merged only if it leaves fewer failing lines |
| `write_tests` | There is no reliable check yet | One worker writes tests and others try to get wrong code past them. Returns only the tests and the command that runs them |
| `review` | A patch or plan is risky | Workers try to break it, check project rules and look for weakened tests. Others try to disprove each concern. A proven failure comes with its command, output and any test it needs |
| `sweep` | Every case of something must be found | Workers search in rounds until two find nothing new, and others try to disprove each case |
| `diagnose` | A bug has no known cause | Workers propose causes from different evidence, and others test each one in an isolated copy |

For example, this call races three workers on the pagination fix.

```json
{
  "name": "race",
  "work": "work-a",
  "task": "Follow the cursor across empty pages.",
  "scope": ["src/client.ts"],
  "check": "npm test -- pagination"
}
```

- **The check decides.** `race`, `repair` and `migrate` need a command that passes only when the work is right. It runs for each attempt, one at a time, so keep it focused. `race` refuses a check that already passes. Use `write_tests` when none exists.
- **Tests stay fixed.** `race` and `repair` discard a patch that changes tests or check settings, such as `tsconfig.json` or ESLint rules, unless `scope` names those files. A broad scope such as `src` does not count. Scripts in `package.json` are not covered, so set a `scope` that leaves them out.
- **The result is an ordinary patch.** Review it and accept it like any worker's. If a combined check still fails, the workflow says so. The job still needs its own passing check before it can finish.
- **Questions come to whoever started it.** They arrive one at a time. A `migrate` example waits for Approve, Stop or what to change. A message to a running workflow reaches its current and later workers.
- **Roles still choose the models.** Set `role` to use another configured role. `review` prefers the hybrid preset's `fastReviewer` when it exists.
- **Copies are cleaned up.** After a success, unused, review and experiment copies are removed. Finished work in them stays readable as saved patches. After a failure, every copy stays for inspection.

The board shows a workflow with its current step above its workers. A label such as **Attempt 2** tells them apart for you, and the workers never see it. **Activity** and `/report session` list how often each one ran, how many completed and what they cost. A workflow interrupted by a restart has to be started again. Agents cannot write their own workflows yet.

### Choosing a delivery mode

This setting controls when workers report back. Live leads can send `delegate` with `notify: "batch"` when independent results belong together. Ordinary successes arrive together on batch completion or after 30 seconds from the earliest held result. Questions, failures, significant findings, stale inputs and blockers bypass the hold. Use the default `asReady` for work that unblocks another assignment. In either mode the board updates continuously, results can be collected explicitly, and notifications wait while the lead is busy. Child collection and foreground behavior are unchanged.

### Revisiting a decision

Workers choose local details and report consequential choices. When a design fails, the worker calls `ask` with evidence, impact and an alternative. The nearest responsible lead evaluates the evidence independently. For example, it can overturn a plan to stop at an empty page after confirming that the server returned a continuation cursor.

To change a shared plan, the author publishes a new revision with `previous: "a-123@1"`. The parent sends each affected live direct child a `message` such as `{"id":"run-123","text":"Follow the cursor. The fixture reproduces the missing records.","inputs":["a-123@2"]}`. Original revisions remain readable. Other workers and earlier reviews keep their pins and show stale dependencies. Use `inspect` with `filter: "stale"` to decide which work to revisit. Changing write scope requires a new assignment. A grant never changes a profile or widens permissions.

A child waits in its existing session. An issue beyond the parent’s authority goes up through `ask`. Only the root asks the user about changed requirements or irreversible choices. In live mode a parent answers its direct child using `message` with the matching `questionId`. When escalation reaches the user, the lead records the answer using `message` with the decision ID as `id`. A repeated unresolved question moves up a level. In foreground mode an unanswered question retains the original within-scope fallback.

### Integration and verification

Children end with `submit_result`. Missing submissions and out-of-scope edits go back to the same child for up to two repairs. Pi handles transient provider retries. Failed work remains inspectable in its private directory.

For concurrent jobs pass the explicit `jobId`. Live lead calls for acceptance, rejection, verification, snapshots, reopening and finishing return operation IDs. They execute in order per job and can overlap on different jobs. Inspect an operation ID for its result. A failed operation stops already queued successors on that job. After checking the failure, submit a new action.

After reviewing candidates, call `job` with `{"action":"accept","ids":["run-123","run-456"],"command":"npm test"}`. Acceptance stops at the first conflict. Earlier patches stay applied and the remaining IDs are returned. The command runs once after the whole batch succeeds. A failed check leaves the edits available for repair. Omit `command` for acceptance alone. Finishing always requires a separate `job finish`.

To decline a patch, call `job` with `{"action":"reject","id":"run-123","reason":"Drops the next page."}`. A replacement can set `"reassigns":"run-123"`. It starts from the parent’s current tree, so restate the scope and revised inputs. The old worktree and evidence remain available.

## Rebuild and test

Use the [quick start prerequisites](../README.md#quick-start). Run these commands from the repository root.

```sh
./setup.sh
./check.sh
```

Setup preserves an existing launcher or configuration. It adds a symlink in `~/.local/bin` when absent. The repository must remain at the linked location. You can always use the absolute path to `bin/pi-factory`. To upgrade Pi, change the pinned `@earendil-works/*` versions in the root `package.json`, run `npm install --ignore-scripts` and then `./check.sh`.

The [test map](ARCHITECTURE.md#testing-a-change) explains what each suite covers. The harness tests use temporary Git repositories, separate Pi sessions, and Pi's local faux provider. To exercise the launcher, parallel dispatch, revision grants and combined verification without credentials, run `./check.sh factory/test/cli.test.ts factory/test/orchestration.test.ts`. The CLI fixture configures both the root and the child with faux models in a temporary agent directory. Pi’s `--offline` flag alone only disables startup network activity.
