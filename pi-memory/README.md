# Pi Memory

Pi Memory is a standalone Pi extension. It surfaces a small set of essential facts and makes other observations, procedures and possible improvements searchable. It works in plain Pi and Pi Factory. Use Node 26 or later with SQLite FTS5 and Pi 1.10.0 or a compatible version.

In the [Factory browser](../factory/README.md#browser-workspace), open [Strata](#explore-strata) to inspect what reaches a model and why. The [maintainer guide](ARCHITECTURE.md) follows one fact through capture, both dream passes and recall. It maps the source files to storage, policy and tests.

## Start with one chat

Pi Factory loads the sibling `pi-memory` package automatically when it is present. For plain Pi, point Pi at this directory. A local install keeps a reference to the directory, so keep the files in place.

```sh
pi -e /absolute/path/to/pi-memory
pi install /absolute/path/to/pi-memory
```

The first command tries the package once. The second installs it for future Pi sessions. If using an archive, extract it and point Pi at the directory containing `package.json`.

**New trusted, saved chats start with memory on.** Run `/memory off` to stop recall and capture for this chat. Use `/memory on` to start again. The switch follows the session ID across restarts and tree navigation. The terminal displays `memory off` while inactive. To start with memory off, use `pi-factory ui --no-memory` in the browser, `pi-factory --no-memory` in the terminal or `pi --no-memory` with the standalone package installed.

- Switching off removes that chat's queued, unprocessed excerpts and invalidates any pending publication from them. A request already sent to a provider cannot be recalled.
- Switching on captures only future turns. No history import runs on install, resume or re-enable.
- Other chats keep their settings. Previously published knowledge stays available to them. Use `/memory forget` to remove an item.
- Pi still saves its own transcript. Earlier answers and text the assistant quoted remain in it. Pi's `--no-session` and untrusted sessions disable this extension's capture and recall.
- Use `/memory disable --project` for a project-wide pause and `/memory enable --project` to resume. A project pause keeps pending evidence. Explicit chat opt-outs still apply when the project resumes.

Try a correction in a saved chat.

```text
/memory remember checks Run ./check.sh before publishing.
/memory core
/memory correct checks Run ./scripts/check.sh before publishing.
/memory history checks
/memory off
/memory on
```

## Explore Strata

Run `pi-factory ui` in the project and select **Strata**. Inspecting memory and opening sources are local operations. [View an example topic with two citations](../docs/design/factory-strata.png).

| Layer | What to inspect |
| --- | --- |
| **Context** | Choose a role and inspect the system prompt, appended instructions, project files and selected core memory. Compare the current preview with **Last observed** when this runtime has seen a request. |
| **Topics** | Find a project fact or decision. Open a revision and follow its **Sources** to the original evidence. |
| **Skills** | Read a procedure, when it applies, how to verify it and what to avoid. |
| **Source chats** | Search eligible captured turns in this project. Open an excerpt or use **Show this chat** to see other captured ranges in that session. |

Use **Correct** to publish a new revision, **Approve** to endorse one or **Retire** to withdraw it. To recover an earlier version, select it in the revision history and choose **Restore**. Earlier evidence stays attached to its original revision. Some sources can become unavailable if a chat is disabled or its session file moves.

**Personal instructions** are separate from learned memory. Saving them in Context updates the main lead in every trusted Factory project on its next turn, even with memory off. Child agents do not inherit them.

## Choose a dream model

A *dream* is a refinement pass over queued evidence. Local capture, recall and explicit edits work without a dream model. A configured dream sends bounded excerpts and related documents to the selected provider and can incur charges. The queue may contain earlier evidence from any trusted project using this Pi directory. Pi can trust directories with no project resources without prompting.

On first install, Factory’s `setup.sh` selects the scout model. A working systemd user session enables scheduled refinement every six hours. Other systems get manual mode. Changing roles later leaves this setting alone. Plain Pi users choose a model explicitly. To change it and run a pass from the terminal chat, replace `provider/model` with an exact Pi model ID.

```text
/memory configure provider/model 6
/memory status
/memory dream
```

Without `--manual`, configuration validates the model and installs one Linux systemd user timer per agent directory. The default refinement interval is six hours. The timer checks every 15 minutes. The check exits before launching Pi when no project has due work. Normal chat runs never wait for the timer. Each run processes a project’s eligible episodes in groups of 12. Episodes that arrive during a run wait for the next one. A failed batch stops the run, keeps its evidence and the previous published version. Invalid individual proposals are dropped and the rest publish. A batch whose model output has nothing usable three times is quarantined and counted in `/memory status`, so it cannot block later evidence. `/memory requeue` returns it to the queue.

Use `/memory configure provider/model 6 --manual` for manual dreams only, including on systems without systemd. Use `/memory unschedule` to remove an installed timer before moving or removing the package. A scheduled run needs Pi credentials available to the user service and a provider available to headless Pi without auxiliary extensions. The model adapter never silently substitutes the chat model. A manual dream bypasses the clock and still requires eligible evidence.

## Read and manage memory

Run `pi-factory memory --help` in a shell or `/memory help` in a terminal chat. The shell commands below run without opening a chat. The first shows the current project’s queue and model. The second stops scheduled refinement for this agent directory. It leaves local capture, recall and manual dreams available.

```sh
pi-factory memory status
pi-factory memory unschedule
```

Use the following commands inside a terminal chat. The per-chat switches `/memory on` and `/memory off` need a saved chat.

| Command | Effect |
| --- | --- |
| `/memory status` | Show chat and project state, pending count, review items, model and last batch |
| `/memory core` | Preview the primary context |
| `/memory list` | List documents including candidates and revision numbers |
| `/memory search <words>` | Search published topics and skills |
| `/memory episodes <words>` | Search this project's bounded session excerpts |
| `/memory show <id>` | Inspect a document with its evidence IDs or an episode with its session reference |
| `/memory history <id>` | Show document revisions |
| `/memory remember <id> <fact>` | Publish a user-supplied project fact immediately |
| `/memory remember personal/<id> <fact>` | Make a preference available across trusted projects |
| `/memory correct <id> <text>` | Replace a fact or a skill's steps with a user-supplied correction |
| `/memory approve <id>` | Publish a suspended (`review`) document as your own decision |
| `/memory share <id>` | Copy a published item into personal memory without its evidence or history |
| `/memory retire <id>` | Hide a document and preserve its history |
| `/memory rollback <id> <revision>` | Publish a previous revision as a new user decision |
| `/memory requeue` | Return quarantined episodes to the queue, for example after changing the dream model |
| `/memory forget <id>` | Delete indexed revisions and their source excerpts, suppress the IDs and quarantine dependent documents |

A shared copy is independent. To forget it, address `personal/<id>` explicitly. Deletion does not erase the original Pi sessions (including lookup results saved in them), external backups, assistant quotes or previously transmitted data. Use lowercase IDs with digits and hyphens. For a manual-only configuration from the shell, use `pi-factory memory configure provider/model 6 --manual`.

## How the three tiers work

1. **Primary memory** adds essential facts and a lookup hint to outgoing requests in enabled chats. The default budget is 512 estimated tokens at four characters per token. An existing `primaryTokenBudget` setting takes precedence. Automatic context stays out of the session file. Corrections, retirement and deletion take effect on the next request.
2. **Refined memory** holds attributed observations, hypotheses and conditional playbooks. Use `memory_search` and `memory_read` for details. Explicit reads become ordinary tool results saved in the session. Playbooks grant no permissions.
3. **Episodic memory** indexes short user and assistant excerpts, checks and IDs of recalled revisions. It omits hidden reasoning, raw tool output and automatic memory. Redaction of common credentials is best effort. Switch off before sensitive work.

With memory enabled, the lead can set `sources: true` on `memory_search` to search the full visible text of this project's captured turns. Use the returned `source/…` ID with `memory_read`, optionally passing a character `offset` to continue past 4,000 characters. Children cannot search or read source chats. This is separate from `episodes: true`, which still searches the short excerpts used by dreams.

The Factory workspace's **Strata** view follows source citations to a recorded range in the original Pi file. SQLite keeps a contentless FTS5 index of redacted visible text. It indexes new eligible turns at capture and existing captured ranges on the first source search. It never imports uncaptured history. The index retains searchable terms from those turns. Protect your agent directory. Turning off a chat blocks its source ranges and drops pending evidence. Forgetting an episode removes its search entry. Missing or mismatched session files cannot be opened through the viewer.

A dream considers user statements, the assistant’s account and recorded check outcomes separately. User decisions take priority. A job’s design stays with the job. Reusable lessons can explain the conditions behind a choice, conflicting evidence and what to test next. For example, a pagination incident might suggest testing empty pages with a cursor. It does not establish a universal rule for every API.

The first pass proposes revisions. Code validates fields, redaction and citations. A `user` fact must quote a sentence or line from the cited user text. A `check` fact names an actual passing command. A failure that is still the latest result for its command in a dream batch suspends a matching automatic check or procedure for review. A failure followed by a pass, in the same turn or a later one, is ordinary development. Manual decisions from `remember`, `correct`, `approve` and `rollback` stay protected.

The second pass considers age, reads and prior selection. It can select up to 16 eligible automatic topics and retire up to eight stale documents. Fresh revisions survive that batch. Approved topics remain pinned. Among automatic documents, only user quotes and verified pass records can enter primary facts. Observations, hypotheses, approaches and older automatic documents without attribution remain available by lookup. Retired documents keep their history. A transaction commits revisions, selection and queue acknowledgements together.

The model can make mistakes. An observed pass establishes a result in that environment and does not prove general safety. Treat memory as evidence and recheck current conditions. Project and child filters apply to memory tools. A process with shell access can still reach local files.

## Package boundaries

The extension entry point in [index.ts](index.ts) owns the chat switch and Pi lifecycle. The library is divided by responsibility.

| Component | Responsibility |
| --- | --- |
| [Domain](src/domain.ts) and [capture](src/capture.ts) | Document types, rendering and extraction from a new branch range |
| [Storage](src/storage/repository.ts) | Local SQLite, full-text search, evidence, visibility and revisions |
| [Dreaming](src/dreaming/coordinator.ts) | Claims, model calls, validation, publication rules and atomic completion |
| [Commands](src/commands.ts) and [administration](src/administration.ts) | Human controls, explicit edits and deletion |
| [Pi integration](src/pi/tools.ts) | Read-only lookup tools, the model adapter and the timer |
| [Optional Factory bridge](src/pi/factory.ts) | Verification events, and lookup tools plus primary text for a child's system prompt, matched to its assignment |

The package imports no Factory modules. Factory children get up to 192 estimated tokens, or the configured budget if lower. They see matching published project facts and document IDs selected from their objective and scope. Lookup tools are limited to those IDs and exclude personal memory and episodes. The underlying Factory loads and runs independently when the sibling package is absent.

Pi Memory stores `config.json` and `memory.sqlite` under `<agent-dir>/memory/`. The default agent directory is `~/.pi/agent`. Git worktrees share the canonical Git common directory as their project key. Other folders use their canonical path. The settings file accepts `dreamModel`, `intervalHours`, `primaryTokenBudget` and `scheduled`. Configuration through the command also manages the timer. To remove the local package from plain Pi, run `pi remove /absolute/path/to/pi-memory` after unscheduling.

In the pi-factory repository, run `./check.sh` from the root. The suite uses temporary directories and Pi's local faux provider. It checks both sides of a fresh-chat recall example with memory enabled and disabled. This demonstrates retrieval behavior. Measuring changes in real task success requires representative held-out tasks and a real provider.
