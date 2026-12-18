// systemd calls this file directly with Node, before Pi or its TypeScript loader has started.
import { hasDueWork } from "../storage/due.mjs";

// ExecCondition skips quietly on 1-254. An unreadable config or database must fail visibly instead.
try {
	process.exitCode = hasDueWork(process.argv[2]) ? 0 : 1;
} catch (error) {
	console.error(error);
	process.exitCode = 255;
}
