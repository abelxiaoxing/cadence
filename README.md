# Cadence

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Русский](README.ru.md)

Cadence turns [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) into a conversation-driven engineering workflow: enter `/cadence [goal]`, agree on the result once, and a persistent owner verifies and delivers the result.
One Engineer normally keeps the same Pi session through testing, implementation, review and corrections; independent assignments can run in parallel.
Use it from the terminal or the optional WebUI.

## How it works

```mermaid
flowchart TD
    A["/cadence goal"] --> B["Read project directly / research"]
    B --> C["Align open choices (if any)"]
    C --> D["Engineer: implement, test, review & document"]
    D --> E["Owner: verify tests and repository gates"]
    E -->|"bounded warm feedback"| D
    E -->|"passed, worker closed, candidate unchanged"| I["Deliver verified result"]
```

```mermaid
flowchart LR
    T["Pi terminal"] <-->|"attach / detach"| O[("Persistent owner")]
    W["WebUI<br/>board · branches · steer"] <-->|"attach / detach"| O
    O --> X["Workers in worktrees"] --> Y["Your branch"]
    O -.-> K[".cadence/ knowledge"]
```

## Why Cadence

|                                     |                                                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Work outlives the window**        | Clients only attach and detach; the owner keeps running.                                                                                               |
| **Read-only before delivery**       | Direct investigation and optional design choices, then one immutable execution agreement.                                                              |
| **Results you can trust**           | Declared tests and repository gates run on the exact candidate.                                                                                        |
| **Finishes on its own**             | The Engineer corrects failures. The owner verifies the result and preserves unfinished work.                                                           |
| **Faster by design**                | Independent assignments run side by side in their own worktrees.                                                                                       |
| **Many tasks, one folder**          | Start as many tasks as you like in the same checkout; each lands on its starting branch, backing up and safely carrying over your uncommitted changes. |
| **Knowledge compounds**             | Workers read routed knowledge and verify documentation changes in the final candidate.                                                                 |
| **WebUI that shows and steers**     | Assignment board, revisions, branches, thinking, and steer or queue a message mid-reply.                                                               |
| **One history**                     | Browser conversations are the project's Pi sessions; continue in either place.                                                                         |

> Cadence is a trusted assistant, **not a sandbox**: its agents use host tools in the approved checkout or worktree.
> Use it on code you can review and recover.

## Install

Requires Node `>=22.19.0` and Pi logged in to a model provider; Cadence reuses Pi's login.

```sh
npm install -g @abelxiaoxing/cadence
pi install "$(npm root -g)/@abelxiaoxing/cadence"
cadence server install   # optional WebUI and boot service
```

`cadence server install` prints a private link (`http://127.0.0.1:17423/?token=…`).
The token grants access to your workspace: keep the link private.

## Use

### Browser

1. Open the ordinary address (for example `http://127.0.0.1:17423`) and enter your access key.
   This browser stays signed in for up to a year, including after service restarts, while the token and cookie remain valid.
   The printed private link still works (`cadence token-link --reveal` prints it again).
2. Choose a working folder on the welcome screen.
   Switch folders from the message box on desktop or the title menu on mobile.
3. Send `/cadence [goal]`, answer any clarifying design choices, and follow the live workflow card and **Subagents** dock.
   Images can be pasted or dropped ([details](docs/conversation-mode.md#images-in-the-webui)).

### Terminal

Enter `/cadence <goal>` once in a trusted project's Pi conversation; the mode stays on after a goal completes.
`exit cadence` or `退出 Cadence` leaves it and never cancels accepted work.
`/cadence-history [run-id]` is readonly.
There is no task or worker limit to set: independent work runs side by side, and shell checks queue by what the machine can take.
Details: [conversation mode](docs/conversation-mode.md), [history](docs/history.md).

```sh
cadence project open /absolute/project   # one owner, port and history per project
```

## Manage the service

```sh
cadence server status
cadence server restart     # after an upgrade or a .env / models.json change
cadence server upgrade     # fetch, install, restart; rolls back if the new version fails
cadence server stop
cadence server uninstall   # before npm uninstall -g
cadence status --verbose   # readonly details and recent recoveries
```

After a crash or power loss, the next start recovers automatically.
If Cadence needs your permission, it asks as part of the same operation.
See [service management](docs/service-management.md) and [remote access](docs/remote-access.md).

## Development

Pi can also load a local checkout or packed tarball: add its absolute or relative path to Pi's `packages`, or try `pi -e ./cadence`.
Cadence requires Pi 1.11.0 or a compatible 1.x host; development pins and tested runtimes are not universal compatibility promises.

```sh
bun install
bun run build
bun run verify
```

Guidance by area is routed from [.cadence/project.md](.cadence/project.md) and [AGENTS.md](AGENTS.md). `verify` is the single fast gate; `build` and `verify` need an official Node build and a private temporary directory ([verification](.cadence/knowledge/verification-and-builds.md)).

## License

MIT.
Bundled adaptations, fonts and vendors keep their own licenses: [reuse and distribution](docs/reuse-and-distribution.md), [third-party notices](THIRD_PARTY_NOTICES.md).
