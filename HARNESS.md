# How the harness fits together

Start with [bin/pi-factory](bin/pi-factory). It resolves the repository path and runs [factory/launch.mjs](factory/launch.mjs). The launcher chooses the lead profile and loads two independent Pi extensions into the pinned npm Pi. The [Factory guide](factory/README.md) covers running jobs. The [memory guide](pi-memory/README.md) covers per-chat controls and dreaming.

```text
bin/pi-factory
  └─ factory/launch.mjs
       ├─ memory <command>  → pi-memory/cli.ts → memory commands, no chat
       ├─ ui                → factory/ui/server.ts → factory/ui/workspace.ts → Pi SDK
       └─ terminal          → pinned Pi CLI

Pi SDK and CLI
  ├─ factory/index.ts      → one Factory per Pi branch
  └─ pi-memory/index.ts    → one memory switch per saved chat
```

The [Factory operating policy](factory/OPERATING-POLICY.md) governs live work. The [browser workspace](factory/README.md#browser-workspace) opens one live Pi session on loopback. The browser presents the same saved work, decisions and evidence as the terminal. The lead owns the queue in both interfaces.

## Where to make a change

| Change | Read first | Check |
| --- | --- | --- |
| Profiles, model defaults, shared paths and required checks | [Roles](factory/roles/), [Factory config](factory/core/config.ts) and [example](factory/factory.example.json) | [Permissions](factory/test/permissions.test.ts) |
| Live work and user decisions | [Work and decisions](factory/core/work.ts), [per-job operations](factory/core/operations.ts) and [lead notifications](factory/pi/notifications.ts) | [Work](factory/test/work.test.ts) and [coordination](factory/test/coordination.test.ts) |
| Browser workspace, workstreams and role editor | [Server](factory/ui/server.ts), [session adapter](factory/ui/workspace.ts), [board index](factory/ui/client/workstreams.ts) and [settings](factory/ui/settings.ts) | [UI](factory/test/ui.test.ts), [board](factory/test/board.test.ts) and [screens](factory/test/screens.test.ts) |
| Prompts, tool text and assignments | [Roles](factory/roles/), [shared sections](factory/prompts/), [prompt builder](factory/pi/context.ts), [assignment brief](factory/pi/brief.ts) and [tools](factory/pi/tools.ts) | [Prompts](factory/test/prompts.test.ts) and [brief](factory/test/brief.test.ts) |
| Strata, context and source citations | [Context](factory/ui/context.ts), [viewer](factory/ui/client/strata.ts), [memory handler](pi-memory/src/pi/strata.ts) and [source reader](pi-memory/src/pi/sources.ts) | [Strata](pi-memory/test/strata.test.ts) and [UI](factory/test/ui.test.ts) |
| Role boundaries, dispatch, questions and cancellation | [Assignment preparation](factory/core/assignments.ts), [execution slots](factory/core/scheduling.ts) and [live tasks](factory/core/factory.ts) | [Delegation](factory/test/delegation.test.ts) and [orchestration](factory/test/orchestration.test.ts) |
| Ready-made workflows and their limits | [Engine](factory/core/workflow.ts), [one file per workflow](factory/core/workflows/) and [how they run](factory/ARCHITECTURE.md#ready-made-workflows) | [Workflows](factory/test/workflow.test.ts) |
| Patch acceptance, verification, commits | [Jobs](factory/core/jobs.ts) and [Git operations](factory/workspace/git.ts) | [Jobs](factory/test/jobs.test.ts) |
| [GitHub delivery](factory/README.md#github-delivery) | [Delivery](factory/core/delivery.ts), [combined checks](factory/core/integration.ts), [Git refs](factory/workspace/remote.ts) and [GitHub adapter](factory/workspace/github.ts) | [Delivery](factory/test/delivery.test.ts) and [GitHub](factory/test/github.test.ts) |
| Pi tools, session restore, model context, usage | [Factory lifecycle](factory/index.ts), [session wiring](factory/pi/session.ts) and [journal](factory/pi/journal.ts) | [SDK](factory/test/pi.test.ts), [reports](factory/test/report.test.ts) and [CLI](factory/test/cli.test.ts) |
| What gets remembered or recalled | [Memory lifecycle](pi-memory/index.ts), [capture](pi-memory/src/capture.ts) and [recall](pi-memory/src/recall.ts) | [Boundaries](pi-memory/test/boundaries.test.ts) and [extension](pi-memory/test/extension.test.ts) |
| Dream input, publication, curation and corrections | [Dream passes](pi-memory/src/dreaming/passes.ts), [publication rules](pi-memory/src/dreaming/publication.ts) and [manual edits](pi-memory/src/administration.ts) | [Dreaming](pi-memory/test/dreaming.test.ts) and [commands](pi-memory/test/commands.test.ts) |

For longer traces, follow [one patch from assignment to commit](factory/ARCHITECTURE.md#follow-one-patch) or [one fact from a turn to a future chat](pi-memory/ARCHITECTURE.md#follow-one-fact).

## What enters a request

The root uses Pi’s project context and a Factory section with its own identity. [Role files](factory/roles/) define each role. The [prompt builder](factory/pi/context.ts) adds the [shared sections](factory/prompts/) that apply. The [assignment brief](factory/pi/brief.ts) adds bounded previews of pinned evidence and keeps binding inputs apart from information. Each child starts fresh with its role, assignment and trusted workspace-root `AGENTS.md`. Parent history, `APPEND_SYSTEM.md` and skills stay with the root. [Memory](pi-memory/src/render.ts) contributes a small request-only projection. Explicit reads become ordinary saved tool results.

## What crosses between extensions

Factory runs on its own. Pi Memory can also run in plain Pi. The two extensions exchange events on Pi's local bus. Neither imports the other's implementation.

| Event | Sender | Receiver and effect |
| --- | --- | --- |
| `pi-memory:strata` | The authenticated local workspace requests a projection, a document, an evidence range or a revision-checked change. | [Strata](pi-memory/src/pi/strata.ts) checks the active chat and responds locally. The extension supplies no mutation tool to agents. |
| `factory:child` | [Child session](factory/pi/child-session.ts) supplies the objective, scope and an `add(tools, context)` callback for a trusted project. | [Memory bridge](pi-memory/src/pi/factory.ts) matches published project documents. If it finds any, it adds read-only lookup tools restricted to them and a function that resolves memory for each outgoing request while the corresponding turn or live chat remains enabled. |
| `factory:operation` | The live session sends queued and terminal operation IDs and job IDs. | Memory binds a queued operation to the enabled chat and discards that association at completion. |
| `factory:verification` | [Session adapter](factory/pi/session.ts) sends the job ID, command and pass flag once after a new lead check is recorded. | Foreground checks belong to the active turn. A live check carries its operation and journal entry IDs and gets a separate, job-scoped evidence record. Child checks, job commits and history replay do not produce this event. |

The two lifetimes matter. Switching the selected Pi branch reconstructs Factory state. Memory follows the chat's session ID across that switch. Turning memory off stops recall and capture for that chat. Factory still records the job and its verification evidence.

## Where data lives

Pi selects the agent directory from `--agent-dir`, `PI_CODING_AGENT_DIR` or the default `~/.pi/agent`. Use a separate agent directory for experiments.

- `factory-instructions.md` holds private preferences loaded only for trusted main leads, independently of the memory switch.
- `factory.json` holds Factory profiles, shared paths, optional child concurrency, workflow limits, approved research endpoints, the verification timeout and required checks by original checkout root. The selected Pi transcript contains job history. `factory/<session-id>/` holds artifacts, child traces and worktrees.
- `memory/config.json` holds the dream model, schedule and context budget. `memory/memory.sqlite` stores the queue, document revisions, search index, chat opt-outs and dream history. Pi's session files remain the raw record.
- Both extensions use only Pi's public npm exports (`@earendil-works/pi-coding-agent`, `pi-agent-core`, `pi-ai`). Bump the pinned versions in [package.json](package.json), then run the checks.

## Verify a change

Run `./check.sh` at the repository root. It runs formatting, TypeScript and both offline suites in an isolated home. Pass test files to run only those.
