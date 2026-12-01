import { createHash, timingSafeEqual } from 'node:crypto';
import { TaskGit } from './task-git';
import { capabilityDraft, capabilityStore, inspectCopack, inspectorDigest, verifyDraft } from './capabilities';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const slug = /^[a-z][a-z0-9-]{0,63}$/;
const recordLimit = 384 * 1024;
const mergeReserve = 2048;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
class Fault extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}
const conflict = (message: string): never => { throw new Fault(409, message); };

type Candidate = { id: string; summary: string; gitBase: string; git: string; kbBase: string; kb: string };
type Checkpoint = { summary: string; nextAction: string; blockers: string[]; evidence: string[]; createdAt: string };
type Review = { candidateId: string; verdict: string; findings: string[]; createdAt: string };
type Task = {
	id: string; version: number; status: 'provisioning' | 'active' | 'proposed' | 'approved' | 'merging' | 'merged';
	title: string; goal: string; acceptanceCriteria: string[]; creation: string; gitBase: string; kbBase: string;
	createdAt: string; updatedAt: string; checkpoints: Checkpoint[]; candidates: Candidate[]; reviews: Review[];
	candidate?: Candidate; approval?: { candidateId: string; approvedAt: string };
	merge?: { candidateId: string; startedAt: string; gitReceipt?: string; kbReceipt?: string; finishedAt?: string };
	operations: Record<string, string>;
};
type KBCall = <T>(path: string, method?: string, input?: unknown) => Promise<T>;
type Revision = { revision: string };
type Input = Record<string, unknown>;
const now = () => new Date().toISOString();
const text = (input: Input, key: string, max: number) => {
	const value = input[key];
	if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max) throw new Fault(400, `Invalid ${key}`);
	return value;
};
const strings = (input: Input, key: string, optional = false): string[] => {
	const values = input[key];
	if (values === undefined && optional) return [];
	if (!Array.isArray(values) || values.length > 32) throw new Fault(400, `Invalid ${key}`);
	return values.map(value => text({ [key]: value }, key, 2000));
};
const version = (input: Input) => {
	const value = input.expectedVersion;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Fault(400, 'Invalid expectedVersion');
	return value;
};
async function body(request: Request, allowed: string[]): Promise<Input> {
	const data = await request.json().catch(() => null);
	if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !allowed.includes(key))) {
		throw new Fault(400, 'Invalid request body');
	}
	return data as Input;
}

export function kbClient(base: string, token: string): KBCall {
	return async <T>(path: string, method = 'GET', input?: unknown): Promise<T> => {
		const response = await fetch(new URL(path, base), { method, redirect: 'error', signal: AbortSignal.timeout(8000),
			headers: { authorization: `Bearer ${token}`, ...(input !== undefined && { 'content-type': 'application/json' }) },
			body: input === undefined ? undefined : JSON.stringify(input) }).catch(() => { throw new Fault(502, 'Knowledge base unavailable'); });
		const result = await response.json().catch(() => null);
		if (response.ok && result !== null) return result as T;
		const message = result && typeof result === 'object' && 'error' in result ? result.error : undefined;
		throw new Fault([400, 404, 409, 413].includes(response.status) ? response.status : 502,
			typeof message === 'string' && response.status < 500 ? message : 'Knowledge base request failed');
	};
}

export function taskHandlers(git: TaskGit, kb: KBCall, managerToken: string, capability?: { directory: string; workspace: string }) {
	const registry = capability && capabilityStore(capability.directory);
	const implementation = registry && inspectorDigest();
	const activeCapability = () => {
		const active = registry?.read();
		return active?.implementationSha256 === implementation ? active : undefined;
	};
	const get = (id: string) => kb<{ task: Task }>(`/tasks/${id}`).then(result => result.task);
	const list = () => kb<{ tasks: Task[] }>('/tasks').then(result => result.tasks);
	const mainKB = () => kb<Revision>('/tasks/base').then(r => r.revision);
	const branchKB = (id: string) => kb<Revision>(`/tasks/${id}/branch`).then(r => r.revision);
	const save = async (task: Task, next: Partial<Task>, create = false) => {
		const updated = { ...task, ...next, version: create ? 0 : task.version + 1, updatedAt: now() };
		const limit = ['merging', 'merged'].includes(updated.status) ? recordLimit : recordLimit - mergeReserve;
		if (Buffer.byteLength(JSON.stringify(updated)) > limit) throw new Fault(413, 'Task history exceeds the supported size');
		return (await kb<{ task: Task }>(`/tasks/${task.id}`, 'PUT', { task: updated, expectedVersion: create ? null : task.version })).task;
	};
	const view = (task: Task, worktree?: string) => {
		const { operations: _, creation: __, ...rest } = task;
		return { ...rest, latestCheckpoint: task.checkpoints.at(-1), latestReview: task.reviews.at(-1), ...(worktree && { worktree }) };
	};
	const taskView = (task: Task) => view(task, task.status === 'provisioning' || task.status === 'merged' ? undefined : git.worktree(task.id));
	const gitCheck = <T>(fn: () => T): T => {
		try { return fn(); } catch (error) { return conflict(error instanceof Error ? error.message : 'Git verification failed'); }
	};
	const create = async (input: Input) => {
		const key = text(input, 'requestKey', 200);
		const fields = { title: text(input, 'title', 300), goal: text(input, 'goal', 8000), acceptanceCriteria: strings(input, 'acceptanceCriteria') };
		if (!fields.acceptanceCriteria.length) throw new Fault(400, 'Supply at least one acceptance criterion');
		const raw = hash(['genesis-task', key]);
		const id = `${raw.slice(0, 8)}-${raw.slice(8, 12)}-4${raw.slice(13, 16)}-8${raw.slice(17, 20)}-${raw.slice(20, 32)}`;
		const creation = hash(fields);
		let task = await get(id).catch(error => { if (error instanceof Fault && error.status === 404) return undefined; throw error; });
		if (!task) {
			const gitBase = gitCheck(() => { const base = git.main(); git.checkMain(base); return base; });
			const kbBase = await mainKB();
			task = await save({ id, version: 0, creation, ...fields, gitBase, kbBase, status: 'provisioning', checkpoints: [],
				candidates: [], reviews: [], operations: {}, createdAt: now(), updatedAt: now() }, {}, true);
		}
		if (task.creation !== creation) conflict('Request key already belongs to a different task');
		if (task.status === 'provisioning') {
			await git.create(id, task.gitBase).catch(error => conflict(error.message));
			await kb(`/tasks/${id}/branch`, 'PUT', { base: task.kbBase });
			task = await save(task, { status: 'active' });
		}
		return taskView(task);
	};
	const requireCandidate = (task: Task, id: string): Candidate => {
		const candidate = task.candidate;
		if (!candidate || candidate.id !== id) return conflict('Candidate does not match the current proposal');
		return candidate;
	};
	const checkCandidate = async (task: Task, candidate: Candidate) => {
		gitCheck(() => {
			git.checkMain(candidate.gitBase);
			if (git.main() !== candidate.gitBase) conflict('Git target has advanced');
			git.verify(task.id, candidate.gitBase, candidate.git);
		});
		if (await mainKB() !== candidate.kbBase || await branchKB(task.id) !== candidate.kb) conflict('KB main or task branch has advanced');
	};
	const evidence = async (task: Task, candidate: Candidate) => {
		await checkCandidate(task, candidate);
		const query = new URLSearchParams({ base: candidate.kbBase, candidate: candidate.kb });
		const gitPatch = gitCheck(() => git.diff(candidate.gitBase, candidate.git));
		const { changes } = await kb<{ changes: unknown[] }>(`/tasks/${task.id}/diff?${query}`);
		await checkCandidate(task, candidate);
		return { candidate, gitPatch, kbChanges: changes, reviews: task.reviews.filter(r => r.candidateId === candidate.id) };
	};
	const draft = async (task: Task, input: Input) => {
		if (!implementation) throw new Fault(404, 'Capability authoring unavailable');
		const expected = version(input), rationale = text(input, 'rationale', 400).trim();
		let bytes: string;
		try { bytes = capabilityDraft(implementation, rationale); }
		catch { throw new Fault(400, 'Invalid capability rationale'); }
		const operation = `capability-draft:${expected}`, fingerprint = hash(bytes);
		if (task.operations[operation] === fingerprint) {
			const commit = gitCheck(() => {
				const head = git.head(task.id);
				if (git.capabilityChange(task.gitBase, head).bytes !== bytes) conflict('Draft commit has changed');
				return head;
			});
			return { task: taskView(task), commit };
		}
		if (expected !== task.version || task.status !== 'active') conflict('Capability drafting requires the current version of an active task');
		if (await branchKB(task.id) !== task.kbBase) conflict('A capability task cannot also edit the KB');
		gitCheck(() => git.checkMain(task.gitBase));
		if (gitCheck(() => git.main()) !== task.gitBase || await mainKB() !== task.kbBase) conflict('Task base has advanced');
		const commit = await git.draftCapability(task.id, task.gitBase, bytes).catch(error => conflict(error.message));
		return { task: taskView(await save(task, { operations: { ...task.operations, [operation]: fingerprint } })), commit };
	};
	const editDocumentation = async (task: Task, input: Input) => {
		const path = text(input, 'path', 100), before = text(input, 'before', 32000), after = input.after;
		if (typeof after !== 'string' || after.length > 32000 || after.includes('\0')) throw new Fault(400, 'Invalid after');
		if (task.status !== 'active') conflict('Documentation editing requires an active task');
		gitCheck(() => git.checkMain(task.gitBase));
		if (gitCheck(() => git.main()) !== task.gitBase || await mainKB() !== task.kbBase) conflict('Task base has advanced');
		const commit = await git.editDocumentation(task.id, task.gitBase, path, before, after).catch(error => conflict(error.message));
		return { commit };
	};
	const activate = async (task: Task, candidate: Candidate) => {
		if (!registry || !implementation) throw new Fault(404, 'Capability activation unavailable');
		if (task.status !== 'merged' || task.approval?.candidateId !== candidate.id || task.merge?.candidateId !== candidate.id ||
			!task.merge.finishedAt || task.merge.gitReceipt !== candidate.git || task.merge.kbReceipt !== candidate.kb || candidate.kb !== candidate.kbBase) {
			conflict('Activation requires a fully merged, exact capability-only candidate');
		}
		const query = new URLSearchParams({ base: candidate.kbBase, candidate: candidate.kb });
		if ((await kb<Revision>(`/tasks/${task.id}/merge?${query}`)).revision !== candidate.kb) conflict('KB receipt does not match the candidate');
		const descriptorSha256 = gitCheck(() => {
			if (!git.hasReceipt(task.id, candidate.gitBase, candidate.git)) throw new Error('Git receipt is missing');
			return verifyDraft(git.landedCapability(candidate.gitBase, candidate.git), implementation);
		});
		return { activation: registry.activate({ taskId: task.id, candidateId: candidate.id, git: candidate.git, kb: candidate.kb,
			descriptorSha256, implementationSha256: implementation }) };
	};
	const mutate = async (task: Task, action: string, input: Input) => {
		const expected = version(input);
		const operation = `${action}:${expected}`;
		const fingerprint = hash(Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b))));
		if (task.operations[operation] === fingerprint) return taskView(task);
		if (expected !== task.version) conflict(`Task changed; expected version ${expected}, current ${task.version}`);
		if (!['active', 'proposed'].includes(task.status)) conflict('Task is not open for agent changes');
		const operations = { ...task.operations, [operation]: fingerprint };
		let next: Partial<Task>;
		if (action === 'checkpoint') {
			const checkpoint = { summary: text(input, 'summary', 8000), nextAction: text(input, 'nextAction', 8000),
				blockers: strings(input, 'blockers', true), evidence: strings(input, 'evidence', true), createdAt: now() };
			next = { checkpoints: [...task.checkpoints, checkpoint] };
		} else if (action === 'propose') {
			const fields = { summary: text(input, 'summary', 8000), gitBase: task.gitBase, git: gitCheck(() => git.head(task.id)), kbBase: task.kbBase, kb: await branchKB(task.id) };
			if (fields.git === fields.gitBase && fields.kb === fields.kbBase) conflict('There are no committed Git or KB changes to review');
			const candidate = { ...fields, id: hash([task.id, fields]) };
			await checkCandidate(task, candidate);
			next = { candidate, status: 'proposed', candidates: task.candidates.some(c => c.id === candidate.id) ? task.candidates : [...task.candidates, candidate] };
		} else {
			const candidate = requireCandidate(task, text(input, 'candidateId', 200));
			await checkCandidate(task, candidate);
			const review = { candidateId: candidate.id, verdict: text(input, 'verdict', 100), findings: strings(input, 'findings'), createdAt: now() };
			next = { reviews: [...task.reviews, review] };
		}
		return taskView(await save(task, { ...next, operations }));
	};
	const integrate = async (task: Task, candidate: Candidate) => {
		if (task.approval?.candidateId !== candidate.id) conflict('Operator approval of this exact candidate is required');
		if (task.status === 'merged') return view(task);
		if ((await list()).some(t => t.id !== task.id && t.status === 'merging')) conflict('Another task is mid-merge; reconcile it first');
		if (task.status === 'approved') {
			try { await checkCandidate(task, candidate); }
			catch (error) {
				if (error instanceof Fault && error.status === 409) {
					await save(task, { status: 'proposed', approval: undefined });
					return conflict(`Approval invalidated; review and approve again: ${error.message}`);
				}
				throw error;
			}
			task = await save(task, { status: 'merging', merge: { candidateId: candidate.id, startedAt: now() } });
		}
		if (task.status !== 'merging' || task.merge?.candidateId !== candidate.id) return conflict('No matching merge intent');
		try { await git.merge(task.id, candidate.gitBase, candidate.git); }
		catch (error) {
			let untouched = false;
			try {
				untouched = !task.merge.gitReceipt && !git.hasReceipt(task.id, candidate.gitBase, candidate.git) && git.main() === candidate.gitBase;
			} catch { /* An uncertain Git outcome must stay pending. */ }
			if (untouched) {
				await save(task, { status: 'proposed', approval: undefined, merge: undefined });
				return conflict(`Git merge did not start; review and approve again: ${error instanceof Error ? error.message : 'Git update failed'}`);
			}
			return conflict(`Merge remains pending; inspect status and retry the same candidate: ${error instanceof Error ? error.message : 'Git update failed'}`);
		}
		try {
			if (!task.merge.gitReceipt) task = await save(task, { merge: { ...task.merge, gitReceipt: candidate.git } });
			const revision = await kb<Revision>(`/tasks/${task.id}/merge`, 'POST', { base: candidate.kbBase, candidate: candidate.kb });
			if (revision.revision !== candidate.kb) throw new Error('KB merge returned a different revision');
			if (!task.merge!.kbReceipt) task = await save(task, { merge: { ...task.merge!, kbReceipt: revision.revision } });
			git.promote(candidate.gitBase, candidate.git);
			return view(await save(task, { status: 'merged', merge: { ...task.merge!, finishedAt: now() } }));
		} catch (error) {
			throw new Fault(error instanceof Fault ? error.status : 409,
				`Merge remains pending; inspect status and retry the same candidate: ${error instanceof Error ? error.message : 'unknown failure'}`);
		}
	};

	// This controller is a single writer. Backend CAS guards updates and receipts let a new process resume.
	let tail = Promise.resolve();
	const serial = <T>(fn: () => Promise<T>) => {
		const result = tail.then(fn);
		tail = result.then(() => {}, () => {});
		return result;
	};
	const route = async (request: Request, operator: boolean): Promise<unknown> => {
		const url = new URL(request.url), method = request.method;
		if (registry && capability) {
			if (url.pathname === '/capabilities' && method === 'GET') return { authoring: true, copackInspect: activeCapability()?.id ?? null };
			if (url.pathname === '/capabilities/disable' && operator && method === 'POST') {
				registry.disable();
				return { copackInspect: null };
			}
			if (url.pathname === '/capabilities/copack-inspect' && !operator && method === 'POST') {
				const { activationId } = await body(request, ['activationId']);
				const active = activeCapability();
				if (!active || activationId !== active.id) conflict('Copack inspector is inactive or its activation changed');
				try { return await inspectCopack(capability.workspace); }
				catch { throw new Fault(422, 'Could not inspect Copack declarations in the registered workspace'); }
			}
		}
		const [, root, id, action, page, extra] = url.pathname.split('/');
		if (root !== 'tasks' || extra !== undefined) throw new Fault(404, 'Not found');
		if (!id && action === undefined) {
			if (method === 'POST' && !operator) return { task: await create(await body(request, ['requestKey', 'title', 'goal', 'acceptanceCriteria'])) };
			if (method === 'GET') {
				const tasks = (await list()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
				return { tasks: (operator ? tasks : tasks.slice(0, 50)).map(({ id, version, status, title, updatedAt }) => ({ id, version, status, title, updatedAt })) };
			}
		}
		if (!id || !uuid.test(id)) throw new Fault(404, 'Task not found');
		const task = await get(id);
		if (action === undefined && method === 'GET') return { task: operator ? view(task) : taskView(task) };
		if (operator && page === undefined) {
			if (action === 'review' && method === 'GET' && task.candidate) return evidence(task, task.candidate);
			if (method === 'POST' && (action === 'approve' || action === 'merge' || action === 'activate')) {
				const candidate = requireCandidate(task, text(await body(request, ['candidateId']), 'candidateId', 200));
				if (action === 'merge') return { task: await integrate(task, candidate) };
				if (action === 'activate') return activate(task, candidate);
				if (task.approval?.candidateId === candidate.id) return { task: view(task) };
				if (task.status !== 'proposed') conflict('Only a proposed task can be approved');
				await evidence(task, candidate);
				return { task: view(await save(task, { status: 'approved', approval: { candidateId: candidate.id, approvedAt: now() } })) };
			}
		} else if (!operator) {
			if (page === undefined && method === 'POST') {
				if (action === 'capability-draft') return draft(task, await body(request, ['expectedVersion', 'rationale']));
				if (action === 'docs-edit') return editDocumentation(task, await body(request, ['path', 'before', 'after']));
				if (action === 'candidate-evidence') {
					const candidate = requireCandidate(task, text(await body(request, ['candidateId']), 'candidateId', 200));
					return { ...await evidence(task, candidate), version: task.version };
				}
				const fields = action === 'checkpoint' ? ['summary', 'nextAction', 'blockers', 'evidence'] : action === 'propose' ? ['summary']
					: action === 'review' ? ['candidateId', 'verdict', 'findings'] : undefined;
				if (fields && action) return { task: await mutate(task, action, await body(request, ['expectedVersion', ...fields])) };
			}
			if (page === undefined && action === 'branch' && method === 'GET') return { revision: await branchKB(id) };
			if (page === undefined && action === 'search' && method === 'GET') return kb(`/tasks/${id}/search?${new URLSearchParams({ q: url.searchParams.get('q') ?? '' })}`);
			if (action === 'pages' && page && slug.test(page)) {
				const path = `/tasks/${id}/pages/${page}`;
				if (method === 'GET') return kb(path);
				if (method === 'PUT') {
					if (!['active', 'proposed'].includes(task.status)) conflict('Task is not open for KB writes');
					const input = await body(request, ['title', 'body', 'expectedRevision']);
					return kb(path, 'PUT', { title: text(input, 'title', 200), body: text(input, 'body', 32000), expectedRevision: text(input, 'expectedRevision', 512) });
				}
			}
		}
		throw new Fault(404, 'Operation not available');
	};
	const expected = Buffer.from(`Bearer ${managerToken}`);
	const handle = async (request: Request, operator: boolean) => {
		if (request.method === 'GET' && new URL(request.url).pathname === '/health') return Response.json({ status: 'ok' });
		if (!operator) {
			const actual = Buffer.from(request.headers.get('authorization') ?? '');
			if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return Response.json({ error: 'Unauthorized' }, { status: 401 });
		}
		try { return Response.json(await serial(() => route(request, operator))); }
		catch (error) {
			if (!(error instanceof Fault)) console.error('Task controller:', error);
			return Response.json({ error: error instanceof Fault ? error.message : 'Task operation failed' }, { status: error instanceof Fault ? error.status : 500 });
		}
	};
	return { manager: (r: Request) => handle(r, false), operator: (r: Request) => handle(r, true) };
}

if (import.meta.main) {
	const { TASK_WORKSPACE, TASK_CAPABILITY_DIR, TERMINUS_KB_URL, KB_TASK_TOKEN, MAS_TASK_TOKEN } = Bun.env;
	if (!TASK_WORKSPACE || !TERMINUS_KB_URL || !KB_TASK_TOKEN || !MAS_TASK_TOKEN || KB_TASK_TOKEN === MAS_TASK_TOKEN) {
		throw new Error('Task controller requires a workspace, KB URL and distinct KB and MAS tokens');
	}
	const handlers = taskHandlers(new TaskGit(TASK_WORKSPACE), kbClient(TERMINUS_KB_URL, KB_TASK_TOKEN), MAS_TASK_TOKEN,
		TASK_CAPABILITY_DIR ? { directory: TASK_CAPABILITY_DIR, workspace: TASK_WORKSPACE } : undefined);
	Bun.serve({ hostname: '127.0.0.1', port: 3201, fetch: handlers.operator, maxRequestBodySize: 128 * 1024, idleTimeout: 60 });
	Bun.serve({ hostname: '0.0.0.0', port: 3200, fetch: handlers.manager, maxRequestBodySize: 256 * 1024, idleTimeout: 60 });
}
