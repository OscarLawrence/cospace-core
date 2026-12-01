import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capabilityDraft, capabilityPath, inspectorDigest } from './capabilities';
import { TaskGit } from './task-git';
import { kbClient, taskHandlers } from './task-server';

const managerToken = 'test-manager-token';
const kbToken = 'test-kb-token';
const kbBase = 'branch:base';
const target = 'refs/cospace/targets/main';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

type Candidate = { id: string; gitBase: string; git: string; kbBase: string; kb: string };
type Task = {
	id: string; version: number; status: string; worktree?: string; candidate?: Candidate;
	approval?: { candidateId: string };
	merge?: { candidateId: string; gitReceipt?: string; kbReceipt?: string; finishedAt?: string };
};

function fakeKB() {
	const tasks = new Map<string, Task>();
	const branches = new Map<string, { base: string; head: string; receipt?: string }>();
	const state: {
		main: string; mergeRequests: number; mergeWrites: number; loseAck?: 'Git receipt save' | 'KB merge' | 'final task save';
		onIntent?: () => void;
	} = { main: kbBase, mergeRequests: 0, mergeWrites: 0 };
	let revision = 0;
	const fail = (status: number, error: string) => Response.json({ error }, { status });
	// The operation committed, but the caller never receives a usable JSON acknowledgement.
	const lostAck = () => new Response('{', { headers: { 'content-type': 'application/json' } });
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
		if (request.headers.get('authorization') !== `Bearer ${kbToken}`) return fail(401, 'Unauthorized');
		const url = new URL(request.url), method = request.method;
		if (url.pathname === '/tasks' && method === 'GET') return Response.json({ tasks: [...tasks.values()] });
		if (url.pathname === '/tasks/base' && method === 'GET') return Response.json({ revision: state.main });
		const [, root, id, action, page] = url.pathname.split('/');
		if (root !== 'tasks' || !id) return fail(404, 'Unknown endpoint');
		if (action === undefined && method === 'GET') {
			const task = tasks.get(id);
			return task ? Response.json({ task }) : fail(404, 'Task not found');
		}
		if (action === undefined && method === 'PUT') {
			const { task, expectedVersion } = await request.json() as { task: Task; expectedVersion: number | null };
			if ((tasks.get(id)?.version ?? null) !== expectedVersion) return fail(409, 'Task version has changed');
			if (task.id !== id || task.version !== (expectedVersion ?? -1) + 1) return fail(400, 'Invalid task update');
			tasks.set(id, task);
			if (task.status === 'merging' && state.onIntent) {
				const trigger = state.onIntent;
				state.onIntent = undefined;
				trigger();
			}
			if ((state.loseAck === 'final task save' && task.status === 'merged') ||
				(state.loseAck === 'Git receipt save' && task.merge?.gitReceipt && !task.merge.kbReceipt)) {
				state.loseAck = undefined;
				return lostAck();
			}
			return Response.json({ task });
		}
		const branch = branches.get(id);
		if (action === 'branch' && method === 'PUT') {
			const { base } = await request.json() as { base: string };
			if (base !== (branch?.base ?? state.main)) return fail(409, 'Branch base has changed');
			if (!branch) branches.set(id, { base, head: base });
			return Response.json({ revision: branch?.head ?? base });
		}
		if (!branch) return fail(404, 'Task branch not found');
		if (action === 'branch' && method === 'GET') return Response.json({ revision: branch.head });
		if (action === 'pages' && page === 'notes' && method === 'PUT') {
			const { expectedRevision } = await request.json() as { expectedRevision: string };
			if (expectedRevision !== branch.head) return fail(409, 'Task branch revision has changed');
			branch.head = `branch:edit${++revision}`;
			return Response.json({ revision: branch.head });
		}
		if (action === 'diff' && method === 'GET') {
			if (url.searchParams.get('base') !== branch.base || state.main !== branch.base ||
				url.searchParams.get('candidate') !== branch.head) return fail(409, 'Diff revisions have changed');
			return Response.json({ changes: branch.base === branch.head ? [] : [{ slug: 'notes' }] });
		}
		if (action === 'merge' && method === 'POST') {
			state.mergeRequests++;
			const { base, candidate } = await request.json() as { base: string; candidate: string };
			if (base === branch.base && candidate === branch.receipt) return Response.json({ revision: candidate });
			if (branch.receipt || base !== branch.base || base !== state.main || candidate !== branch.head) {
				return fail(409, 'Merge revisions have changed');
			}
			state.main = branch.receipt = candidate;
			state.mergeWrites++;
			if (state.loseAck === 'KB merge') {
				state.loseAck = undefined;
				return lostAck();
			}
			return Response.json({ revision: candidate });
		}
		if (action === 'merge' && method === 'GET') {
			return branch.receipt && url.searchParams.get('base') === branch.base && url.searchParams.get('candidate') === branch.receipt
				? Response.json({ revision: branch.receipt }) : fail(404, 'No matching merge receipt');
		}
		return fail(404, `Unexpected KB request: ${method} ${url.pathname}`);
	} });
	cleanups.push(() => { server.stop(true); });
	return { state, client: kbClient(server.url.href, kbToken) };
}

function git(cwd: string, ...args: string[]) {
	const result = Bun.spawnSync(['git', '-c', 'core.hooksPath=/dev/null', ...args], {
		cwd, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
		stdout: 'pipe', stderr: 'pipe',
	});
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return result.stdout.toString().trim();
}

function commit(cwd: string, content: string) {
	writeFileSync(join(cwd, 'file.txt'), `${content}\n`);
	git(cwd, 'add', '--', 'file.txt');
	git(cwd, '-c', 'commit.gpgsign=false', 'commit', '-m', content);
	return git(cwd, 'rev-parse', 'HEAD');
}

function fixture(capabilities = false) {
	const cwd = mkdtempSync(join(tmpdir(), 'cospace-task-server-'));
	cleanups.push(() => rmSync(cwd, { force: true, recursive: true }));
	git(cwd, 'init', '-b', 'main');
	git(cwd, 'config', 'user.name', 'Task Controller Test');
	git(cwd, 'config', 'user.email', 'task-controller@example.invalid');
	const base = commit(cwd, 'base');
	const kb = fakeKB();
	const directory = join(cwd, '.git', 'test-activation');
	if (capabilities) mkdirSync(directory);
	const open = () => {
		const handlers = taskHandlers(new TaskGit(cwd), kb.client, managerToken, capabilities ? { directory, workspace: cwd } : undefined);
		return (role: 'manager' | 'operator' | 'anonymous', method: string, path: string, input?: unknown) =>
			handlers[role === 'operator' ? 'operator' : 'manager'](new Request(`http://controller.test${path}`, {
				method, headers: { ...(role === 'manager' && { authorization: `Bearer ${managerToken}` }),
					...(input !== undefined && { 'content-type': 'application/json' }) },
				body: input === undefined ? undefined : JSON.stringify(input),
			}));
	};
	return { cwd, base, kb: kb.state, open };
}

test.each(['wrong implementation pin', 'extra Git changes'] as const)('rejects activation of a merged candidate with %s', async fault => {
	const { open } = fixture(true);
	const call = open();
	const { task } = await json<{ task: Task }>(await call('manager', 'POST', '/tasks', {
		requestKey: 'capability', title: 'Inspector', goal: 'Draft a capability', acceptanceCriteria: ['Activation is gated'],
	}));
	const worktree = task.worktree!, path = `/tasks/${task.id}`;
	const pin = fault === 'wrong implementation pin' ? 'f'.repeat(64) : inspectorDigest();
	writeFileSync(join(worktree, capabilityPath), capabilityDraft(pin, 'Inspect package declarations'));
	git(worktree, 'add', '--', capabilityPath);
	if (fault === 'extra Git changes') commit(worktree, 'unrelated change');
	else git(worktree, '-c', 'commit.gpgsign=false', 'commit', '-m', 'Draft inspector');
	const { task: proposed } = await json<{ task: Task }>(await call('manager', 'POST', `${path}/propose`, {
		expectedVersion: task.version, summary: 'Ready for review',
	}));
	const input = { candidateId: proposed.candidate!.id };
	await json(await call('operator', 'POST', `${path}/approve`, input));
	await json(await call('operator', 'POST', `${path}/merge`, input));
	await json(await call('manager', 'POST', `${path}/activate`, input), 404);
	const { error } = await json<{ error: string }>(await call('operator', 'POST', `${path}/activate`, input), 409);
	expect(error).toContain(fault === 'wrong implementation pin' ? 'for this deployment' : 'change only its descriptor');
	expect(await json(await call('manager', 'GET', '/capabilities'))).toEqual({ authoring: true, copackInspect: null });
});

async function json<T>(response: Response, status = 200): Promise<T> {
	const body = await response.text();
	if (response.status !== status) throw new Error(`Expected HTTP ${status}, got ${response.status}: ${body}`);
	return JSON.parse(body) as T;
}

async function proposal(call: ReturnType<ReturnType<typeof fixture>['open']>) {
	const { task } = await json<{ task: Task }>(await call('manager', 'POST', '/tasks', {
		requestKey: 'integration-task', title: 'Update docs', goal: 'Land Git and KB together', acceptanceCriteria: ['Docs updated'],
	}));
	if (!task.worktree) throw new Error('Missing provisioned worktree');
	const path = `/tasks/${task.id}`;
	const head = commit(task.worktree, 'reviewed Git change');
	const { revision } = await json<{ revision: string }>(await call('manager', 'PUT', `${path}/pages/notes`, {
		title: 'Notes', body: 'Reviewed KB change', expectedRevision: kbBase,
	}));
	const { task: proposed } = await json<{ task: Task }>(await call('manager', 'POST', `${path}/propose`, {
		expectedVersion: task.version, summary: 'Ready for review',
	}));
	if (!proposed.candidate) throw new Error('Missing candidate');
	expect(proposed.candidate).toMatchObject({ git: head, kb: revision });
	return { task: proposed, worktree: task.worktree, path, candidate: proposed.candidate };
}

test.each(['Git receipt save', 'KB merge', 'final task save'] as const)('recovers after losing the %s acknowledgement', async loss => {
	const { cwd, base, kb, open } = fixture();
	const call = open();
	const { task, path, candidate } = await proposal(call);
	const input = { candidateId: candidate.id };
	const evidence = await json<{ candidate: Candidate; gitPatch: string; kbChanges: unknown[] }>(await call('operator', 'GET', `${path}/review`));
	expect(evidence.candidate).toEqual(candidate);
	expect(evidence.gitPatch).toContain('+reviewed Git change');
	expect(evidence.kbChanges).toEqual([{ slug: 'notes' }]);
	await json(await call('operator', 'POST', `${path}/approve`, input));
	kb.loseAck = loss;
	const error = await json<{ error: string }>(await call('operator', 'POST', `${path}/merge`, input), 502);
	if (loss !== 'final task save') expect(error.error).toContain('retry the same candidate');

	const reopen = open();
	const { task: persisted } = await json<{ task: Task }>(await reopen('operator', 'GET', path));
	const pending = loss !== 'final task save';
	expect(persisted.status).toBe(pending ? 'merging' : 'merged');
	expect(persisted.merge).toMatchObject({ candidateId: candidate.id, gitReceipt: candidate.git });
	expect(persisted.merge?.kbReceipt).toBe(pending ? undefined : candidate.kb);
	expect(git(cwd, 'rev-parse', target)).toBe(candidate.git);
	expect(git(cwd, 'rev-parse', 'HEAD')).toBe(pending ? base : candidate.git);
	expect(kb.main).toBe(loss === 'Git receipt save' ? kbBase : candidate.kb);
	expect(kb.mergeWrites).toBe(loss === 'Git receipt save' ? 0 : 1);
	const receiptRef = `refs/cospace/tasks/${task.id}/receipt`;
	const receipt = git(cwd, 'rev-parse', receiptRef);
	expect(JSON.parse(git(cwd, 'cat-file', 'blob', receipt))).toEqual({ target, base, candidate: candidate.git });

	const { task: merged } = await json<{ task: Task }>(await reopen('operator', 'POST', `${path}/merge`, input));
	expect(merged).toMatchObject({ status: 'merged', merge: { ...input, gitReceipt: candidate.git, kbReceipt: candidate.kb } });
	expect(merged.merge?.finishedAt).toEqual(expect.any(String));
	expect(git(cwd, 'rev-parse', 'HEAD')).toBe(candidate.git);
	expect(readFileSync(join(cwd, 'file.txt'), 'utf8')).toBe('reviewed Git change\n');
	expect(git(cwd, 'rev-parse', receiptRef)).toBe(receipt);
	expect(kb.main).toBe(candidate.kb);
	expect(kb.mergeWrites).toBe(1);
	const attempts = loss === 'KB merge' ? 2 : 1;
	expect(kb.mergeRequests).toBe(attempts);
	const replay = await json<{ task: Task }>(await open()('operator', 'POST', `${path}/merge`, input));
	expect(replay.task).toEqual(merged);
	expect(kb.mergeRequests).toBe(attempts);
});

test('anonymous and manager callers cannot approve; operator merge still requires exact approval', async () => {
	const { cwd, base, kb, open } = fixture();
	const call = open();
	const { task, path, candidate } = await proposal(call);
	const input = { candidateId: candidate.id };
	for (const action of ['approve', 'merge']) {
		await json(await call('anonymous', 'POST', `${path}/${action}`, input), 401);
		await json(await call('manager', 'POST', `${path}/${action}`, input), 404);
	}
	const blocked = await json<{ error: string }>(await call('operator', 'POST', `${path}/merge`, input), 409);
	expect(blocked.error).toContain('Operator approval');
	const { task: unchanged } = await json<{ task: Task }>(await call('operator', 'GET', path));
	expect(unchanged).toMatchObject({ version: task.version, status: 'proposed', candidate });
	expect(unchanged.approval).toBeUndefined();
	expect(unchanged.merge).toBeUndefined();
	expect(git(cwd, 'rev-parse', target)).toBe(base);
	expect(kb.mergeRequests).toBe(0);
});

test('a task branch moving after intent invalidates approval without stranding a merge', async () => {
	const { cwd, base, kb, open } = fixture();
	const call = open();
	const { candidate, path, worktree } = await proposal(call);
	const input = { candidateId: candidate.id };
	await json(await call('operator', 'POST', `${path}/approve`, input));
	kb.onIntent = () => { commit(worktree, 'not reviewed'); };
	const error = await json<{ error: string }>(await call('operator', 'POST', `${path}/merge`, input), 409);
	expect(error.error).toContain('review and approve again');
	const { task } = await json<{ task: Task }>(await open()('operator', 'GET', path));
	expect(task.status).toBe('proposed');
	expect(task.approval).toBeUndefined();
	expect(git(cwd, 'rev-parse', target)).toBe(base);
	expect(kb.mergeRequests).toBe(0);
	const { task: replacement } = await json<{ task: Task }>(await call('manager', 'POST', `${path}/propose`, {
		expectedVersion: task.version, summary: 'Updated candidate',
	}));
	expect(replacement.candidate?.id).not.toBe(candidate.id);
});

test.each(['Git', 'KB'] as const)('rejects approval of stale %s evidence, even before a replacement is proposed', async changed => {
	const { cwd, base, kb, open } = fixture();
	const call = open();
	const { task, worktree, path, candidate } = await proposal(call);
	const approve = (candidateId: string) => call('operator', 'POST', `${path}/approve`, { candidateId });
	await json(await call('operator', 'GET', `${path}/review`));
	if (changed === 'Git') commit(worktree, 'unreviewed follow-up');
	else await json(await call('manager', 'PUT', `${path}/pages/notes`, {
		title: 'Notes', body: 'Unreviewed follow-up', expectedRevision: candidate.kb,
	}));
	const stale = await json<{ error: string }>(await approve(candidate.id), 409);
	expect(stale.error).toMatch(changed === 'Git' ? /exact task head/ : /KB main or task branch has advanced/);
	const { task: unchanged } = await json<{ task: Task }>(await call('operator', 'GET', path));
	expect(unchanged).toMatchObject({ version: task.version, status: 'proposed', candidate });
	expect(unchanged.approval).toBeUndefined();

	const { task: replacement } = await json<{ task: Task }>(await call('manager', 'POST', `${path}/propose`, {
		expectedVersion: task.version, summary: 'Ready for review',
	}));
	if (!replacement.candidate) throw new Error('Missing replacement candidate');
	expect(replacement.candidate.id).not.toBe(candidate.id);
	const superseded = await json<{ error: string }>(await approve(candidate.id), 409);
	expect(superseded.error).toContain('current proposal');
	const { task: approved } = await json<{ task: Task }>(await approve(replacement.candidate.id));
	expect(approved).toMatchObject({ version: replacement.version + 1, status: 'approved', approval: { candidateId: replacement.candidate.id } });
	expect(git(cwd, 'rev-parse', target)).toBe(base);
	expect(kb.main).toBe(kbBase);
	expect(kb.mergeRequests).toBe(0);
});
