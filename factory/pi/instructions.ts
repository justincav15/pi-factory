// Operator preferences belong to the trusted Factory lead, independently of optional Pi Memory.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function personalInstructions(dir: string) {
	const path = join(dir, "factory-instructions.md");
	const text = existsSync(path) ? readFileSync(path, "utf8") : "";
	return { text, revision: createHash("sha256").update(text).digest("hex") };
}

export function saveInstructions(dir: string, revision: string, text: string) {
	if (text.length > 2400 || text.includes("\0")) throw new Error("Enter up to 2,400 characters of instructions.");
	const path = join(dir, "factory-instructions.md");
	const temp = `${path}.${randomUUID()}.tmp`;
	const lock = `${path}.lock`;
	writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
	try {
		if (personalInstructions(dir).revision !== revision)
			throw new Error("Instructions changed elsewhere. Reload and review before saving.");
		writeFileSync(temp, text.trim(), { flag: "wx", mode: 0o600 });
		renameSync(temp, path);
		return personalInstructions(dir);
	} finally {
		rmSync(temp, { force: true });
		rmSync(lock, { force: true });
	}
}
