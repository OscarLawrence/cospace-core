# CoSpace

A local CoSpace node runs MAS and a TerminusDB-backed Markdown KB for each registered workspace. It can also serve a signed catalog of manager endpoints, asset snapshots, and links to independently hosted services.

## Status against the Genesis target

**CoSpace is Genesis.** Register the CoSpace workspace as one space even while MAS, KB, and CoSpace live in separate checkouts. The [live Genesis run](../README.md#live-verification) verified KB-grounded chat, a reviewed inspector activation, and a paired Git/KB merge with operator review.

| Target | What this code actually delivers |
| --- | --- |
| Adopt and reopen the actual CoSpace Git root with a portable space identity | Registers the Git root and existing `.space/space.yaml` in the local node registry. The ID survives restarts with that registry; there is no workspace-owned ID or migration from older Genesis stores. |
| Durable, versioned KB for collaboration | The KB stores task records, checkpoints, proposals, advisory reviews, approvals and merge receipts separately from knowledge branches. There is no general historical page-read API or built-in backup/restore command. |
| Live manager helps land a reviewed change | The live Genesis manager resumed a durable task, wrote the task KB page, and proposed the exact Git/KB pair. The operator committed the manager's Markdown draft in the task worktree, then reviewed and merged the pair. `bun run smoke:task` provides repeatable infrastructure coverage using scripted ACP, real MAS/MCP, Git, TerminusDB, and the operator CLI. |
| Reviewed Copack inspection | One preinstalled read-only inspector template. The live Genesis manager drafted its descriptor; the operator activated the exact merged candidate separately, and the TUI returned the same inventory as `copack list`. |
| Policy-scoped patch authority | One explicitly enrolled task on a fresh `cospace` checkout accepts one bounded patch commit from a builder with no shell. Proposing, reviewing, approving, merging, activation and policy changes are granted separately in private controller state; human-gated is the default and an autonomous operator can act only on the enrolled task after independent passing review. Verified by `smoke:task`, not yet with the live provider. |
| Verifiable publication and peer adoption | Pinned Ed25519 identity and a signed current catalog. Asset and one-file Copack release snapshots include SHA-256. Service URLs are links, not managed deployments. There is no published release history, Git/KB provenance for release snapshots, peer import, or network-wide discovery. Live Genesis Copack publication verification is pending. |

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
2. The manager uses task-scoped KB tools to edit the separate knowledge branch. For a Genesis runbook change, ask the manager to delegate to `docs-builder` in the selected task. The builder can replace one unique passage and commit it in `README.md` or `genesis-guide/README.md`, with no shell tool. For other Git changes, the operator can commit the draft in the task worktree. Have the manager checkpoint progress and propose the committed Git head and exact KB revision, then delegate to `candidate-reviewer` to fetch both diffs and record advisory findings on that candidate.
3. As the operator, inspect the candidate and both diffs, then approve and merge that candidate ID:

   ```sh
   bun src/cli.ts task review genesis "$TASK_ID"
   bun src/cli.ts task approve genesis "$TASK_ID" "$CANDIDATE_ID"
   bun src/cli.ts task merge genesis "$TASK_ID" "$CANDIDATE_ID"
   bun src/cli.ts task status genesis "$TASK_ID"
   ```

If the merge is interrupted, inspect `task status` and retry `task merge` with the **same candidate ID**. The controller records intent before changing either store and uses receipts to finish a partial merge. Keep tracked `main` clean and update Git and KB main through the workflow while it is enabled. A task whose original base has advanced cannot fast-forward; carry its changes into a successor task on the new base and review that candidate. There is no automatic rebase.

Task-enabled spaces are for a trusted local workspace with trusted local Git configuration. The operator endpoint is private to the controller container. The Git worktrees share metadata with the root, so shell-capable agents are not sandboxed from Git main or its refs. Assign shell tools only to trusted agents. Back up the private node state (including the registry, activation records and release objects), the Git repository (including `refs/cospace/`), and the matching TerminusDB volume before upgrading or relying on Genesis for real work. See the [CoSpace KB README](../cospace-kb/README.md#terminusdb-provisioning-and-existing-volumes) for scoped database grants, existing volume layouts, and upgrade precautions.

### Task-scoped patch pilot

Use an ordinary clone of `cospace/` on `main`, separate from the checkouts supplying the runtime code. Copy [the pilot `.space` team](fixtures/pilot/.space) into the clone and commit it before registering the clone as a task-enabled space. Use separate node state if Genesis is already running. A space enrolls only its registered repository root and one explicitly chosen, fresh task. A Copack member or nested checkout is not enrolled by membership.

1. Start the task-enabled space using the workflow above. Ask the manager to create a fresh task for one small, tracked text edit (for example, in `README.md`). Note the task ID. Creation provisions its Git worktree and KB branch.
2. Read the current policy with `bun src/cli.ts authority status pilot`. Save the following JSON as `policy.json`, substituting the task ID. Review it and apply it with `bun src/cli.ts authority apply pilot CURRENT_POLICY_ID policy.json`.

   ```json
   {
     "version": 1,
     "mode": "autonomous",
     "operators": ["human:local-operator", "agent:operator"],
     "permissions": {
       "propose": ["agent:manager"],
       "review": ["human:local-operator", "agent:manager", "agent:candidate-reviewer"],
       "approve": ["human:local-operator", "agent:operator"],
       "merge": ["human:local-operator", "agent:operator"],
       "activate": ["human:local-operator"],
       "changePolicy": ["human:local-operator"]
     },
     "pilot": {
       "taskId": "REPLACE_WITH_TASK_ID",
       "builder": "agent:patch-builder",
       "paths": ["README.md"]
     }
   }
   ```

3. `/resume TASK` in manager chat. Ask the manager to delegate the edit, propose the resulting Git commit with the unchanged KB revision, and get independent review of that exact candidate. In `autonomous` mode, ask it to delegate approval and merge to `operator` if the review passes. In `human-gated` mode, use the human CLI review, approve and merge commands above.
4. `bun src/cli.ts task status pilot TASK` shows the patch commit, proposal, reviews, approval, and merge receipts with the acting identities and policy IDs. Verify the receipts against the candidate. Change the policy explicitly to enroll another task.

The patch tool accepts one literal, unique replacement in one enrolled, tracked UTF-8 regular file (32 KiB maximum). It has no shell, takes no task or repository override, and commits only in the provisioned worktree. The controller checks the enrolled path, branch, exact commit and unchanged KB revision independently of MAS. For autonomous approval and merge, a current, authorized reviewer other than the builder, proposer, and operator must record a passing review on that candidate. An advisory review by the proposing manager cannot satisfy that gate.

The `operators` role can include the local human CLI principal, named `agent:` principals, or named `workflow:` principals; role membership alone grants no action. The manager service uses the logical `agent:manager` identity; the trusted MAS host supplies the named specialist identities from their team IDs. A trusted workflow on the private task network can use the credential from `authority workflow-token SPACE WORKFLOW` with `X-CoSpace-Actor: workflow:WORKFLOW` and the task controller's candidate endpoints. Nonhuman operator grants apply only to the enrolled task, only in `autonomous` mode, and only for the actions granted. In this pilot the local human is the only principal eligible for capability activation or policy changes.

The `patch-builder`, `candidate-reviewer`, and `operator` in the pilot fixture declare `taskRole: pilot-specialist`, so they receive no workspace or custom tools. Keep that property when changing the team: a pilot agent named by policy gains pilot tools in addition to whatever else its definition grants. A policy that removes the local human from `changePolicy` cannot change policy again through the API.

Without explicit enrollment, existing spaces remain human-gated. Policy is stored in private controller state beside the activation records, with a history of policy IDs and authorized changes. Applying a replacement uses the expected policy ID and the existing policy's `changePolicy` permission. Git, KB and team definitions supply no authority grants. A merged capability still requires separate activation of the exact candidate.

### Review and activate the Copack inspector

For the actual Genesis workspace, follow the [outer runbook](../README.md#copack-demo-review-and-activate-the-inspector) from the outer root, including the runtime restart to load updated code. The slice supports declarative capability authoring for one preinstalled template, `copack-inspect`, not arbitrary tool code. The manager creates an explicitly requested task and returns its ID. Select it with `/resume TASK`, then ask the manager to use `space_task-capability-draft` with the current task version and a rationale, and `space_task-propose` with the updated version. The draft commits the canonical `copack-inspect.capability.json` descriptor; make no KB edits. Get both the task and candidate IDs.

Use the review, approval, and merge commands above. Check that the exact candidate changes only the descriptor and has an empty KB diff. Then, from this package, run:

```sh
bun src/cli.ts task activate genesis "$TASK_ID" "$CANDIDATE_ID"
bun src/cli.ts capability status genesis
```

Merge alone does not grant the tool. Activation checks the exact approved and merged candidate, Git and KB merge receipts, and the descriptor's pin to the deployed implementation. A workspace code change cannot self-grant the capability. The operator/manager role boundary is for trusted local operation; manager callers still share one bearer token and the workflow relies on trusted local Git configuration.

Reconnect to the manager and ask it to call `space_copack-inspect` with `{}` (no paths). The tool returns the registered workspace's current [package inventory](#copack-package-membership) and declared contributions. It does not open declared artifact paths, check publication, or probe running services. Use `bun src/cli.ts capability disable genesis` to revoke access to the tool without reverting the merged descriptor.

Activation is bound to the implementation version and source digest. If an upgrade changes the inspector implementation, it stays inactive until a fresh descriptor for that implementation is drafted, reviewed, and activated.

## Repeatable infrastructure smoke test

From this package, with Bun, Docker Compose, BuildKit, and sibling checkouts of `cospace-mas` (with the KB adapter) and `cospace-kb`:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run smoke:genesis
bun run smoke:task
```

The smoke tests build the MAS image, or use a compatible local base via `COSPACE_MAS_IMAGE`, then overlay a scripted ACP executable. They use throwaway workspaces, registries, Docker projects and real TerminusDB, and remove their containers, test volumes, and tagged test images. `smoke:genesis` exercises catalog discovery and KB-grounded authenticated WebSocket chat across a Compose restart. `smoke:task` also enrolls a disposable clone of this repository, verifies patch boundaries, and exercises independent review and operator approval and merge through the real MAS/MCP tools. Network access may be needed to pull images and install dependencies. These checks do not launch the TUI, use model credentials, or verify a live provider.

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

## Copack package membership

A space may contain zero, one, or many Copack packages. The optional `packages` field in version 1 `.space/space.yaml` lists up to 100 member directories:

```yaml
version: 1
manager: manager
packages:
  - cospace-mas
  - genesis-guide
```

Each entry is a unique, canonical path relative to the registered workspace, with `/` separators and no empty, `.` or `..` segments. A member can be a separate checkout inside the workspace. Each member needs a `copack.json` with `version: 1` and one of:

- `"extends": "package.json"` for a JavaScript package. The adjacent file supplies the package name (including scoped names) and version, when present. Dependencies and scripts stay in `package.json`; Copack neither overrides nor evaluates them.
- `"name": "genesis-guide"` for a custom package with no native manifest. Custom names use 1–64 ASCII letters, digits, dots, underscores or hyphens, beginning with a letter or digit.

Both kinds may declare the following arrays (each optional, up to 100 entries):

| Field | Entry | Meaning |
| --- | --- | --- |
| `artifacts` | `{ "name": "guide", "path": "docs/guide.md" }` | Declares an artifact with a canonical path relative to the member. The file need not exist yet. |
| `services` | `{ "name": "docs-preview", "artifact": "guide" }` | Associates a service with a declared artifact in the same member. |
| `tools` | `{ "name": "viewer", "description": "View the guide." }` | Describes a tool in up to 400 characters of plain text. |

Contribution names use the custom-name syntax and must be unique within each array. Unknown Copack manifest properties, duplicate package names, and invalid or unreadable members cause inventory to fail. The inventory reads only the space and package manifests (at most 1 MiB each), using Linux `/proc` and rejecting symlinks along those paths. It does not resolve artifact paths on disk.

Run `bun src/cli.ts copack list SPACE` to print `{ "packages": [...] }` for a registered workspace without starting the node. Entries are in declaration order and include the directory, package name, `nativeManifest` (`"package.json"` or `null`), `version` (`null` when absent), and the three contribution arrays. The [reviewed Genesis inspector](../README.md#copack-demo-review-and-activate-the-inspector) exposes the same inventory with a declaration-only status. When `packages` is omitted, the CLI lists zero members and the inspector falls back to the legacy root `copack.json` if present (returning `package`, artifact names, and services as before). Use `packages: []` for an explicitly empty inventory without fallback.

Membership does not install dependencies, run builds, register tools, start services, or publish anything. The root manifest release workflow below is independent of member declarations.

## Publish and discover

```sh
bun src/cli.ts publish asset genesis guide README.md
bun src/cli.ts publish service genesis project-site https://project.example.org/
bun src/cli.ts node id
```

Asset paths are relative to the space workspace. The node serves a snapshot of the file and advertises its SHA-256 digest. A service publication advertises the endpoint of an independently hosted service. Manager publications provide both a streaming WebSocket and an `ask` endpoint accepting `{ "question": "..." }`. Both require the space bearer token; only share it with trusted collaborators who should have access to that manager, its workspace and shared sessions.

### Copack release snapshots

`copack release SPACE ARTIFACT` reads version 1 `copack.json` at the registered workspace root and snapshots one named artifact. The manifest declares a package `name`, `artifacts` with `name` and `path`, and optional `services` with `name` and `artifact`. It is read from the filesystem, so Git tracking is not required for a read; land the demo and outer changes cleanly for a reproducible Genesis run. See the [outer demo commands](../README.md#copack-demo-publish-the-readme-snapshot) for artifact `readme` (`README.md`).

An artifact must be an existing workspace-relative regular file of at most 32 MiB, with no symlinks along its path. Safe file reads require Linux with `/proc`. Copack does not build outputs, package directories, or deploy services. It stores the file and a content-addressed release receipt in private node state and prints the release ID. `publish release SPACE ALIAS RELEASE_ID` advertises that snapshot for the same space after a gateway restart. The signed catalog includes the route `/spaces/SPACE/ALIAS/releases/RELEASE_ID` and the SHA-256 of both the source manifest and the file. Downloads at that exact public route are checked against the snapshot digest. Editing the workspace cannot change the bytes served there; replacing or removing the alias can retire the route, so immutability is not a promise of permanent availability.

### Signed catalog and peers

A node advertises its signed catalog at `/.well-known/cospace.json`. Only spaces with a publication appear in it. To discover a peer, obtain its URL and node ID from its operator, then run:

```sh
bun src/cli.ts peer add NODE_ID https://peer.example.org
bun src/cli.ts peer discover NODE_ID
```

Peers contact each other directly over HTTP(S) and verify catalogs against the pinned Ed25519 identity. The node listens on loopback by default. Peer registration discovers publications; it doesn't grant credentials or start services. Use distinct `COSPACE_HOME` directories and listen ports to try multiple nodes locally.

**Access boundary:** this is for a trusted host and trusted workspaces. Manager callers share one token, workspace, provider, and session namespace per space; the operator uses the local CLI. The raw MAS port is unauthenticated on host loopback, and workspace modules can run with the MAS container user's privileges. Don't use this as a public or multi-tenant manager service. Published assets, releases, and signed catalog entries are public to anyone who can reach the gateway.

### Read-only KB collaborators

```sh
bun src/cli.ts space collaborator add genesis alice
bun src/cli.ts space collaborator list genesis
bun src/cli.ts space collaborator revoke genesis alice
```

`add` prints a unique bearer credential once. It grants only `GET /spaces/genesis/knowledge/pages/:slug` and `GET /spaces/genesis/knowledge/search?q=...`, with no manager or task access. Additions and revocations apply when the node restarts. A space with collaborators also gets a private-use KB port bound to host loopback; local processes can reach the KB directly.

`COSPACE_HOME` defaults to `~/.cospace`. It holds the private node key, registry, tokens and local asset snapshots; keep it private and back it up alongside the space KB volumes. Use `COSPACE_MAS_DIR` and `COSPACE_KB_DIR` for non-sibling checkouts, or `COSPACE_MAS_IMAGE` to reuse a compatible image built from the MAS Dockerfile.

There is no automatic node recovery or gateway reload. `node down` preserves volumes; it is not a backup. Do not delete the registry or volumes to repair a running space.
