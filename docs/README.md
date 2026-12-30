# Pi Factory documentation

[Install and run](../README.md#quick-start) · [User guide](../factory/README.md) · [Operating policy](../factory/OPERATING-POLICY.md) · [Memory](../pi-memory/README.md) · [Harness map](../HARNESS.md)

## Browser walkthrough

The screenshots use one fictional project and offline data. Open each image at full resolution to inspect the controls.

| Screen | What to look for |
| --- | --- |
| [Work board](design/factory-board.png) | Three workstreams for a CSV import feature, a domain lead’s team and two open decisions |
| [Compact board](design/factory-overview.png) | 50 workstreams and 250 tasks with one stream expanded |
| [Decision inbox](design/decision-inbox.png) | A malformed row, two product choices and the lead’s recommended handling |
| [Configure roles](design/factory-roles.png) | The Hybrid preset’s DeepSeek worker with its permissions open, and team settings above the roles |
| [Strata](design/factory-strata.png) | A project topic about retrying imports, its verification command and two source chats |

## Design archive

The historical material below illustrates design decisions. For current implementation details, see the [Factory](../factory/ARCHITECTURE.md) and [memory](../pi-memory/ARCHITECTURE.md) maintainer guides.

| File | What it shows |
| --- | --- |
| [Architecture walkthrough](architecture-guide.html) | Diagrams of an earlier harness revision. Open the HTML locally with network access to load Mermaid from jsDelivr. |
| [design/software-factory-design.pdf](design/software-factory-design.pdf) | How a lead delegates bounded work to lower-cost roles and verifies the combined change |
| [design/migration-walkthrough.html](design/migration-walkthrough.html) | Interactive walkthrough of a 48-adapter migration with simulated roles and executable tests, comparing a first run with a replay that keeps the saved test |
| [design/migration-simulation.mjs](design/migration-simulation.mjs) | The scripted simulation behind the walkthrough. Run with `node docs/design/migration-simulation.mjs`. No network, repository changes or model calls |
| [design/delegation-cost.html](design/delegation-cost.html) | Interactive, illustrative expected cost per completed change, with and without one-time lead preparation |
| [research/dejavubench-memory-comparisons.csv](research/dejavubench-memory-comparisons.csv) | Published pass rates and token ratios for memory methods (fresh session, continuing history, agent-written files, Mem0) on DABStep, APIArch and PolicyDesk, with source tables |

Download the HTML files or open them directly from the checkout in a browser.
