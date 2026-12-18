# Design material

The original ideas behind Pi Factory. Running Pi Factory does not depend on these files. For how the harness works today, start with the [harness map](../HARNESS.md).

| File | What it shows |
| --- | --- |
| [design/software-factory-design.pdf](design/software-factory-design.pdf) | The software factory design: an expensive lead that decides, cheaper roles that do bounded work, and verified integration |
| [design/migration-walkthrough.html](design/migration-walkthrough.html) | Interactive walkthrough of a 48-adapter migration with simulated roles and executable tests, comparing a first run with a replay that keeps the saved test |
| [design/migration-simulation.mjs](design/migration-simulation.mjs) | The scripted simulation behind the walkthrough. Run with `node docs/design/migration-simulation.mjs`. No network, repository changes or model calls |
| [design/delegation-cost.html](design/delegation-cost.html) | Interactive, illustrative expected cost per completed change, with and without one-time lead preparation |
| [research/dejavubench-memory-comparisons.csv](research/dejavubench-memory-comparisons.csv) | Published pass rates and token ratios for memory methods (fresh session, continuing history, agent-written files, Mem0) on DABStep, APIArch and PolicyDesk, with source tables |

Open the HTML files directly in a browser.
