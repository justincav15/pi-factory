// Wording and small helpers that several workflows share.
import { Type } from "typebox";

/** The end of a long output, where test runners put their failures. */
export function tail(text: string, limit = 1500) {
	const trimmed = text.trim();
	return trimmed.length > limit ? `…${trimmed.slice(-limit)}` : trimmed;
}

export function count(number: number, noun: string) {
	return `${number} ${noun}${number === 1 ? "" : "s"}`;
}

/** What a worker needs to know when a command will judge its work. */
export function judged(check: string) {
	return [
		`The harness will run this on your result: ${check}`,
		"Fix the cause. Leave tests, test settings and that command unchanged, and describe any test you would add.",
	];
}

/** A second worker's view of a claim. Finding a reason to drop it is as useful as confirming it. */
export const verdict = Type.Object({
	real: Type.Boolean({ description: "False if you found a reason to drop it." }),
	reason: Type.String({ description: "The evidence that decided it." }),
});

/** The shell could not run the command at all, which says nothing about the work. */
export function unrunnable(exitCode: number) {
	return exitCode === 126 || exitCode === 127;
}
