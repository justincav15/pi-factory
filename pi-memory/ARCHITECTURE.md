# Maintaining Pi Memory

Start in [index.ts](index.ts). It registers the chat controls, listens for Pi events and holds one active turn at a time. The extension works without Factory. [README.md](README.md) covers installation, commands and privacy.

## Source retrieval

The [source reader](src/pi/sources.ts) resolves an episode using its recorded session, canonical working directory and exact parent chain from the last entry to the first. It accepts an episode ID. The stored file path stays on the server. Only visible user and successful assistant text is returned after redaction. Verification episodes expose only their check. Missing or unverifiable ranges are unavailable.

Schema version 2 adds a contentless FTS5 index with stable keys referencing captured episodes. The original bounded evidence remains unchanged. New turns contribute search postings at capture. The first source search indexes eligible historical ranges grouped by session file. Deleting an episode cascades to its search postings. The [operator bridge](src/pi/strata.ts) and lead tools share this reader. Child tools have no source access.

## Follow one fact

Suppose a user explains in an enabled chat that staging uses the west cluster, and the agent deploys there successfully.

1. **Capture each turn.** At `before_agent_start`, record the branch's last entry ID. At `agent_settled`, [capture.ts](src/capture.ts) reads only newer entries. It extracts bounded user and assistant text and pairs recognized shell commands with their results. The original Pi session stays on disk.
2. **Claim the evidence.** A manual or scheduled [dream](src/dreaming/coordinator.ts) claims one project through [queue.ts](src/storage/queue.ts) and drains its pending episodes in batches of 12. A different chat can keep capturing while the model runs.
3. **Propose a topic.** The first [model pass](src/dreaming/passes.ts) separates user text, assistant text and recorded checks. It asks for durable observations, context, contrary evidence and alternatives worth testing. Job decisions stay local. It can propose a topic such as `staging-region` with the fact and the supporting episode IDs. [validation.ts](src/dreaming/validation.ts) checks the operation, fields and redaction. It checks `user` quotes against complete statements in cited user excerpts and `check` facts against literal passing commands. Other topics default to `observation` and skills to `approach`. The model can also return no changes.
4. **Publish.** [publication.ts](src/dreaming/publication.ts) publishes each valid proposal immediately. It never overrides a manual decision. An inference cannot overwrite a quoted user fact. An unresolved check failure suspends the corresponding automatic pass fact or playbook (`review`). A failure followed by a pass later in the same batch suspends nothing.
5. **Curate.** The second pass sees each automatic document with its age, recent reads and whether it is essential. It selects up to 16 topics. Only user quotes and verified check facts can join manually approved essentials. It can retire up to eight wrong, obsolete, duplicated or unused documents. Knowledge learned in the same batch cannot be retired yet. The coordinator commits revisions, retirements, search entries, primary references, queue acknowledgements and the dream record together.
6. **Recall in a new chat.** [recall.ts](src/recall.ts) resolves the current published revisions. [render.ts](src/render.ts) fits complete essential facts and a retrieval hint into the budget. [index.ts](index.ts) contributes a request-only section through `context_with_system`. The agent reads a full document through the lookup tools in [pi/tools.ts](src/pi/tools.ts). Pi saves explicit lookups as ordinary tool results and retains them in context until compaction.

A correction such as `/memory correct staging-region Staging uses the east cluster.` creates a user-approved revision immediately. It changes the project version, refreshes the next turn's primary text and invalidates any older dream in progress.

## Where to make a change

| Concern | Owner |
| --- | --- |
| Chat opt-out, session switches, turn lifetime, duplicate registration | [index.ts](index.ts) |
| Slash command and launcher CLI behavior | [commands.ts](src/commands.ts) routes both. [cli.ts](cli.ts) provides the terminal entry point. |
| Manual edits, personal copies, approvals, retirement and deletion | [administration.ts](src/administration.ts) |
| IDs, topic and skill fields, reader scope | [domain.ts](src/domain.ts) |
| Excerpts, recognized checks and credential filtering | [capture.ts](src/capture.ts) and [redaction.ts](src/redaction.ts) |
| Project identity, settings and argument validation | [config.ts](src/config.ts) |
| Search, direct reads, context budget and projection cache | [recall.ts](src/recall.ts) and [render.ts](src/render.ts) |
| Lookup tools and what each turn may read | [pi/tools.ts](src/pi/tools.ts) |
| Optional child access and verification events | [pi/factory.ts](src/pi/factory.ts) |
| Pi registry, trust and worker lifetime | [host.ts](src/host.ts) defines the dependencies. [pi/runtime.ts](src/pi/runtime.ts) supplies them. [pi/model.ts](src/pi/model.ts) resolves the exact provider and model. |
| Prompts and per-pass inputs | [prompts/consolidate.md](prompts/consolidate.md), [prompts/curation.md](prompts/curation.md) and [dreaming/passes.ts](src/dreaming/passes.ts) |
| Model output and publication rules | [dreaming/validation.ts](src/dreaming/validation.ts) checks structure. [dreaming/publication.ts](src/dreaming/publication.ts) decides what a dream may change. |
| Lease, retries, scheduling and atomic publication | [dreaming/coordinator.ts](src/dreaming/coordinator.ts) and [storage/queue.ts](src/storage/queue.ts) |
| SQLite schema, transactions, visibility, search and revision history | [storage/database.ts](src/storage/database.ts) and [storage/repository.ts](src/storage/repository.ts) |

## The three tiers and their lifetimes

| Tier | Stored in `memory.sqlite` | What reaches a normal turn |
| --- | --- | --- |
| Primary | `projects.essentials` holds IDs. The repository cache keys include scope, child allowlist and budget. The project and personal version counters invalidate cached text across connections. | Approved facts, eligible quotes and checks plus a retrieval hint. The default is 512 estimated tokens. |
| Topics and skills | `revisions` stores versions. The `current` view selects the latest one. `search` indexes published documents and separately addressable episodes. | Only published items appear. The agent can read a full document by ID. |
| Episodes | `episodes` stores a session reference, entry range, bounded excerpt, checks, recalled revision IDs and a pending flag. Pi owns the original sessions. | The lead must request an episode explicitly. Children cannot retrieve episodes. |

A trusted saved chat starts enabled. Temporary and untrusted chats do not open the chat store. The `paused` table follows the session ID. Turning off removes that chat's pending and quarantined excerpts and search entries. Project disablement preserves the queue. A personal copy is a separate document in the `@personal` scope and requires an explicit command.

A trusted Factory child can receive matching project documents through `factory:child`. The bridge reserves space for objective and path terms in the 12-term search. It supplies tools restricted to matching project IDs and a request-time projection capped at 192 estimated tokens. Foreground recall expires with the turn. A live child retains its restricted reader across lead turns while its chat is enabled. Turning memory off, switching chats or changing branches revokes that reader, even after a later opt-in.

The bridge records the enabled chat identity when a live `factory:operation` is queued. A matching `factory:verification` creates a check-only episode keyed to the job's verification entry. It contains no user statement or unrelated lead response. A changed chat identity, disabled memory or unsafe command drops that observation. Foreground checks still join the active turn. The extensions exchange no database handles, transcripts or child execution privileges.

## Publication and recovery

- **Published** items are searchable. Automatic observations, approaches, hypotheses and legacy documents without a basis stay out of primary facts. The renderer enforces this even if an old selection contains their IDs. A passing command supports the literal observation that it passed.
- **Review** hides a suspended item, such as a playbook whose command still fails at turn end or a document the evidence contradicts. New evidence can relearn it. `/memory approve` publishes it as your own decision.
- **Retired** hides a document while retaining its history. `/memory rollback` restores one. **Forget** removes indexed revisions and supporting excerpts, records suppressed IDs in `forgotten` and places dependent documents under review. Original Pi session files remain intact.

User-approved decisions (`remember`, `correct`, `approve`, `rollback`) take precedence. A dream never changes them, and a model cannot grant itself approval, change scope or restore a quarantined revision. Knowledge and retrieved excerpts remain fallible. Credential filtering is best effort.

Each run drains every eligible pending episode of a project in batches of 12. Episodes that arrive during a run wait for the next one. Inaccessible worktrees stay queued without blocking other eligible episodes. Each batch holds a ten-minute lease. The coordinator rechecks the lease, project version and access before model requests and publication. A provider error, expired lease or intervening correction discards the batch's output and stops the run. A failure entry in `dreams` starts a new scheduling interval. Validation drops an invalid change (bad fields, forged attribution) or curation entry on its own, publishes the rest and records what it ignored in the dream result. Unusable curation keeps the current essentials and retires nothing. Output with nothing usable (no JSON, only invalid changes or a truncated response) counts against each episode in the batch. After three such failures the batch is quarantined (`pending=2`), so later evidence is no longer blocked. Outages and stale leases never count. A scheduled run that finds only inaccessible evidence still starts a new interval, so the timer does not launch Pi every 15 minutes. An explicit chat opt-out or deletion still removes its pending evidence.

[pi/scheduler.ts](src/pi/scheduler.ts) creates the optional systemd user units. [pi/due.mjs](src/pi/due.mjs) and [storage/due.mjs](src/storage/due.mjs) run under plain Node before Pi loads. They skip Pi startup when no scheduled project is due. The worker and `/memory dream` share the same publication path.

## How to verify changes

Run `./check.sh` from the repository root. It runs formatting, type checks and both offline suites in an isolated home. Pass test files to run only those, for example `./check.sh pi-memory/test/dreaming.test.ts`.

| Test file in `pi-memory/test/` | Covers |
| --- | --- |
| `boundaries.test.ts` | Capture, redaction, context size, child restrictions, Git project identity and unit syntax |
| `commands.test.ts` | Manual configuration, invalid arguments, project pause, corrections and timer failure |
| `dreaming.test.ts` | Publication, failed checks, curation, queue draining, model output, concurrent workers, invalidation and recovery |
| `extension.test.ts` | Actual Pi loading, installation, opt-out on resume, provider requests, child scope, CLI and worker |

The suites use temporary directories and a scripted provider. They establish the behavior of the harness under controlled responses. Assess real learning quality separately with representative held-out tasks, a fixed model, the same initial state and matched runs with memory on and off.
