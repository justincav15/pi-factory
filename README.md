<p align="center">
  <img src="docs/design/agents.svg" width="196" alt="A lead coordinating five agent roles">
</p>
<h1 align="center">Pi Factory</h1>
<p align="center">
  One lead coordinates your coding agents and brings the product decisions to you.
</p>
<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#your-first-task">First task</a> ·
  <a href="#decision-inbox">Inbox</a> ·
  <a href="#roles-and-memory">Roles &amp; memory</a> ·
  <a href="factory/README.md">User guide</a>
</p>

[![Pi Factory work board with three workstreams, a domain lead and two tasks awaiting decisions](docs/design/factory-board.png)](docs/design/factory-board.png)

Pi Factory is a local workspace for coding agents built on [Pi](https://github.com/earendil-works/pi). Keep adding requests to the same conversation. The lead decides what can run together, what needs to wait and which role should handle each task. Workers edit in separate Git worktrees. The lead checks the combined change and commits it to a **local task branch**. By default the commit stays local. You can also [let the lead open pull requests and merge when ready](factory/README.md#github-delivery) for a specific project.

[See the board with 50 workstreams](docs/design/factory-overview.png) · [Read the operating policy](factory/OPERATING-POLICY.md)

## Quick start

You need Linux or macOS, Bash, Node.js 26+ with npm, Git, `realpath`, `fd` and `rg`. The [default roles](factory/factory.example.json) use OpenAI. For code changes, use a trusted Git repository with an initial commit and a configured author.

> [!NOTE]
> Trusted, saved chats use [memory](pi-memory/README.md) by default. With a systemd user session, first setup schedules the scout model to refine memory every six hours. This can send chat excerpts to its provider and incur charges. Other installs use manual refinement.
>
> Start with `pi-factory ui --no-memory` to opt out for this chat. Pi still saves transcripts. To stop scheduled refinement for all projects in this Pi directory, run `pi-factory memory unschedule`.

**1. Install once.** Keep the checkout in place. Setup links `~/.local/bin/pi-factory` to it and creates `~/.pi/agent/factory.json` if missing.

```sh
git clone https://github.com/justincav15/pi-factory.git
cd pi-factory
./setup.sh
export PATH="$HOME/.local/bin:$PATH"
```

If setup flags your `PATH`, add the `export` line to your shell profile too. Setup keeps existing configuration and launchers. If another checkout owns the launcher, use the absolute path setup prints.

**2. Connect a provider.** Enter the key at the prompt, or skip the login command if `OPENAI_API_KEY` is already set. Look for `ready`. Your account also needs access to the selected models.

```sh
pi-factory auth login openai --api-key
pi-factory auth check --provider openai --no-refresh
```

**3. Launch from your project.** Replace the path with your project directory.

```sh
cd /path/to/your/project
pi-factory ui
```

Open the full private `127.0.0.1` URL printed in the terminal. Keep that process running. Anyone with local access and the URL can direct agents with your permissions. Use `pi-factory` for the terminal interface or to handle a project trust prompt. Close that session before opening the same chat in the browser.

[Troubleshoot startup](factory/README.md#troubleshoot-startup) · [Browser options](factory/README.md#start-here)

## Your first task

At **What should we build?**, try a read-only request that works in any repository.

> Find the main entry point and the fastest way to test a small change. Cite the files that support your answer. Don’t edit anything.

For an implementation, describe the outcome and the check you care about. Here’s the example behind the screenshots.

> Add CSV contact imports, show upload progress and update the migration guide. Retrying the same file must never duplicate a contact. Test that case and report the branch, commit and results.

| While work runs | What to do |
| --- | --- |
| Add a request or change priority | Message the lead. **Steer now** reaches the next turn boundary. **Follow up** waits for the current lead run to finish. |
| Find an assignment | Press `/` to filter workstreams or `Ctrl+K` / `⌘K` to search the session. Open a task for its owners, checks and evidence. |
| Review the result | Select a branch for its worktree and cleanup status. Run `git show <commit>` in your project to inspect the reported commit. |
| Return later | Closing the tab leaves work running. `Ctrl+C` stops the server and its agents. `pi-factory ui --continue` reopens the latest chat here. Reassign interrupted work explicitly. |

New independent jobs start at `HEAD`. Commit changes the agents need before starting a job. Worktrees separate edits, but shell commands run with your permissions. See [workspaces and recovery](factory/README.md#workspaces-and-recovery).

## Decision inbox

One row in a 1,000-contact file has a bad address. Should the other 999 go through? The lead brings you the tradeoff, a recommendation and the tasks waiting on your answer. Select an option, add a note or write your own answer, then choose **Send decision**. The answer becomes evidence for the linked work.

[![Decision inbox comparing partial imports with requiring a clean file, with the lead’s rationale and a linked task](docs/design/decision-inbox.png)](docs/design/decision-inbox.png)

## Roles and memory

<table>
  <tr>
    <th width="50%"><a href="factory/README.md#configure-roles">Configure roles</a></th>
    <th width="50%"><a href="pi-memory/README.md#explore-strata">Explore Strata</a></th>
  </tr>
  <tr>
    <td><a href="docs/design/factory-roles.png"><img src="docs/design/factory-roles.png" alt="Worker model, instructions and permissions in the roles editor, with team settings above the roles"></a></td>
    <td><a href="docs/design/factory-strata.png"><img src="docs/design/factory-strata.png" alt="A Strata topic about import retries with two source chats"></a></td>
  </tr>
  <tr>
    <td>Choose each role’s model and permissions. Set a concurrency limit and project delivery for the whole team.</td>
    <td>Inspect prompts and core memory. Trace a topic or skill to its source chat and correct a revision.</td>
  </tr>
</table>

**Choose a worker model.** In **Roles → Worker**, change the model and save. Reopen the session. Leads delegate by role and purpose, so changing providers takes no prompt edits.

**Optional DeepSeek preset.** Run `pi-factory auth login deepseek --api-key` before launching the UI. Open **Roles → Hybrid preset**, preview the draft and **Save changes**. Start or reopen a session to apply it. Scouts, workers, researchers and writers use DeepSeek Flash. The lead, domain lead and escalation reviewer keep their models. Check **Activity** for concurrency, tokens and reported cost.

**Let the lead ship.** In a trusted GitHub checkout, configure Git push access and sign in with `gh auth login` or provide `GH_TOKEN`. Open **Roles → Team settings → Project delivery** and select **Open a pull request and merge when ready**. Save and reopen the session. [See the checks and recovery steps](factory/README.md#github-delivery).

**Several workers on one problem.** The lead can start a [ready-made workflow](factory/README.md#ready-made-workflows). One gives a hard fix to several workers and keeps the first patch that passes a check. Another repeats a change across many files once the lead approves an example. By default each workflow stops starting workers at $5, and all of them at $20 per session.

*Screenshots show the running UI with offline example data. Tasks, timings and costs are illustrative.*

## Develop

From the Pi Factory checkout, run `./check.sh` to format, lint, type check and run both offline suites. Pass a test file to focus the run, for example `./check.sh factory/test/board.test.ts`. Tests use temporary projects and Pi’s faux provider. The [harness map](HARNESS.md) connects the launcher, both extensions, storage and tests.

[Factory internals](factory/ARCHITECTURE.md) · [Memory internals](pi-memory/ARCHITECTURE.md) · [Screenshots and design notes](docs/README.md)
