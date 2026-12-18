// Shared best-effort filtering for captured text, user edits and proposed memory fields.
// Every pattern starts at a literal or a bounded run so long unbroken input stays linear.
export function redact(text: string): string {
	return (
		text
			.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted]")
			.replace(
				/\b(?:sk-|[rs]k_(?:live|test)_|gh[opsur]_|github_pat_|xox[abeprs]-|glpat-|AKIA|ASIA)[\w-]{12,}|\bAIza[\w-]{35}|\bnpm_[A-Za-z0-9]{36}/g,
				"[redacted]",
			)
			.replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[redacted]")
			// A credential contains a digit. "Basic auth" and "Bearer tokens" are prose.
			.replace(/\b(Bearer|Basic)\s+(?=[\w.~+/=-]*\d)[\w.~+/=-]{16,}/gi, "$1 [redacted]")
			.replace(/\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/:@]+:[^\s@]+@/gi, "$1[redacted]@")
			.replace(
				/((?:password|passwd|api[_-]?key|token|secret|authorization|cookie)(?:[_-][A-Za-z0-9]+){0,4}["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
				"$1[redacted]",
			)
			.replace(/(--(?:password|passwd|token|secret|api-key)[= ])\S+/gi, "$1[redacted]")
			.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
	);
}
