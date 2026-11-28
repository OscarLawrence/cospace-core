import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discover } from './manifest';
import { startNode } from './node';
import { digest, init, load, token, type State } from './state';

let dir: string;
let state: State;
let id: string;
const servers: { stop(closeActive?: boolean): Promise<void> }[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'cospace-node-test-'));
	id = init(dir);
	state = load(dir);
	state.spaces.genesis = { id: 'first', workspace: '/private/workspace', kbPassword: token(), token: token(), publications: { manager: { kind: 'manager' } } };
	state.spaces.private = { id: 'other', workspace: '/private/other', kbPassword: token(), token: token(), publications: {} };
});

afterEach(async () => {
	await Promise.all(servers.splice(0).map(server => server.stop(true)));
	rmSync(dir, { recursive: true, force: true });
});

test('peers discover only explicitly published services and can verify an asset snapshot', async () => {
	const contents = 'Published release notes';
	const sha256 = digest(contents);
	mkdirSync(join(dir, 'assets'));
	writeFileSync(join(dir, 'assets', sha256), contents);
	const { publications } = state.spaces.genesis!;
	publications.notes = { kind: 'asset', filename: 'notes.txt', sha256 };
	publications.site = { kind: 'service', url: 'https://example.com/' };
	const gateway = startNode(dir, state, new Map(), '127.0.0.1', 0);
	servers.push(gateway);
	const catalog = await discover(gateway.url.href, id);
	expect(catalog.spaces.map(space => space.name)).toEqual(['genesis']);
	expect(catalog.spaces[0]!.publications).toContainEqual({ id: 'site', kind: 'service', url: 'https://example.com/' });
	expect(JSON.stringify(catalog)).not.toContain(state.spaces.genesis!.token);
	expect(JSON.stringify(catalog)).not.toContain('/private/workspace');
	await expect(discover(gateway.url.href, 'f'.repeat(64))).rejects.toThrow('pinned node identity');
	const asset = await fetch(new URL('/spaces/genesis/notes', gateway.url));
	expect(asset.headers.get('content-disposition')).toContain('attachment');
	expect(digest(await asset.text())).toBe(sha256);
});

test('manager REST and WebSocket requests use only the published space runtime', async () => {
	const backend = Bun.serve<string | null>({ hostname: '127.0.0.1', port: 0,
		async fetch(req, server) {
			if (req.headers.has('authorization')) return new Response('Unexpected credentials', { status: 500 });
			const url = new URL(req.url);
			if (url.pathname === '/chat' && server.upgrade(req, { data: url.searchParams.get('sessionId') })) return;
			if (url.pathname === '/ask') return Response.json(await req.json());
			return new Response(null, { status: 404 });
		},
		websocket: { open(ws) { ws.send(`ready:${ws.data}`); }, message(ws, msg) { ws.send(msg); } },
	});
	servers.push(backend);
	const gateway = startNode(dir, state, new Map([['genesis', backend.url.origin]]), '127.0.0.1', 0);
	servers.push(gateway);
	const ask = new URL('/spaces/genesis/manager/ask', gateway.url);
	const headers = { authorization: `Bearer ${state.spaces.genesis!.token}` };
	const prompt = { question: 'Find the space runbook' };
	const askAs = (headers: Record<string, string>, body: object = prompt) => fetch(ask, { method: 'POST', body: JSON.stringify(body), headers });
	expect((await askAs({ authorization: `Bearer ${state.spaces.private!.token}` })).status).toBe(401);
	expect((await askAs(headers, { ...prompt, agentId: 'another-agent' })).status).toBe(400);
	expect(await (await askAs(headers)).json()).toEqual(prompt);
	const chat = new URL('/spaces/genesis/manager/chat?sessionId=resume', gateway.url);
	chat.protocol = 'ws:';
	const ws = new WebSocket(chat, { headers });
	try {
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('Chat relay did not respond')), 1000);
			ws.onerror = () => { clearTimeout(timer); reject(new Error('Chat relay connection failed')); };
			ws.onmessage = ({ data }) => {
				if (data === 'ready:resume') ws.send('question');
				else if (data === 'question') { clearTimeout(timer); resolve(); }
			};
		});
	} finally { ws.close(); }
});
