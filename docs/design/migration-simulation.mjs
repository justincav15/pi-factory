// A scripted role walkthrough with real, in-memory compatibility checks.
// Run with Node.js. No network, repository changes, packages, or model calls.
// The replay uses the same draft to isolate the effect of keeping a regression test.
const services = Array.from({length: 48}, (_, i) => ({
  name: i === 0 ? "catalog" : "service-" + (i + 1),
  cursor: i < 45 ? "body" : "header"
}));

// Expected results are specified independently of the candidate pagination loop.
const ordinary = {name:"ordinary", pages:[["A"], ["B"]], expected:["A","B"]};
const terminal = {name:"empty result", pages:[[]], expected:[]};
const gap = {name:"empty first page", pages:[[], ["A","B"]], expected:["A","B"]};
const holdout = {name:"empty middle page", pages:[["A"], [], ["C"]], expected:["A","C"]};

function fixture(service, test) {
  return test.pages.map((items, i) => {
    const next = i + 1 < test.pages.length ? String(i + 1) : null;
    return service.cursor === "body" ? {items, next, headers:{}} :
      {items, headers:{"Next-Cursor": next}};
  });
}

function readAll(pages, location, draft) {
  let token = "0";
  const items = [];
  while (token != null) {
    const page = pages[Number(token)];
    if (draft && !page.items.length) break; // The deliberate defect in the first draft.
    items.push(...page.items);
    token = location === "body" ? page.next : page.headers["Next-Cursor"];
  }
  return items;
}

function check(service, test, draft) {
  const actual = readAll(fixture(service, test), service.cursor, draft);
  return {actual, pass:JSON.stringify(actual) === JSON.stringify(test.expected)};
}

function run(savedTests) {
  const events = [];
  const log = (role, action, detail) => events.push({role, action, detail});
  const known = savedTests.has(gap);
  const body = services.filter(s => s.cursor === "body").length;
  log("Lead", "Choose one reference implementation",
      "Start with catalog. The public result must preserve every item in order. Hold the other 47 until the reference passes.");
  log("Scout", "Inventory 48 adapters",
      body + " read the next cursor from the response body. " + (services.length-body) + " use a header. Both can share the same pagination loop.");
  const pilot = services[0];
  const visible = [ordinary, terminal, ...savedTests];
  const passing = visible.filter(t => check(pilot,t,true).pass).length;
  log("Worker", "Try the first draft",
      passing + " of " + visible.length + " local checks passed. The draft stops when a page has no items.");
  // The simulated reviewer supplies a new case. On replay the check is already visible.
  const evidence = check(pilot, gap, true);
  if (evidence.pass) throw Error("The first draft was expected to reproduce the defect.");
  log(known ? "Test runner" : "Reviewer", known ? "Block on the saved test" : "Block rollout with a counterexample",
      "Page 1 is empty but links to page 2. Expected [A, B]. Received " + JSON.stringify(evidence.actual) + ".");
  savedTests.add(gap);
  for (const test of [ordinary,terminal,...savedTests]) {
    if (!check(pilot,test,false).pass) throw Error("Pilot failed on " + test.name);
  }
  log("Worker", "Repair the shared loop",
      "Stop only when the next cursor is absent. All three reference checks pass.");
  log("Lead", "Release the remaining adapters",
      "Use the corrected loop for both formats. Workers may change local mappings. Escalate any third cursor format.");
  const suite = [ordinary, terminal, ...savedTests, holdout];
  let passed = 0;
  for (const service of services) {
    for (const test of suite) {
      if (!check(service,test,false).pass) throw Error(service.name + " failed on " + test.name);
      passed++;
    }
  }
  log("Test runner", "Verify the full batch",
      passed + " checks passed across " + services.length + " synthetic adapters, including an unseen empty middle page.");
  return {events,passed,reviewCalls:known ? 0 : 1,workerChecks:visible.length,passing};
}

function experiment() {
  const regressions = new Set();
  return [run(regressions),run(regressions)];
}

// CLI
const args = new Set(process.argv.slice(2));
if ([...args].some(arg => !["--replay","--json","--help"].includes(arg))) {
  console.error("Unknown option. Try --help.");
  process.exitCode = 1;
} else if (args.has("--help")) {
  console.log("node examples/migration.mjs [--replay] [--json]");
  console.log("--replay   Repeat with the reviewer's regression test already available.");
  console.log("--json     Print the evidence as JSON.");
} else {
  const tests = new Set();
  const runs = args.has("--replay") ? experiment() : [run(tests)];
  if (args.has("--json")) console.log(JSON.stringify(runs,null,2));
  else {
    console.log("Demo | Scripted roles, real fixture checks. No external actions.");
    for (const [index,result] of runs.entries()) {
      console.log(index ? "\nREPLAY  /  Saved regression" : "\nFIRST RUN  /  New behavior");
      for (const e of result.events) {
        console.log(e.role.padEnd(13) + e.action + "\n             " + e.detail);
      }
      console.log("Independent reviewer calls in this scenario: " + result.reviewCalls);
    }
  }
}
