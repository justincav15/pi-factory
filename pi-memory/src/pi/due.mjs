// systemd calls this file directly with Node, before Pi or its TypeScript loader has started.
import { hasDueWork } from "../storage/due.mjs";

process.exitCode = hasDueWork(process.argv[2]) ? 0 : 1;
