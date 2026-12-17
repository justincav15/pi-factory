// Shared best-effort filtering for captured text, user edits and proposed memory fields.
export function redact(text: string): string {
	return text
		.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted]")
		.replace(/\b(?:sk-|ghp_|github_pat_|xox[baprs]-|AKIA)[\w-]{12,}/gi, "[redacted]")
		.replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 [redacted]")
		.replace(/(https?:\/\/)[^\s/:]+:[^\s@]+@/gi, "$1[redacted]@")
		.replace(
			/(\b[\w-]*(?:password|passwd|api[_-]?key|token|secret|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
			"$1[redacted]",
		)
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}
