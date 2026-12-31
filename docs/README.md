# Documentation

Pages are grouped by who reads them. People using the app don't need this folder.

## Operate

For whoever runs the server.

| Page | What it covers |
| --- | --- |
| [Deployment](operate/deployment.md) | Production build, private agent routing, authentication, HTTPS, storage and upgrades |
| [Kubernetes](operate/kubernetes.md) | The Helm chart: images, secrets, migrations Job, Ingress, and the agent's volumes |
| [Settings](operate/settings.md) | Every environment variable each process reads, with its default |
| [Reports](operate/reports.md) | "Report a problem" inside the app: what is sent, who reads it, and how long it is kept |
| [Process similarity](operate/similarity.md) | Turning on similarity rankings, and connecting a private provider |

## Develop

For changing the code. Start with [CONTRIBUTING](../CONTRIBUTING.md): the checks to run, what a
pull request needs, and a map of the repository.

| Page | What it covers |
| --- | --- |
| [Development setup](develop/setup.md) | Local setup, models, outside MCP servers, storage, login, and dependencies |
| [Testing](develop/testing.md) | Fast checks, disposable integration services, E2E modes, and preview screenshots |
| [CI merge gates](develop/ci.md) | The checks required before a pull request merges, which suites run, and preview limits |
| [UI design system](develop/design-system.md) | Theme tokens, shared `components/ui/` primitives, layout and dialog conventions, and required UI states |
| [Interface language](develop/i18n.md) | How the interface is translated, and how to add a message |

## Integrate

For connecting your own tools or agent.

| Page | What it covers |
| --- | --- |
| [MCP servers](integrate/mcp-servers.md) | Bringing a tool to Claude as an MCP server, and the rules a server meets |
| [Remote agent backend](integrate/remote-agent.md) | Using an agent from a separate backend (`AGENT_URL`): what it receives and must do |

## Architecture

| Page | What it covers |
| --- | --- |
| [Overview](architecture/overview.md) | The processes and how they talk, and the boundaries to keep when changing code |
| [Skills and plugins](architecture/skills-and-plugins.md) | Skills and their modes, scripts, the working folder, the hub, and plugins with their MCP servers |
| [Experiments and Runs](architecture/runs.md) | An Experiment and its Runs: in the app, by Claude, and as stored; the Actions block |
| [Chat](architecture/chat.md) | The workbench contract, suggestions, steps, question cards, tool chips, file references, and chat history |
| [Memory](architecture/memory.md) | Notes about each user, shared memory, packs, and learning from chats |
| [File storage](architecture/storage.md) | Files, nodes, proposals, search, access, login, and the file contracts |

## Specs

The design and the rules behind a feature. The code cites these pages by section title, so they
stay true to what is built, and a renamed section is renamed there too.

| Page | What it covers |
| --- | --- |
| [Workspaces](specs/workspaces.md) | Membership roles, the operation matrix, isolation, platform admins, and handover |
| [Restricted Knowledge](specs/restricted-knowledge.md) | Knowledge nodes that don't inherit access, and who sees what |
| [Experiments and Runs](specs/experiment-runs.md) | An Experiment as the question and a Run as one execution of it; importing a folder |
| [Run evidence](specs/run-evidence.md) | What a run records about its inputs and rules, and recovering a deleted Experiment |
| [Pipeline identities](specs/pipeline-identities.md) | Keys for programs that run on their own: places, operations and revocation |
| [Discussion](specs/discussion.md) | Comments on an Experiment, and proposing a conclusion to its node |

## Adding or moving a page

Put it in the folder of the people who read it, and add its row here.
`node scripts/docs-links.mjs` lists every link to a docs page, and every mention of one in the
code, that names a page or a section that isn't there. CI runs it on every pull request.
