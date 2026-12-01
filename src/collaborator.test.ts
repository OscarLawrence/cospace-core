import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discover } from './manifest';
import { startNode } from './node';
import { composeConfig } from './runtime';
import { digest, init, load, token, writeState, type Space } from './state';

test('collaborators have independently revocable credentials for their space’s published KB only', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'cospace-collaborator-'));
	const servers: { stop(closeActive?: boolean): Promise<void> }[] = [];
	try {
		const nodeId = init(dir);
		const state = load(dir);
		const space = (id: string): Space => ({ id, workspace: `/test/${id}`, kbPassword: token(), token: token(),
			publications: { manager: { kind: 'manager' } } });
		state.spaces = { alpha: space('one'), beta: space('two'), closed: space('three') };
		writeState(dir, 'node.json', state);
		const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, 'cli.ts'), 'space', 'collaborator', ...args], {
			env: { ...Bun.env, COSPACE_HOME: dir }, stdout: 'pipe', stderr: 'pipe',
		});
		const run = (...args: string[]) => {
			const result = cli(...args);
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			return result.stdout.toString().trim();
		};
		const alice = run('add', 'alpha', 'alice');
		const bob = run('add', 'alpha', 'bob');
		const betaAlice = run('add', 'beta', 'alice');
		expect(new Set([alice, bob, betaAlice]).size).toBe(3);
		expect(cli('add', 'alpha', 'alice').exitCode).toBe(1);
		expect(run('list', 'alpha')).toBe('alice\nbob');
		const snapshot = load(dir);
		expect(snapshot.spaces.alpha!.collaborators).toEqual({ alice: digest(alice), bob: digest(bob) });
		const saved = readFileSync(join(dir, 'node.json'), 'utf8');
		for (const secret of [alice, bob, betaAlice]) expect(saved).not.toContain(secret);
		const { services } = composeConfig(snapshot);
		expect(services['kb-alpha']).toMatchObject({ ports: ['127.0.0.1::3100'] });
		expect(services['kb-beta']).toMatchObject({ ports: ['127.0.0.1::3100'] });
		expect(services['kb-closed']).not.toHaveProperty('ports');
		expect(JSON.stringify(services)).not.toContain(digest(alice));

		const kbCalls: object[] = [];
		const kb = (name: string) => {
			const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
				const url = new URL(request.url);
				kbCalls.push({ name, path: url.pathname, method: request.method, query: url.searchParams.get('q'),
					auth: request.headers.get('authorization'), cookie: request.headers.get('cookie') });
				if (url.pathname === '/pages/redirect') return Response.redirect(new URL('/tasks', url).href);
				return Response.json({ name, path: url.pathname, query: url.searchParams.get('q') }, { headers: { 'set-cookie': 'internal=secret' } });
			} });
			servers.push(server);
			return server.url.origin;
		};
		let managerCalls = 0;
		const manager = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { managerCalls++; return Response.json({ answer: 'ok' }); } });
		servers.push(manager);
		const knowledge = new Map([['alpha', kb('alpha')], ['beta', kb('beta')]]);
		const boot = () => {
			const gateway = startNode(dir, load(dir), new Map([['alpha', manager.url.origin]]), '127.0.0.1', 0, knowledge);
			servers.push(gateway);
			return gateway;
		};
		let gateway = boot();
		const get = (path: string, secret?: string, method = 'GET') => fetch(new URL(path, gateway.url), {
			method, headers: { cookie: 'caller=private', ...(secret && { authorization: `Bearer ${secret}` }) },
			...(method === 'POST' && { body: JSON.stringify({ question: 'hello' }) }),
		});
		const page = '/spaces/alpha/knowledge/pages/home';
		const response = await get(page, alice);
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('set-cookie')).toBeNull();
		expect(await response.json()).toEqual({ name: 'alpha', path: '/pages/home', query: null });
		expect(await (await get('/spaces/alpha/knowledge/search?q=team%20notes', bob)).json()).toEqual({ name: 'alpha', path: '/search', query: 'team notes' });
		expect(await (await get('/spaces/beta/knowledge/pages/home', betaAlice)).json()).toMatchObject({ name: 'beta' });
		const manifest = JSON.stringify(await discover(gateway.url.href, nodeId));
		for (const value of ['alice', 'bob', alice, digest(alice)]) expect(manifest).not.toContain(value);

		expect((await get(page)).status).toBe(401);
		expect((await get(page, `csc_${token()}`)).status).toBe(401);
		expect((await get(page, state.spaces.alpha!.token)).status).toBe(401);
		expect((await get('/spaces/beta/knowledge/pages/home', alice)).status).toBe(401);
		expect((await get('/spaces/closed/knowledge/pages/home', alice)).status).toBe(401);
		for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) expect((await get(page, alice, method)).status).toBe(405);
		for (const path of ['/tasks', '/tasks/task/activate', '/internal/operator/pages/home', '/pages/home/extra', '/pages/a%2Fb', '/search/']) {
			expect((await get(`/spaces/alpha/knowledge${path}`, alice)).status).toBe(404);
		}
		expect((await get('/spaces/alpha/tasks/task/activate', alice, 'POST')).status).toBe(404);
		expect((await get('/spaces/alpha/knowledge/search?q=a&branch=draft', alice)).status).toBe(400);
		expect((await get('/spaces/alpha/knowledge/search?q=a&q=b', alice)).status).toBe(400);
		expect((await get(`${page}?branch=draft`, alice)).status).toBe(400);
		for (const [action, method] of [['ask', 'POST'], ['chat', 'GET']] as const) {
			expect((await get(`/spaces/alpha/manager/${action}`, alice, method)).status).toBe(401);
		}
		expect(managerCalls).toBe(0);
		expect((await get('/spaces/alpha/manager/ask', state.spaces.alpha!.token, 'POST')).status).toBe(200);
		expect(managerCalls).toBe(1);
		expect((await get('/spaces/alpha/knowledge/pages/redirect', alice)).status).toBe(502);
		expect(kbCalls).toEqual([
			{ name: 'alpha', path: '/pages/home', method: 'GET', query: null, auth: null, cookie: null },
			{ name: 'alpha', path: '/search', method: 'GET', query: 'team notes', auth: null, cookie: null },
			{ name: 'beta', path: '/pages/home', method: 'GET', query: null, auth: null, cookie: null },
			{ name: 'alpha', path: '/pages/redirect', method: 'GET', query: null, auth: null, cookie: null },
		]);

		run('revoke', 'alpha', 'alice');
		expect(run('list', 'alpha')).toBe('bob');
		expect((await get(page, alice)).status).toBe(200); // Running gateway still uses its startup snapshot.
		await gateway.stop(true);
		gateway = boot();
		expect((await get(page, alice)).status).toBe(401);
		expect((await get(page, bob)).status).toBe(200);
		expect((await get('/spaces/beta/knowledge/pages/home', betaAlice)).status).toBe(200);
		run('revoke', 'alpha', 'bob');
		expect(composeConfig(load(dir)).services['kb-alpha']).not.toHaveProperty('ports');
	} finally {
		await Promise.all(servers.map(server => server.stop(true)));
		rmSync(dir, { recursive: true, force: true });
	}
});
