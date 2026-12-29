// Route slash commands and the checkout CLI through the same permissions and operations.
import { edit } from "./administration.ts";
import { configuration, loadSettings, saveSettings } from "./config.ts";
import { PERSONAL, reference, target } from "./domain.ts";
import { runDream } from "./dreaming/coordinator.ts";
import type { Host } from "./host.ts";
import { primaryText, searchText } from "./recall.ts";
import { describe, renderDocument } from "./render.ts";

const help = `/memory status | core | list | search <query> | show <id> | history <id>
/memory remember <id> <fact> | correct <id> <replacement> | approve <id> | retire <id>
/memory share <id> | rollback <id> <revision> | forget <id> | episodes <query>
/memory configure <provider/model> [hours] [--manual] | dream | requeue | unschedule
/memory enable --project | disable --project
Prefix a user-entered preference with personal/ to share it across trusted projects.`;

export const cliHelp = `${help.replaceAll("/memory ", "pi-factory memory ")}
Use /memory on or /memory off inside a chat to change that chat only.`;
const chatHelp = `/memory on | off
${help}`;

/** Preserve whitespace in facts and code supplied by the operator. */
export function parseChatArgs(input: string) {
	const text = input.trim();
	const edit = /^(remember|correct)\s+(\S+)\s+([\s\S]+)$/.exec(text);
	if (edit) return edit.slice(1);
	return text ? text.split(/\s+/) : [];
}

export async function command(host: Host, args: string[]) {
	const { store, project, session, home } = host;
	const [action = "status", id = "", ...rest] = args;
	// Recovery controls must remain usable with chat or project memory off.
	switch (action) {
		case "help":
			return session ? chatHelp : cliHelp;
		case "status":
			return status(host);
		case "on":
		case "off":
			if (!session) throw new Error("Use /memory on or /memory off inside the chat.");
			store.setChat(project, session, action === "on");
			return store.enabled(project, session) ? "Memory on for this chat." : "Memory off. No recall or capture.";
		case "enable":
		case "disable":
			if (id !== "--project" || rest.length)
				throw new Error(`Use ${session ? "/memory" : "pi-factory memory"} ${action} --project.`);
			store.setProject(project, action === "enable");
			return `Project memory ${action}d.`;
		case "unschedule":
			saveSettings(home, { ...loadSettings(home), scheduled: false });
			host.timer(false);
			return "Scheduled memory refinement is off.";
	}

	if (!store.enabled(project, session)) throw new Error("Memory is off. Enable project and chat memory to continue.");
	switch (action) {
		case "configure":
			return configure(host, args.slice(1));
		case "dream":
			return runDream(store, project, {
				settings: loadSettings(home),
				complete: host.complete,
				allowed: host.allowed,
			});
		case "requeue": {
			const count = store.write(() => store.queue.requeue(project));
			return count ? `Requeued ${count} quarantined episodes.` : "No quarantined episodes.";
		}
		case "core":
			return primaryText(host, { project }) || "Primary memory is empty.";
		case "list":
			return (
				[...store.list(PERSONAL), ...store.list(project)]
					.map((doc) => `${describe(doc)} (${doc.status}, r${doc.revision})`)
					.join("\n") || "No documents."
			);
		case "search":
		case "episodes":
			return searchText(
				store,
				{ project },
				args.slice(1).join(" "),
				action === "episodes" ? "episodes" : "documents",
			);
		case "history":
		case "show":
			return inspect(host, id, action);
		case "remember":
		case "correct":
		case "approve":
		case "retire":
		case "share":
		case "rollback":
		case "forget":
			return edit(store, project, action, id, rest.join(" "));
		default:
			return session ? chatHelp : cliHelp;
	}
}

async function configure(host: Host, args: string[]) {
	const { home } = host;
	const next = configuration(args, loadSettings(home));
	const name = next.dreamModel;
	await host.validateModel(name);

	saveSettings(home, next);
	if (next.scheduled) {
		try {
			host.timer(true);
		} catch (error) {
			saveSettings(home, { ...next, scheduled: false });
			throw new Error(`Saved the model. Timer setup failed. Manual dreaming is available. ${error}`);
		}
	}
	return `Dream model ${name}. ${next.scheduled ? `Scheduled every ${next.intervalHours} hours.` : "Manual dreams only."}`;
}

// Only the operator can see old revisions, unpublished drafts or original session paths.
function inspect({ store, project }: Host, id: string, mode: "show" | "history") {
	if (id.startsWith("episode/")) {
		const episode = store.episode(project, id);
		if (!episode) throw new Error("Unknown episode.");
		return `${episode.file} · ${episode.first} through ${episode.last}\n${episode.text}\n${JSON.stringify(episode.checks)}\nUsed: ${episode.used.join(", ")}`;
	}
	const key = target(project, id);
	const history = store.history(key.scope, key.id);
	if (!history.length) throw new Error("Unknown document.");
	return (mode === "show" ? history.slice(0, 1) : history)
		.map(
			(doc) =>
				`${renderDocument(doc)}\nRevision ${doc.revision} · ${doc.status} · ${new Date(doc.updated).toISOString()}\nEvidence: ${doc.evidence.join(", ") || "user input"}`,
		)
		.join("\n\n");
}

function status({ store, project, home, session }: Host) {
	const enabled = store.enabled(project, session);
	const projectOn = store.enabled(project);
	if (!enabled) return `Memory off · project ${projectOn ? "on" : "off"}. No recall or capture.`;
	const settings = loadSettings(home);
	const { pending, quarantined, recent } = store.queue.status(project);
	const published = store.visible({ project }).length;
	const review = store
		.list(project)
		.filter((doc) => doc.status === "candidate" || doc.status === "review")
		.map(reference);
	return [
		`Memory on · project on · ${pending} pending episodes${quarantined ? ` · ${quarantined} quarantined after repeated invalid dreams` : ""}`,
		`${published} published · ${review.length} for review${review.length ? ` · ${review.slice(0, 12).join(", ")}` : ""}`,
		`Dream model ${settings.dreamModel ?? "not configured"} · ${settings.scheduled === false ? "manual" : `${settings.intervalHours} h`} · primary budget ${settings.primaryTokenBudget} tokens`,
		recent
			? `Last dream ${new Date(Number(recent.timestamp)).toISOString()} · ${recent.result} · $${Number(recent.cost).toFixed(4)}`
			: "No dreams yet.",
		session ? "Use /memory help for commands." : "Use pi-factory memory --help for commands.",
	].join("\n");
}
