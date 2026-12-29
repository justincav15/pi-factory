// Use the operator's GitHub session without exposing tokens, provider errors or PR bodies to the journal.
import { execFile } from "node:child_process";

export type GitHubRequest = (route: string, payload: object, method?: "POST" | "PUT") => Promise<unknown>;

export function githubAPI(signal?: AbortSignal): GitHubRequest {
	return async (route, payload, method = "POST") => {
		const body = JSON.stringify(payload);
		const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
		const failure = "GitHub request failed. Check access, branch protection and the current PR before retrying.";
		if (token) {
			const response = await fetch(`https://api.github.com/${route}`, {
				method,
				body,
				redirect: "error",
				signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					accept: "application/vnd.github+json",
					"user-agent": "pi-factory",
				},
			}).catch(() => undefined);
			if (!response?.ok) throw new Error(failure);
			return response.json().catch(() => {
				throw new Error("GitHub returned an unreadable response.");
			});
		}
		return new Promise((resolve, reject) => {
			const child = execFile(
				"gh",
				["api", "--hostname", "github.com", "--method", method, "--input", "-", route],
				{
					signal,
					timeout: 30_000,
					env: { ...process.env, GH_PROMPT_DISABLED: "1" },
				},
				(error, stdout) => {
					if (error)
						return reject(
							new Error(
								error.code === "ENOENT"
									? "Install gh and run gh auth login, or set GH_TOKEN for GitHub delivery."
									: failure,
							),
						);
					try {
						resolve(JSON.parse(stdout));
					} catch {
						reject(new Error("GitHub returned an unreadable response."));
					}
				},
			);
			child.stdin?.on("error", () => {});
			child.stdin?.end(body);
		});
	};
}
