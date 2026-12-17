// Effects supplied by a Pi chat or the checkout CLI. Core logic never needs the Pi SDK at runtime.
import type { Episode } from "./domain.ts";
import type { Repository } from "./storage/repository.ts";

export interface Completion {
	text: string;
	tokens: number;
	cost: number;
}

export type DreamModel = (model: string, prompt: string, input: unknown) => Promise<Completion>;

export interface Host {
	home: string;
	project: string;
	store: Repository;
	session?: string;
	complete: DreamModel;
	validateModel: (name: string) => Promise<void>;
	timer: (enabled: boolean) => void;
	allowed: (episode: Episode) => boolean;
}
