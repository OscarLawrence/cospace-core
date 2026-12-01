#!/usr/bin/env bun
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { collaboratorToken } from './collaborator';
import { createCopackRelease, readCopackBytes, readCopackRelease } from './copack';
import { readCopackInventory } from './copack-inventory';
import { discover } from './manifest';
import { startNode } from './node';
import { compose, operateTask, startSpaces } from './runtime';
import { digest, endpoint, home, init, load, nodeId, own, requireTaskWorkspace, slug, token, writeState, type Publication } from './state';
import { randomUUID } from 'node:crypto';
import { workflowToken } from './task-authority';

const usage = `CoSpace
  cospace node init | id | start [HOST] [PORT] | down
  cospace space add NAME WORKSPACE [--tasks] | list
  cospace space enable-tasks NAME
  cospace space auth NAME | logs NAME | token NAME
  cospace space page NAME SLUG TITLE < PAGE.md
  cospace space collaborator add SPACE NAME | list SPACE | revoke SPACE NAME
  cospace task status SPACE [TASK] | review SPACE TASK
  cospace task approve SPACE TASK CANDIDATE | merge SPACE TASK CANDIDATE | activate SPACE TASK CANDIDATE
  cospace authority status SPACE | apply SPACE CURRENT_POLICY_ID POLICY.json | workflow-token SPACE WORKFLOW
  cospace capability status SPACE | disable SPACE
  cospace copack list SPACE | release SPACE ARTIFACT
  cospace publish manager SPACE NAME
  cospace publish service SPACE NAME URL
  cospace publish asset SPACE NAME WORKSPACE_FILE
  cospace publish release SPACE NAME RELEASE_ID
  cospace publish remove SPACE NAME
  cospace peer add NODE_ID URL | list | discover NODE_ID

Copack list reads explicit package membership and prints declarations as JSON.
Copack release reads the registered workspace's root copack.json and prints a release ID.
It snapshots one named regular file (max 32 MiB, relative path, no symlinks; Linux with /proc).
Publish release advertises that snapshot. Copack service declarations do not start services.
Collaborator add prints the bearer token once. Collaborator KB ports are loopback-only; the local host must be trusted.
State lives in ~/.cospace (override with COSPACE_HOME). Restart the node to apply changes.`;

async function main(args: string[]) {
	const [group, action, ...values] = args;
	const [one, two, three] = values;
	const dir = home();
	if (!group || ['--help', '-h', 'help'].includes(group)) { console.log(usage); return; }
	if (group === 'node' && action === 'init' && !values.length) { console.log(init(dir)); return; }
	const state = load(dir);
	const save = () => writeState(dir, 'node.json', state);
	const requireSpace = (name: string | undefined) => {
		const key = slug(name);
		const space = own(state.spaces, key);
		if (!space) throw new Error(`Unknown space: ${key}`);
		return space;
	};
	if (group === 'node' && action === 'id' && !values.length) { console.log(nodeId(state.publicKey)); return; }
	if (group === 'node' && action === 'start' && values.length <= 2) {
		const port = Number(two ?? 7432);
		if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
		const knowledgeBackends = new Map<string, string>();
		const backends = await startSpaces(dir, state, knowledgeBackends);
		const server = startNode(dir, state, backends, one ?? '127.0.0.1', port, knowledgeBackends);
		console.log(`CoSpace node ${nodeId(state.publicKey)} listening at ${server.url}`);
		const close = () => { void server.stop(true); };
		process.once('SIGINT', close);
		process.once('SIGTERM', close);
		return;
	}
	if (group === 'node' && action === 'down' && !values.length) {
		if (await Bun.file(join(dir, 'compose.json')).exists()) compose(dir, state, ['down']);
		return;
	}
	if (group === 'space' && action === 'add' && (values.length === 2 || (values.length === 3 && three === '--tasks'))) {
		const name = slug(one);
		if (own(state.spaces, name)) throw new Error(`Space already registered: ${name}`);
		const workspace = realpathSync(two!);
		if (!statSync(join(workspace, '.space', 'space.yaml'), { throwIfNoEntry: false })?.isFile()) throw new Error('Workspace needs a .space/space.yaml');
		if (Object.values(state.spaces).some(space => space.workspace === workspace ||
			workspace.startsWith(space.workspace + sep) || space.workspace.startsWith(workspace + sep))) throw new Error('Spaces must use separate, non-overlapping workspaces');
		const stateRoot = realpathSync(dir);
		const relState = relative(workspace, stateRoot);
		if (!isAbsolute(relState) && relState !== '..' && !relState.startsWith('..' + sep)) throw new Error('The workspace must not contain node state');
		if (three === '--tasks') requireTaskWorkspace(workspace);
		state.spaces[name] = { id: randomUUID(), workspace, kbPassword: token(), token: token(), publications: {},
			...(three === '--tasks' && { tasks: { kbToken: token(), masToken: token() } }) };
		save();
		console.log(`${name} ${state.spaces[name]!.id}`);
		return;
	}
	if (group === 'space' && action === 'enable-tasks' && values.length === 1) {
		const space = requireSpace(one);
		requireTaskWorkspace(space.workspace);
		space.tasks ??= { kbToken: token(), masToken: token() };
		save();
		console.log(`Tasks enabled for ${one}. Restart the node to apply changes.`);
		return;
	}
	if (group === 'space' && action === 'list' && !values.length) {
		for (const [name, { id, workspace }] of Object.entries(state.spaces)) console.log(`${name} ${id} ${workspace}`);
		return;
	}
	if (group === 'space' && action === 'collaborator') {
		if (one === 'list' && values.length === 2) {
			for (const name of Object.keys(requireSpace(two).collaborators ?? {}).sort()) console.log(name);
			return;
		}
		if ((one === 'add' || one === 'revoke') && values.length === 3) {
			const space = requireSpace(two);
			const name = slug(three);
			const collaborators = space.collaborators ??= {};
			if (one === 'add') {
				if (Object.hasOwn(collaborators, name)) throw new Error(`Collaborator already registered: ${name}`);
				const secret = collaboratorToken();
				collaborators[name] = digest(secret);
				save();
				console.log(secret);
			} else {
				if (!Object.hasOwn(collaborators, name)) throw new Error(`Unknown collaborator: ${name}`);
				delete collaborators[name];
				save();
			}
			return;
		}
	}
	if (group === 'space' && action === 'page' && values.length === 3) {
		if (requireSpace(one).tasks) throw new Error('Task-enabled spaces update KB main through reviewed task merges');
		compose(dir, state, ['exec', '-T', `kb-${one}`, 'bun', '/opt/kb/server.ts', 'put', slug(two), three!]);
		return;
	}
	if (group === 'space' && values.length === 1 && ['token', 'auth', 'logs'].includes(action ?? '')) {
		const space = requireSpace(one);
		if (action === 'token') console.log(space.token);
		if (action === 'auth') compose(dir, state, ['exec', `mas-${one}`, 'opencode', 'auth', 'login']);
		if (action === 'logs') compose(dir, state, ['logs', `mas-${one}`, `kb-${one}`, `terminus-${one}`, ...(space.tasks ? [`tasks-${one}`] : [])]);
		return;
	}
	if (group === 'task' && (
		(action === 'status' && (values.length === 1 || values.length === 2)) ||
		(action === 'review' && values.length === 2) ||
		((action === 'approve' || action === 'merge' || action === 'activate') && values.length === 3 && three)
	)) {
		const space = requireSpace(one);
		if (!space.tasks) throw new Error(`Tasks are not enabled for ${one}; run cospace space enable-tasks ${one}`);
		if (two !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(two)) throw new Error('Invalid task ID');
		const path = `/tasks${two === undefined ? '' : `/${two}`}${action === 'status' ? '' : `/${action}`}`;
		operateTask(dir, state, one!, path, three);
		return;
	}
	if (group === 'capability' && (action === 'status' || action === 'disable') && values.length === 1) {
		if (!requireSpace(one).tasks) throw new Error(`Tasks are not enabled for ${one}`);
		if (action === 'status') operateTask(dir, state, one!, '/capabilities');
		else operateTask(dir, state, one!, '/capabilities/disable', undefined, 'POST');
		return;
	}
	if (group === 'authority') {
		const tasks = requireSpace(one).tasks;
		if (!tasks) throw new Error(`Tasks are not enabled for ${one}`);
		if (action === 'status' && values.length === 1) {
			operateTask(dir, state, one!, '/authority');
			return;
		}
		if (action === 'apply' && values.length === 3 && /^[a-f0-9]{64}$/.test(two!)) {
			const file = Bun.file(three!);
			if (file.size > 16 * 1024) throw new Error('Authority policy is oversized');
			const policy = await file.json();
			operateTask(dir, state, one!, '/authority', JSON.stringify({ expectedPolicyId: two, policy }));
			return;
		}
		if (action === 'workflow-token' && values.length === 2) {
			console.log(workflowToken(tasks.kbToken, slug(two)));
			return;
		}
	}
	if (group === 'copack' && action === 'release' && values.length === 2) {
		console.log(await createCopackRelease(dir, requireSpace(one), two!));
		return;
	}
	if (group === 'copack' && action === 'list' && values.length === 1) {
		const packages = await readCopackInventory(requireSpace(one).workspace) ?? [];
		console.log(JSON.stringify({ packages }, null, 2));
		return;
	}
	if (group === 'publish') {
		const space = requireSpace(one);
		const name = slug(two);
		let publication: Publication;
		if (action === 'remove' && values.length === 2) { delete space.publications[name]; save(); return; }
		if (action === 'manager' && values.length === 2) publication = { kind: 'manager' };
		else if (action === 'service' && values.length === 3) publication = { kind: 'service', url: endpoint(three).href };
		else if (action === 'release' && values.length === 3) {
			const release = await readCopackRelease(dir, space.id, three!);
			await readCopackBytes(dir, release);
			publication = { kind: 'release', ...release };
		} else if (action === 'asset' && values.length === 3) {
			const path = realpathSync(resolve(space.workspace, three!));
			if (!path.startsWith(space.workspace + sep)) throw new Error('Asset must be inside the workspace');
			const stat = statSync(path);
			if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error('Expected a file up to 32 MiB');
			const bytes = readFileSync(path);
			const sha256 = digest(bytes);
			const assets = join(dir, 'assets');
			mkdirSync(assets, { recursive: true, mode: 0o700 });
			try { writeFileSync(join(assets, sha256), bytes, { mode: 0o600, flag: 'wx' }); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
			publication = { kind: 'asset', filename: basename(path), sha256 };
		} else throw new Error(usage);
		space.publications[name] = publication;
		save();
		return;
	}
	if (group === 'peer' && action === 'list' && !values.length) {
		for (const [id, url] of Object.entries(state.peers)) console.log(`${id} ${url}`);
		return;
	}
	if (group === 'peer' && action === 'add' && values.length === 2 && /^[a-f0-9]{64}$/.test(one!)) {
		const url = endpoint(two).origin;
		await discover(url, one!);
		const current = load(dir);
		current.peers[one!] = url;
		writeState(dir, 'node.json', current);
		return;
	}
	if (group === 'peer' && action === 'discover' && values.length === 1) {
		const url = own(state.peers, one!);
		if (!url) throw new Error('Unknown peer');
		console.log(JSON.stringify(await discover(url, one!), null, 2));
		return;
	}
	throw new Error(usage);
}

if (import.meta.main) {
	try { await main(Bun.argv.slice(2)); }
	catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
}
