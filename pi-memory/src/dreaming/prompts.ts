// Two decisions per batch, what is worth learning and what deserves recurring attention. The text lives in prompts/.
import { readFileSync } from "node:fs";

function read(name: string) {
	return readFileSync(new URL(`../../prompts/${name}.md`, import.meta.url), "utf8").trimEnd();
}

export const consolidate = read("consolidate");
export const curation = read("curation");
