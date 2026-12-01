import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorityStore, delegatedActor, localHuman, managerActor, permits, workflowToken, type Actor } from './task-authority';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const taskId = '68a60787-6601-4bd3-844f-1450e62bb32e';
const otherId = '09b2a35e-aab4-4b80-8972-fc17ba320af6';
const operator = 'agent:operator' as Actor;
const policy = (overrides: Record<string, unknown> = {}) => authorityStore().proposal({
	version: 1, mode: 'autonomous', operators: [localHuman, operator],
	permissions: { propose: [managerActor], review: [managerActor, 'agent:reviewer'], approve: [localHuman, operator],
		merge: [localHuman, operator], activate: [localHuman], changePolicy: [localHuman] },
	pilot: { taskId, builder: 'agent:patch-builder', paths: ['README.md'] }, ...overrides,
}).policy;

test('separates roles and limits nonhuman operators to the enrolled autonomous task', () => {
	const autonomous = policy(), gated = policy({ mode: 'human-gated' });
	expect(permits(autonomous, operator, 'approve', taskId)).toBe(true);
	expect(permits(autonomous, operator, 'merge', taskId)).toBe(true);
	expect(permits(autonomous, operator, 'approve', otherId)).toBe(false);
	expect(permits(autonomous, operator, 'activate', taskId)).toBe(false);
	expect(permits(autonomous, operator, 'changePolicy')).toBe(false);
	expect(permits(autonomous, 'agent:patch-builder', 'patch', taskId)).toBe(true);
	expect(permits(autonomous, 'agent:patch-builder', 'patch', otherId)).toBe(false);
	expect(permits(autonomous, operator, 'patch', taskId)).toBe(false);
	expect(permits(gated, operator, 'approve', taskId)).toBe(false);
	expect(permits(gated, localHuman, 'approve', taskId)).toBe(true);
	expect(permits(autonomous, 'workflow:integrator', 'merge', taskId)).toBe(false);
});

test('history evaluates each replacement under the policy already in force', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cospace-authority-'));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const store = authorityStore(dir);
	const initial = store.read();
	expect(initial.policy.mode).toBe('human-gated');
	expect(permits(initial.policy, operator, 'approve', taskId)).toBe(false);
	expect(permits(initial.policy, 'agent:candidate-reviewer', 'review', taskId)).toBe(true);
	expect(permits(initial.policy, 'agent:docs-builder', 'review', taskId)).toBe(false);
	const first = store.proposal(policy());
	const applied = store.apply(first, { actor: localHuman, action: 'changePolicy', policyId: initial.policyId, decision: 'allow' });
	expect(applied.change).toMatchObject({ actor: localHuman, candidateId: first.policyId, policyId: initial.policyId });
	expect(store.read().policyId).toBe(first.policyId);

	// Once the new policy removes its own change authority, the human no longer holds it.
	const locked = store.proposal(policy({ permissions: { ...policy().permissions, changePolicy: [] } }));
	store.apply(locked, { actor: localHuman, action: 'changePolicy', policyId: first.policyId, decision: 'allow' });
	expect(permits(store.read().policy, localHuman, 'changePolicy')).toBe(false);
	expect(() => store.apply(store.proposal(policy()), { actor: localHuman, action: 'changePolicy', policyId: locked.policyId, decision: 'allow' }))
		.toThrow();
	// A candidate or workspace revision is not an input to the policy store.
	const stored = JSON.parse(readFileSync(join(dir, 'authority.json'), 'utf8'));
	expect(stored.revisions.map((revision: { policyId: string }) => revision.policyId))
		.toEqual([initial.policyId, first.policyId, locked.policyId]);
});

test('rejects malformed policies and accepts only named actors with a matching credential', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cospace-authority-'));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const store = authorityStore(dir);
	for (const invalid of [
		() => policy({ mode: 'open' }),
		() => policy({ operators: ['local'] }),
		() => policy({ pilot: { taskId: '../task', builder: 'agent:patch-builder', paths: ['README.md'] } }),
		() => policy({ pilot: { taskId, builder: 'patch-builder', paths: ['README.md'] } }),
		() => policy({ pilot: { taskId, builder: 'agent:patch-builder', paths: ['../README.md'] } }),
		() => policy({ pilot: { taskId, builder: 'agent:patch-builder', paths: ['README.md', 'README.md'] } }),
		() => policy({ extra: true }),
		() => policy({ permissions: { ...policy().permissions, approve: ['agent:operator', 'agent:operator'] } }),
	]) expect(invalid).toThrow();

	const request = (actor: string, token: string) => new Request('http://controller.test/tasks', {
		headers: { 'x-cospace-actor': actor, authorization: `Bearer ${token}` },
	});
	const credentials = { agentToken: 'agent-secret', workflowRoot: 'workflow-root' };
	expect(delegatedActor(request('agent:operator', 'agent-secret'), credentials)).toBe(operator);
	expect(delegatedActor(request('agent:operator', 'manager-secret'), credentials)).toBeUndefined();
	expect(delegatedActor(request('manager', 'agent-secret'), credentials)).toBeUndefined();
	expect(delegatedActor(request('workflow:integrator', workflowToken('workflow-root', 'integrator')), credentials)).toBe('workflow:integrator');
	expect(delegatedActor(request('workflow:integrator', workflowToken('workflow-root', 'other')), credentials)).toBeUndefined();
	expect(delegatedActor(request('agent:operator', 'agent-secret'))).toBeUndefined();
});
