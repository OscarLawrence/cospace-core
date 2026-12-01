# CoSpace

A local CoSpace node runs MAS and a TerminusDB-backed Markdown KB for each registered workspace. It can also serve a signed catalog of manager endpoints, asset snapshots, and links to independently hosted services.

## Status against the Genesis target

**CoSpace is Genesis.** Register the CoSpace workspace as one space even while MAS, KB, and CoSpace live in separate checkouts. The local task workflow is implemented; adopting the actual root and landing a real change with a live model still needs an operator run.

| Target | What this code actually delivers |
| --- | --- |
| Adopt and reopen the actual CoSpace Git root with a portable space identity | Registers the Git root and existing `.space/space.yaml` in the local node registry. The ID survives restarts with that registry; there is no workspace-owned ID or migration from older Genesis stores. |
| Durable, versioned KB for collaboration | The KB stores task records, checkpoints, proposals, advisory reviews, approvals and merge receipts separately from knowledge branches. There is no general historical page-read API or built-in backup/restore command. |
| Live manager helps land a reviewed change | `bun run smoke:task` uses scripted ACP with real MAS/MCP, Git, TerminusDB and the operator CLI. It verifies fresh-session resume, review of the exact Git/KB pair and persisted merges. Live model behavior is unverified. |
| Verifiable publication and peer adoption | Pinned Ed25519 identity and a signed current catalog; asset snapshots include SHA-256. Service URLs are links, not managed deployments. There is no release history, Git/KB provenance pair, peer import/pinning workflow, or network-wide discovery. Publication is optional for the original Genesis collaboration milestone. |

## Work on a Genesis task

Run the launcher from this package. The Genesis workspace must be an ordinary Git top-level with `.space/space.yaml`, an initial commit, and `main` checked out. If the outer CoSpace directory is currently just a parent of independent Git checkouts, prepare its root Git repository and team explicitly before registering it. Launcher registration does not initialize Git, import the nested repositories, or modify the team. Only files tracked by the root participate in its task branches.

```sh
bun src/cli.ts node init
bun src/cli.ts space add genesis "$GENESIS_ROOT" --tasks
bun src/cli.ts publish manager genesis manager
bun src/cli.ts node start
```

For an already registered root, use `space enable-tasks genesis` and restart the node. Use `space auth genesis` to configure the provider and connect the [MAS TUI](#run-a-local-space-with-a-real-provider).

1. Make a plain-language request. The manager clarifies it as needed and creates the structured task. It returns a task ID; `/resume <task-id>` starts a fresh chat with the latest checkpoint. The task record belongs to the space, not to the ACP session.
2. The manager delegates Git work in the task's worktree and uses task-scoped KB tools to edit the separate knowledge branch. Have it checkpoint progress and propose the committed Git head and exact KB revision. Agents can review and record advisory findings for that candidate.
3. As the operator, inspect the candidate and both diffs, then approve and merge that candidate ID:

   ```sh
   bun src/cli.ts task review genesis "$TASK_ID"
   bun src/cli.ts task approve genesis "$TASK_ID" "$CANDIDATE_ID"
   bun src/cli.ts task merge genesis "$TASK_ID" "$CANDIDATE_ID"
   bun src/cli.ts task status genesis "$TASK_ID"
   ```

If the merge is interrupted, inspect `task status` and retry `task merge` with the **same candidate ID**. The controller records intent before changing either store and uses receipts to finish a partial merge. Keep tracked `main` clean and update Git and KB main through the workflow while it is enabled. A task whose original base has advanced cannot fast-forward; carry its changes into a successor task on the new base and review that candidate. There is no automatic rebase.

Task-enabled spaces are for a trusted local workspace. The operator approval endpoint is private to the controller container. The Git worktrees share metadata with the root, so shell-capable agents are not sandboxed from Git main or its refs. Assign shell tools only to trusted agents. Back up the registry, the Git repository (including `refs/cospace/`), and the TerminusDB volume before relying on Genesis for real work.

## Repeatable infrastructure smoke test

From this package, with Bun, Docker Compose, BuildKit, and sibling checkouts of `cospace-mas` (with the KB adapter) and `cospace-kb`:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run smoke:genesis
bun run smoke:task
```

The smoke test builds the MAS image, or uses a compatible local base via `COSPACE_MAS_IMAGE`, then overlays a scripted ACP executable. It creates a throwaway workspace, registry and Docker project. It discovers the signed catalog, rejects a tokenless manager request, writes a page via the CLI, and uses authenticated WebSocket chat through MAS to call the real `kb-home`, `kb-get`, and `kb-search` MCP handlers against real TerminusDB. It repeats the reads after Compose down/up and checks the same content and data version. It removes its containers, test volumes, and tagged test images. Network access may be needed to pull images and install dependencies; no model credentials or model requests are involved. This does not launch the TUI or verify stock OpenCode or a live provider.

## Run a local space with a real provider

Requires Bun, Docker with Compose, and sibling checkouts of `cospace-mas` and `cospace-kb`. Run these commands from the `cospace` package:

```sh
bun src/cli.ts node init
bun src/cli.ts space add genesis ../cospace-mas
bun src/cli.ts publish manager genesis manager
bun src/cli.ts node start
```

In another terminal, configure the space's provider and seed some documentation:

```sh
bun src/cli.ts space auth genesis
bun src/cli.ts space page genesis mas-guide 'MAS guide' < ../cospace-mas/README.md
```

Then run the MAS TUI from its checkout:

```sh
cd ../cospace-mas
MAS_TOKEN="$(bun ../cospace/src/cli.ts space token genesis)" \
  bun run tui --url http://127.0.0.1:7432/spaces/genesis/manager/chat
```

Try asking the manager to find `mas-guide` and explain how `/reload` works. The MAS automatically provides its agents with `space_kb-home`, `space_kb-get`, and `space_kb-search`, scoped to that space. Operators use `space page` to create or replace Markdown pages. Search scans at most the first 500 pages and returns up to 20 substring matches. A read reports the database data version; it does not pin subsequent reads to it.

Register additional workspaces with `space add`. Each needs a valid `.space/space.yaml` and its own non-overlapping checkout. The node runs each space in its own MAS container with its own provider state, network, and KB volume. The node only accepts trusted local workspaces. Stop the foreground gateway with Ctrl+C; use `bun src/cli.ts node down` to stop the containers while retaining their volumes. Restart the gateway after registering a space or changing a publication.

## Publish and discover

```sh
bun src/cli.ts publish asset genesis guide README.md
bun src/cli.ts publish service genesis project-site https://project.example.org/
bun src/cli.ts node id
```

Asset paths are relative to the space workspace. The node serves a snapshot of the file and advertises its SHA-256 digest. A service publication advertises the endpoint of an independently hosted service. Manager publications provide both a streaming WebSocket and an `ask` endpoint accepting `{ "question": "..." }`. Both require the space bearer token; only share it with trusted collaborators who should have access to that manager, its workspace and shared sessions.

A node advertises its signed catalog at `/.well-known/cospace.json`. Only spaces with a publication appear in it. To discover a peer, obtain its URL and node ID from its operator, then run:

```sh
bun src/cli.ts peer add NODE_ID https://peer.example.org
bun src/cli.ts peer discover NODE_ID
```

Peers contact each other directly over HTTP(S) and verify catalogs against the pinned Ed25519 identity. The node listens on loopback by default. Peer registration discovers publications; it doesn't grant credentials or start services. Use distinct `COSPACE_HOME` directories and listen ports to try multiple nodes locally.

**Access boundary:** this is for a trusted host and trusted workspaces. Manager callers share one token, workspace, provider and session namespace per space. There are no per-user permissions, individual revocation, token rotation command, or usage quotas at the gateway. The raw MAS port is unauthenticated on host loopback, and workspace modules can run with the MAS container user's privileges. HTTPS would protect traffic in transit, not fix that access model. Don't use this as a public or multi-tenant manager service. Anything explicitly published as an asset or catalog entry is public to anyone who can reach the gateway.

`COSPACE_HOME` defaults to `~/.cospace`. It holds the private node key, registry, tokens and local asset snapshots; keep it private and back it up alongside the space KB volumes. Use `COSPACE_MAS_DIR` and `COSPACE_KB_DIR` for non-sibling checkouts, or `COSPACE_MAS_IMAGE` to reuse a compatible image built from the MAS Dockerfile.

There is no automatic node recovery or gateway reload. `node down` preserves volumes; it is not a backup. Do not delete the registry or volumes to repair a running space.
