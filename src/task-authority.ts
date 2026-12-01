import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeState } from './state';

export const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const namePattern = /^[a-z][a-z0-9-]{0,63}$/;
export const agentActor = (name: string) => `agent:${name}` as const;
export const localHuman = 'human:local-operator';
export const managerActor = agentActor('manager');
export type Actor = typeof localHuman | `agent:${string}` | `workflow:${string}`;
const actorPattern = /^(?:human:local-operator|(?:agent|workflow):[a-z][a-z0-9-]{0,63})$/;
const actions = ['propose', 'review', 'approve', 'merge', 'activate', 'changePolicy'] as const;
export type Action = typeof actions[number] | 'patch';
type Policy = {
	version: 1;
	mode: 'human-gated' | 'autonomous';
	operators: Actor[];
	permissions: Record<typeof actions[number], Actor[]>;
	pilot?: { taskId: string; builder: `agent:${string}`; paths: string[] };
};
export type Decision = { actor: Actor; action: Action; policyId: string; decision: 'allow' };
const defaultPolicy: Policy = {
	version: 1, mode: 'human-gated', operators: [localHuman],
	permissions: { propose: [managerActor], review: [managerActor, 'agent:candidate-reviewer', localHuman],
		approve: [localHuman], merge: [localHuman], activate: [localHuman], changePolicy: [localHuman] },
};

// Exact file paths only; no pathspecs, dot components or workspace team/config files.
export const patchPath = (path: string) => path.length <= 160 &&
	path.split('/').every(part => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part));

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
		throw new Error('Invalid authority policy fields');
	}
	return value as Record<string, unknown>;
}

function strings(value: unknown, valid: (row: string) => boolean, max: number) {
	if (!Array.isArray(value) || value.length > max || value.some(row => typeof row !== 'string' || !valid(row)) ||
		new Set(value).size !== value.length) throw new Error('Invalid authority policy list');
	return [...value].sort() as string[];
}

function parse(value: unknown): Policy {
	const { version, mode, operators, permissions, pilot } = object(value, ['version', 'mode', 'operators', 'permissions', 'pilot']);
	if (version !== 1 || (mode !== 'human-gated' && mode !== 'autonomous')) throw new Error('Invalid authority policy version or mode');
	const actors = (list: unknown) => strings(list, row => actorPattern.test(row), 16) as Actor[];
	const grants = object(permissions, actions);
	const policy: Policy = { version, mode, operators: actors(operators),
		permissions: Object.fromEntries(actions.map(action => [action, actors(grants[action])])) as Policy['permissions'] };
	if (pilot !== undefined) {
		const { taskId, builder, paths } = object(pilot, ['taskId', 'builder', 'paths']);
		const allowed = strings(paths, patchPath, 16);
		if (typeof taskId !== 'string' || !taskIdPattern.test(taskId) || typeof builder !== 'string' ||
			!builder.startsWith('agent:') || !namePattern.test(builder.slice(6)) || !allowed.length) throw new Error('Invalid task pilot enrollment');
		policy.pilot = { taskId, builder: agentActor(builder.slice(6)), paths: allowed };
	}
	return policy;
}

const digest = (policy: Policy) => createHash('sha256').update(JSON.stringify(policy)).digest('hex');
export function permits(policy: Policy, actor: Actor, action: Action, taskId?: string) {
	if (action === 'patch') return policy.pilot?.taskId === taskId && policy.pilot?.builder === actor;
	if (!policy.permissions[action].includes(actor)) return false;
	if (action === 'changePolicy' || action === 'activate') return actor === localHuman;
	if (action === 'approve' || action === 'merge') {
		return policy.operators.includes(actor) && (actor === localHuman ||
			(policy.mode === 'autonomous' && policy.pilot?.taskId === taskId));
	}
	return true;
}

type PolicyChange = Decision & { candidateId: string; changedAt: string };
type Revision = { policyId: string; policy: Policy; change?: PolicyChange };
export function authorityStore(directory?: string) {
	const initialPolicy = parse(defaultPolicy);
	const initial: Revision = { policyId: digest(initialPolicy), policy: initialPolicy };
	function history(): Revision[] {
		if (!directory) return [initial];
		let raw: string;
		try { raw = readFileSync(join(directory, 'authority.json'), 'utf8'); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [initial];
			throw error;
		}
		const { revisions } = JSON.parse(raw);
		if (!Array.isArray(revisions) || revisions[0]?.policyId !== initial.policyId) throw new Error('Invalid authority history');
		return revisions.map(({ policyId, policy, change }: Revision, index: number) => {
			const parsed = parse(policy);
			if (policyId !== digest(parsed) || (index && (change?.candidateId !== policyId || change.policyId !== revisions[index - 1].policyId))) {
				throw new Error('Invalid stored authority policy');
			}
			return { policyId, policy: parsed, change };
		});
	}
	return {
		read: () => history().at(-1)!,
		proposal(value: unknown) {
			const policy = parse(value);
			return { policy, policyId: digest(policy) };
		},
		apply(next: Revision, decision: Decision) {
			if (!directory) throw new Error('Authority storage unavailable');
			const revisions = history(), current = revisions.at(-1)!;
			if (current.policyId !== decision.policyId) throw new Error('Authority policy has changed');
			// Storage rechecks the permission under the policy in force, not under the proposal.
			if (decision.action !== 'changePolicy' || decision.decision !== 'allow' || !permits(current.policy, decision.actor, 'changePolicy')) {
				throw new Error('Current authority policy denies this change');
			}
			const change = { ...decision, candidateId: next.policyId, changedAt: new Date().toISOString() };
			const applied = { ...next, change };
			writeState(directory, 'authority.json', { revisions: [...revisions, applied] });
			return applied;
		},
	};
}

export function matchesBearer(value: string | null, token: string) {
	const expected = Buffer.from(`Bearer ${token}`), actual = Buffer.from(value ?? '');
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export const workflowToken = (root: string, name: string) =>
	createHmac('sha256', root).update(`cospace/task-workflow/v1/${name}`).digest('hex');

export function delegatedActor(request: Request, credentials?: { agentToken: string; workflowRoot?: string }): Actor | undefined {
	if (!credentials) return undefined;
	const actor = request.headers.get('x-cospace-actor') ?? '';
	if (!actorPattern.test(actor)) return undefined;
	const token = actor.startsWith('agent:') ? credentials.agentToken
		: actor.startsWith('workflow:') && credentials.workflowRoot ? workflowToken(credentials.workflowRoot, actor.slice(9)) : undefined;
	if (token && matchesBearer(request.headers.get('authorization'), token)) return actor as Actor;
}
