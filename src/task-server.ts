import { createHash } from 'node:crypto';
import { TaskGit } from './task-git';
import { capabilityDraft, capabilityStore, inspectCopack, inspectorDigest, verifyDraft } from './capabilities';
import { authorityStore, delegatedActor, localHuman, managerActor, matchesBearer, permits, taskIdPattern,
	type Action, type Actor, type Decision } from './task-authority';

const slug = /^[a-z][a-z0-9-]{0,63}$/;
const recordLimit = 384 * 1024;
const mergeReserve = 2048;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
class Fault extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}
const conflict = (message: string): never => { throw new Fault(409, message); };

type Candidate = { id: string; summary: string; gitBase: string; git: string; kbBase: string; kb: string; authorization?: Decision };
type Checkpoint = { summary: string; nextAction: string; blockers: string[]; evidence: string[]; createdAt: string };
type Review = { candidateId: string; verdict: string; findings: string[]; createdAt: string; authorization?: Decision };
type Task = {
	id: string; version: number; status: 'provisioning' | 'active' | 'proposed' | 'approved' | 'merging' | 'merged';
	title: string; goal: string; acceptanceCriteria: string[]; creation: string; gitBase: string; kbBase: string;
	createdAt: string; updatedAt: string; checkpoints: Checkpoint[]; candidates: Candidate[]; reviews: Review[];
	candidate?: Candidate; approval?: { candidateId: string; approvedAt: string; authorization?: Decision };
	merge?: { candidateId: string; startedAt: string; gitReceipt?: string; kbReceipt?: string; finishedAt?: string;
		authorization?: Decision; resumedBy?: Decision };
	patch?: { commit: string; path: string; fingerprint: string; authorization: Decision };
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

export function taskHandlers(git: TaskGit, kb: KBCall, managerToken: string, capability?: { directory: string; workspace: string },
	delegation?: { agentToken: string; workflowRoot?: string }) {
	const authority = authorityStore(capability?.directory);
	const authorize = (actor: Actor, action: Action, taskId?: string, candidateId?: string): Decision => {
		const { policy, policyId } = authority.read();
		if (!permits(policy, actor, action, taskId)) {
			console.warn(JSON.stringify({ actor, action, policyId, decision: 'deny', taskId, candidateId }));
			throw new Fault(403, 'Denied by the current space authority policy');
		}
		return { actor, action, policyId, decision: 'allow' };
	};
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
	const patch = async (task: Task, input: Input, authorization: Decision) => {
		const path = text(input, 'path', 160), before = text(input, 'before', 32000), after = input.after;
		if (typeof after !== 'string' || after.length > 32000 || after.includes('\0')) throw new Fault(400, 'Invalid after');
		if (!authority.read().policy.pilot?.paths.includes(path)) throw new Fault(403, 'Path is outside the pilot enrollment');
		const fingerprint = hash([path, before, after]);
		if (task.status !== 'active') conflict('Patching requires an active task');
		if (task.patch && (task.patch.fingerprint !== fingerprint || task.patch.authorization.actor !== authorization.actor)) {
			conflict('A pilot task accepts one patch commit; retry only the same patch');
		}
		gitCheck(() => git.checkMain(task.gitBase));
		if (gitCheck(() => git.main()) !== task.gitBase || await mainKB() !== task.kbBase) conflict('Task base has advanced');
		const commit = await git.patchFile(task.id, task.gitBase, path, before, after).catch(error => conflict(error.message));
		if (task.patch && task.patch.commit !== commit) conflict('Recorded patch commit has changed');
		if (!task.patch) await save(task, { patch: { commit, path, fingerprint, authorization } });
		return { commit };
	};
	const checkIndependentReview = (task: Task, candidate: Candidate, actor: Actor) => {
		if (actor === localHuman) return;
		const { policy } = authority.read();
		const patch = task.patch;
		if (!patch || patch.commit !== candidate.git || patch.authorization.actor !== policy.pilot?.builder ||
			!policy.pilot.paths.includes(patch.path) || candidate.kb !== candidate.kbBase ||
			!candidate.authorization || candidate.authorization.actor === actor || patch.authorization.actor === actor) {
			return conflict('Autonomous integration requires an in-scope patch commit proposed by a different identity, with no KB changes');
		}
		const independent = new Map<Actor, Review>();
		for (const review of task.reviews) {
			const reviewer = review.authorization?.actor;
			if (review.candidateId === candidate.id && reviewer && reviewer !== actor && reviewer !== candidate.authorization.actor &&
				reviewer !== patch.authorization.actor && reviewer !== task.approval?.authorization?.actor &&
				permits(policy, reviewer, 'review', task.id)) independent.set(reviewer, review);
		}
		if (!independent.size || [...independent.values()].some(review => review.verdict !== 'pass' || !review.findings.length)) {
			conflict('Autonomous integration requires an independent passing review of this exact candidate');
		}
		gitCheck(() => git.checkPatchTarget(patch.path));
	};
	const activate = async (task: Task, candidate: Candidate, authorization: Decision) => {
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
		const provenance = { taskId: task.id, candidateId: candidate.id, git: candidate.git, kb: candidate.kb,
			descriptorSha256, implementationSha256: implementation, authorization };
		return { activation: registry.activate(provenance) };
	};
	const mutate = async (task: Task, action: string, input: Input, actor: Actor) => {
		const authorization = action === 'propose' || action === 'review'
			? authorize(actor, action, task.id, action === 'review' ? text(input, 'candidateId', 200) : undefined) : undefined;
		const expected = version(input);
		const operation = `${action}:${expected}${actor === managerActor ? '' : `:${actor}`}`;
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
			const candidate = { ...fields, id: hash([task.id, fields]), authorization };
			await checkCandidate(task, candidate);
			next = { candidate, status: 'proposed', candidates: [...task.candidates.filter(c => c.id !== candidate.id), candidate] };
		} else {
			const candidate = requireCandidate(task, text(input, 'candidateId', 200));
			await checkCandidate(task, candidate);
			const review = { candidateId: candidate.id, verdict: text(input, 'verdict', 100), findings: strings(input, 'findings'), createdAt: now(), authorization };
			next = { reviews: [...task.reviews, review] };
		}
		return taskView(await save(task, { ...next, operations }));
	};
	const integrate = async (task: Task, candidate: Candidate, authorization: Decision) => {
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
			task = await save(task, { status: 'merging', merge: { candidateId: candidate.id, startedAt: now(), authorization } });
		}
		if (task.status !== 'merging' || task.merge?.candidateId !== candidate.id) return conflict('No matching merge intent');
		const lastAuthority = task.merge.resumedBy ?? task.merge.authorization;
		if (lastAuthority?.actor !== authorization.actor || lastAuthority.policyId !== authorization.policyId) {
			task = await save(task, { merge: { ...task.merge, resumedBy: authorization } });
		}
		const merge = task.merge!;
		try { await git.merge(task.id, candidate.gitBase, candidate.git); }
		catch (error) {
			let untouched = false;
			try {
				untouched = !merge.gitReceipt && !git.hasReceipt(task.id, candidate.gitBase, candidate.git) && git.main() === candidate.gitBase;
			} catch { /* An uncertain Git outcome must stay pending. */ }
			if (untouched) {
				await save(task, { status: 'proposed', approval: undefined, merge: undefined });
				return conflict(`Git merge did not start; review and approve again: ${error instanceof Error ? error.message : 'Git update failed'}`);
			}
			return conflict(`Merge remains pending; inspect status and retry the same candidate: ${error instanceof Error ? error.message : 'Git update failed'}`);
		}
		try {
			if (!merge.gitReceipt) task = await save(task, { merge: { ...merge, gitReceipt: candidate.git } });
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
	const route = async (request: Request, actor: Actor, delegated: boolean): Promise<unknown> => {
		const operator = actor === localHuman;
		const url = new URL(request.url), method = request.method;
		if (url.pathname === '/authority' && operator) {
			const current = authority.read();
			if (method === 'GET') return current;
			if (method === 'POST' && capability) {
				const input = await body(request, ['expectedPolicyId', 'policy']);
				const next = (() => {
					try { return authority.proposal(input.policy); }
					catch (error) { throw new Fault(400, (error as Error).message); }
				})();
				const decision = authorize(actor, 'changePolicy', undefined, next.policyId);
				if (text(input, 'expectedPolicyId', 64) !== current.policyId) conflict('Authority policy has changed');
				if (next.policyId === current.policyId) return current;
				if (next.policy.pilot && JSON.stringify(next.policy.pilot) !== JSON.stringify(current.policy.pilot)) {
					const task = await get(next.policy.pilot.taskId);
					if (task.status !== 'active' || task.patch || task.candidates.length) conflict('Enroll a fresh active task with a provisioned worktree');
					gitCheck(() => {
						git.checkMain(task.gitBase);
						if (git.main() !== task.gitBase || git.head(task.id) !== task.gitBase) conflict('Pilot task must start at the current Git base');
						for (const path of next.policy.pilot!.paths) git.checkPatchTarget(path, task.gitBase);
					});
					if (await mainKB() !== task.kbBase || await branchKB(task.id) !== task.kbBase) conflict('Pilot task must start at the current KB base');
				}
				return authority.apply(next, decision);
			}
		}
		if (registry && capability && !delegated) {
			if (url.pathname === '/capabilities' && method === 'GET') return { authoring: true, copackInspect: activeCapability()?.id ?? null };
			if (url.pathname === '/capabilities/disable' && operator && method === 'POST') {
				authorize(actor, 'activate');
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
		if (!id && action === undefined && !delegated) {
			if (method === 'POST' && !operator) return { task: await create(await body(request, ['requestKey', 'title', 'goal', 'acceptanceCriteria'])) };
			if (method === 'GET') {
				const tasks = (await list()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
				return { tasks: (operator ? tasks : tasks.slice(0, 50)).map(({ id, version, status, title, updatedAt }) => ({ id, version, status, title, updatedAt })) };
			}
		}
		if (!id || !taskIdPattern.test(id)) throw new Fault(404, 'Task not found');
		const { policy } = authority.read();
		if (delegated && method === 'GET' && action === 'pilot-access' && page === undefined) {
			return {
				patch: permits(policy, actor, 'patch', id), review: permits(policy, actor, 'review', id) && policy.pilot?.taskId === id,
				approve: permits(policy, actor, 'approve', id), merge: permits(policy, actor, 'merge', id),
			};
		}
		if (delegated && policy.pilot?.taskId !== id) throw new Fault(403, 'Task is outside the pilot enrollment');
		const task = await get(id);
		if (!delegated && action === undefined && method === 'GET') return { task: operator ? view(task) : taskView(task) };
		if (operator && page === undefined && action === 'review' && method === 'GET' && task.candidate) {
			authorize(actor, 'review', id, task.candidate.id);
			return evidence(task, task.candidate);
		}
		if (page === undefined && method === 'POST') {
			if ((operator || delegated) && (action === 'approve' || action === 'merge' || action === 'activate')) {
				const candidateId = text(await body(request, ['candidateId']), 'candidateId', 200);
				const authorization = authorize(actor, action, id, candidateId);
				const candidate = requireCandidate(task, candidateId);
				if (action === 'activate') return activate(task, candidate, authorization);
				if (action === 'merge') {
					if (task.status !== 'merged') checkIndependentReview(task, candidate, actor);
					return { task: await integrate(task, candidate, authorization) };
				}
				checkIndependentReview(task, candidate, actor);
				if (task.approval?.candidateId === candidate.id) return { task: view(task) };
				if (task.status !== 'proposed') conflict('Only a proposed task can be approved');
				await evidence(task, candidate);
				return { task: view(await save(task, { status: 'approved', approval: { candidateId: candidate.id, approvedAt: now(), authorization } })) };
			}
			if (delegated && action === 'patch') return patch(task, await body(request, ['path', 'before', 'after']), authorize(actor, 'patch', id));
			if (!operator && action === 'candidate-evidence') {
				const candidateId = text(await body(request, ['candidateId']), 'candidateId', 200);
				if (!permits(policy, actor, 'approve', id) && !permits(policy, actor, 'merge', id)) authorize(actor, 'review', id, candidateId);
				const candidate = requireCandidate(task, candidateId);
				return { ...await evidence(task, candidate), version: task.version };
			}
			const fields = action === 'propose' ? ['summary'] : action === 'review' ? ['candidateId', 'verdict', 'findings'] : undefined;
			if (fields && action && !operator) return { task: await mutate(task, action, await body(request, ['expectedVersion', ...fields]), actor) };
		}
		if (!operator && !delegated) {
			if (page === undefined && method === 'POST') {
				if (action === 'capability-draft') return draft(task, await body(request, ['expectedVersion', 'rationale']));
				if (action === 'docs-edit' && policy.pilot?.taskId !== id) return editDocumentation(task, await body(request, ['path', 'before', 'after']));
				if (action === 'checkpoint') return { task: await mutate(task, action,
					await body(request, ['expectedVersion', 'summary', 'nextAction', 'blockers', 'evidence']), actor) };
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
	const handle = async (request: Request, operator: boolean) => {
		if (request.method === 'GET' && new URL(request.url).pathname === '/health') return Response.json({ status: 'ok' });
		const delegated = !operator && request.headers.has('x-cospace-actor');
		const actor = operator ? localHuman : delegated ? delegatedActor(request, delegation)
			: matchesBearer(request.headers.get('authorization'), managerToken) ? managerActor : undefined;
		if (!actor) return Response.json({ error: 'Unauthorized' }, { status: 401 });
		try { return Response.json(await serial(() => route(request, actor, delegated))); }
		catch (error) {
			if (!(error instanceof Fault)) console.error('Task controller:', error);
			return Response.json({ error: error instanceof Fault ? error.message : 'Task operation failed' }, { status: error instanceof Fault ? error.status : 500 });
		}
	};
	return { manager: (r: Request) => handle(r, false), operator: (r: Request) => handle(r, true) };
}

if (import.meta.main) {
	const { TASK_WORKSPACE, TASK_CAPABILITY_DIR, TERMINUS_KB_URL, KB_TASK_TOKEN, MAS_TASK_TOKEN, MAS_TASK_AGENT_TOKEN } = Bun.env;
	if (!TASK_WORKSPACE || !TERMINUS_KB_URL || !KB_TASK_TOKEN || !MAS_TASK_TOKEN || KB_TASK_TOKEN === MAS_TASK_TOKEN) {
		throw new Error('Task controller requires a workspace, KB URL and distinct KB and MAS tokens');
	}
	const handlers = taskHandlers(new TaskGit(TASK_WORKSPACE), kbClient(TERMINUS_KB_URL, KB_TASK_TOKEN), MAS_TASK_TOKEN,
		TASK_CAPABILITY_DIR ? { directory: TASK_CAPABILITY_DIR, workspace: TASK_WORKSPACE } : undefined,
		MAS_TASK_AGENT_TOKEN ? { agentToken: MAS_TASK_AGENT_TOKEN, workflowRoot: KB_TASK_TOKEN } : undefined);
	Bun.serve({ hostname: '127.0.0.1', port: 3201, fetch: handlers.operator, maxRequestBodySize: 128 * 1024, idleTimeout: 60 });
	Bun.serve({ hostname: '0.0.0.0', port: 3200, fetch: handlers.manager, maxRequestBodySize: 256 * 1024, idleTimeout: 60 });
}
