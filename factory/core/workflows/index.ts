// The ready-made workflows a lead can start. Each needs its own situation. Remove one that nobody uses.
import type { Workflow, WorkflowName } from "./define.ts";
import { diagnose } from "./diagnose.ts";
import { fan_out } from "./fan_out.ts";
import { migrate } from "./migrate.ts";
import { race } from "./race.ts";
import { repair } from "./repair.ts";
import { review } from "./review.ts";
import { sweep } from "./sweep.ts";
import { write_tests } from "./write_tests.ts";

export const workflows: Record<WorkflowName, Workflow<any>> = {
	fan_out,
	migrate,
	race,
	repair,
	write_tests,
	review,
	sweep,
	diagnose,
};
