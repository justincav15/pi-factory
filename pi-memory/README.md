# Pi Memory

Pi Memory is a standalone Pi extension. It gives a chat a small set of current facts, a directory of topics and procedures, and a way to look up supporting evidence. It learns from your chats and curates itself: no approvals and no "remember this" needed. It works in plain Pi and in Pi Factory. Use Node 24 with SQLite FTS5 and Pi 1.10.0 or a compatible version.

The [maintainer guide](ARCHITECTURE.md) follows one fact through capture, both dream passes and recall. It maps the source files to storage, policy and tests.

## Start with one chat

Pi Factory loads the sibling `pi-memory` package automatically when it is present. For plain Pi, point Pi at this directory. A local install keeps a reference to the directory, so keep the files in place.

```sh
pi -e /absolute/path/to/pi-memory
pi install /absolute/path/to/pi-memory
```

The first command tries the package once. The second installs it for future Pi sessions. If using an archive, extract it and point Pi at the directory containing `package.json`.

**New trusted, saved chats start with memory on.** Run `/memory off` to stop recall and capture for this chat. Use `/memory on` to start again. The switch follows the session ID across restarts and tree navigation. The terminal displays `memory off` while inactive. To start with memory off, use `pi --no-memory` after installation or `pi-factory --no-memory`.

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

## Choose a dream model

Local capture, recall and explicit edits work before you configure a provider. **No scheduled or manual model calls occur until you select a dream model.** The pi-factory `setup.sh` selects the Factory scout model with a six-hour timer on first install. A configured dream sends bounded excerpts and related documents to that provider. It can incur charges for any trusted project using this Pi agent directory, including pending work captured before configuration. Pi can classify directories with no project resources as trusted without asking.

```text
/memory configure provider/model 6
/memory status
/memory dream
```

Replace `provider/model` with the exact Pi model ID. The default interval is six hours. The configuration command validates the model and installs one Linux systemd user timer per agent directory. The timer checks every 15 minutes. The check exits before launching Pi when no project has due work. Normal chat runs never wait for the timer. Each run drains every eligible pending episode of a project in groups of 12, so the backlog never grows across runs. Episodes that arrive during a run wait for the next one. A failed batch stops the run, keeps its evidence and the previous published version.

Use `/memory configure provider/model 6 --manual` for manual dreams only, including on systems without systemd. Use `/memory unschedule` to remove an installed timer before moving or removing the package. A scheduled run needs Pi credentials available to the user service and a provider available to headless Pi without auxiliary extensions. The model adapter never silently substitutes the chat model. A manual dream bypasses the clock and still requires eligible evidence.

## Read and manage memory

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
| `/memory forget <id>` | Delete indexed revisions and their source excerpts, suppress the IDs and quarantine dependent documents |

A shared copy is independent. To forget it, address `personal/<id>` explicitly. Deletion does not erase the original Pi sessions (including lookup results saved in them), external backups, assistant quotes or previously transmitted data. Use lowercase IDs with digits and hyphens. The checkout launcher accepts the same administrative operations, for example `pi-factory memory status` and `pi-factory memory configure --model provider/model --interval-hours 6`. Chat switches belong inside the chat.

## How the three tiers work

1. **Primary memory** is appended to the system prompt of every turn. A small set of topic references determines essential facts. The remaining lines describe available topics and skills. The default limit is 1,500 estimated tokens using Pi's four-character heuristic. Overflow stays searchable. A correction or retirement changes the next projection.
2. **Refined memory** contains factual bullets and conditional playbooks with steps, checks and exceptions. The agent can request a document through `memory_search` and `memory_read`. The result is ordinary tool output: it stays in context until compaction and is saved in the Pi session file like any other tool result. Playbooks grant no permissions.
3. **Episodic memory** uses Pi's existing sessions as original evidence. The local index holds references, short user and assistant excerpts, matching checks and IDs of recalled revisions. It excludes hidden reasoning, raw tool output and the injected directory. Common credentials are redacted on a best-effort basis. Switch off before sensitive work.

A dream first proposes changes against current documents. It is told to keep only durable, high-value knowledge: conventions, architecture facts, non-obvious pitfalls, stated decisions and procedures that worked. Code validates the operation, fields, redaction and that evidence comes from the batch. Valid proposals publish immediately. A playbook whose own command still fails at the end of a turn is suspended (`review`) and hidden until new evidence relearns it. A failure followed by a pass in the same turn is ordinary development and suspends nothing. Manual decisions (`remember`, `correct`, `approve`, `rollback`) are never changed by a dream.

The second pass curates. It sees each automatic document with its age, how often agents read it recently and whether it is already essential. It chooses which topics deserve primary space and retires up to eight documents that are wrong, obsolete, duplicated or unused. Knowledge learned in the same batch cannot be retired yet. Retired documents keep their history, so `/memory rollback` restores one. It cannot invent free-form facts. Code builds the directory. A transaction commits revisions, the primary selection and queue acknowledgements together. A recoverable lease prevents concurrent dreams from publishing the same work.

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

The package imports no Factory modules. Factory children see only matching published project documents. They cannot query personal memory or episodes through these tools. The underlying Factory loads and runs independently when the sibling package is absent.

Pi Memory stores `config.json` and `memory.sqlite` under `<agent-dir>/memory/`. The default agent directory is `~/.pi/agent`. Git worktrees share the canonical Git common directory as their project key. Other folders use their canonical path. The settings file accepts `dreamModel`, `intervalHours`, `primaryTokenBudget` and `scheduled`. Configuration through the command also manages the timer. To remove the local package from plain Pi, run `pi remove /absolute/path/to/pi-memory` after unscheduling.

In the pi-factory repository, run `./check.sh` from the root. The suite uses temporary directories and Pi's local faux provider. It checks both sides of a fresh-chat recall example with memory enabled and disabled. This demonstrates retrieval behavior. Measuring changes in real task success requires representative held-out tasks and a real provider.
