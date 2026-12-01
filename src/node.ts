import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { collaboratorAuthorized, collaboratorHashes } from './collaborator';
import { readCopackBytes } from './copack';
import { signedManifest, manifestPath } from './manifest';
import { own, type State } from './state';

const maxPayload = 64 * 1024;
const unavailable = () => Response.json({ error: 'Space runtime unavailable' }, { status: 502 });
const notFound = () => new Response('Not found', { status: 404 });
type Chat = { url: string; upstream?: WebSocket };

function authorized(request: Request, token: string) {
	const actual = Buffer.from(request.headers.get('authorization') ?? '');
	const expected = Buffer.from(`Bearer ${token}`);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function startNode(dir: string, state: State, backends: ReadonlyMap<string, string>, hostname: string, port: number,
	knowledgeBackends: ReadonlyMap<string, string> = new Map()) {
	const discovery = signedManifest(state);
	const collaborators = new Map(Object.entries(state.spaces).map(([name, space]) =>
		[name, collaboratorHashes(space).map(hash => Buffer.from(hash, 'hex'))] as const));
	return Bun.serve<Chat>({
		hostname, port, maxRequestBodySize: maxPayload,
		async fetch(request, server) {
			const url = new URL(request.url);
			if (request.method === 'GET' && url.pathname === manifestPath) return Response.json(discovery, { headers: { 'cache-control': 'no-store' } });
			const knowledge = /^\/spaces\/([a-z][a-z0-9-]{0,47})\/knowledge\/(?:pages\/([a-z][a-z0-9-]{0,63})|search)$/.exec(url.pathname);
			if (knowledge) {
				const [, name, page] = knowledge;
				if (!collaboratorAuthorized(request, collaborators.get(name!) ?? [])) {
					return new Response('Bearer token required', { status: 401, headers: { 'www-authenticate': 'Bearer', 'cache-control': 'no-store' } });
				}
				if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET' } });
				const keys = [...url.searchParams.keys()];
				if (keys.length && (page || keys.length !== 1 || keys[0] !== 'q')) return new Response('Only search accepts a single q parameter', { status: 400 });
				const backend = knowledgeBackends.get(name!);
				if (!backend) return unavailable();
				try {
					const upstream = new URL(page ? `/pages/${page}` : '/search', backend);
					const query = url.searchParams.get('q');
					if (query !== null) upstream.searchParams.set('q', query);
					// Rebuild the request and response; do not relay credentials, redirects or arbitrary headers.
					const result = await fetch(upstream, { method: 'GET', redirect: 'error', proxy: '',
						signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]) });
					return new Response(result.body, { status: result.status, headers: {
						'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
					} });
				} catch { return unavailable(); }
			}
			const match = /^\/spaces\/([a-z][a-z0-9-]*)\/([a-z][a-z0-9-]*)(?:\/(ask|chat)|\/releases\/([a-f0-9]{64}))?$/.exec(url.pathname);
			if (!match) return notFound();
			const [, name, id, action, releaseId] = match;
			const space = own(state.spaces, name!);
			const publication = space && own(space.publications, id!);
			if (!space || !publication) return notFound();
			if (releaseId || publication.kind === 'release') {
				if (publication.kind !== 'release' || releaseId !== publication.releaseId) return notFound();
				if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
				// Use the very bytes we verified, not a second file read after verification.
				const bytes = await readCopackBytes(dir, publication).catch(() => undefined);
				if (!bytes) return notFound();
				const filename = encodeURIComponent(publication.filename).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`);
				return new Response(request.method === 'HEAD' ? null : bytes, { headers: {
					'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff',
					'content-length': String(bytes.length), 'content-disposition': `attachment; filename*=UTF-8''${filename}`,
				} });
			}
			if (publication.kind === 'asset' && !action && ['GET', 'HEAD'].includes(request.method)) {
				const file = Bun.file(join(dir, 'assets', publication.sha256));
				if (!await file.exists()) return notFound();
				return new Response(request.method === 'HEAD' ? null : file, { headers: {
					'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff',
					'content-length': String(file.size), 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(publication.filename)}`,
				} });
			}
			if (publication.kind !== 'manager' || !action) return notFound();
			if (request.headers.has('origin')) return new Response('Browser origins are not enabled', { status: 403 });
			if (!authorized(request, space.token)) return new Response('Bearer token required', { status: 401, headers: { 'www-authenticate': 'Bearer' } });
			const backend = backends.get(name!);
			if (!backend) return unavailable();
			if (action === 'ask' && request.method === 'POST') {
				const body = await request.json().catch(() => null);
				if (!body || typeof body !== 'object' || Object.keys(body).some(key => !['question', 'sessionId'].includes(key)) ||
					!('question' in body) || typeof body.question !== 'string' || ('sessionId' in body && typeof body.sessionId !== 'string')) {
					return Response.json({ error: 'Expected { question, sessionId? }' }, { status: 400 });
				}
				server.timeout(request, 0);
				try {
					const result = await fetch(`${backend}/ask`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body), signal: AbortSignal.any([request.signal, AbortSignal.timeout(125_000)]) });
					return new Response(result.body, { status: result.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
				} catch { return unavailable(); }
			}
			if (action === 'chat' && request.method === 'GET') {
				if ([...url.searchParams.keys()].some(key => key !== 'sessionId') || url.searchParams.getAll('sessionId').length > 1) {
					return new Response('Only sessionId is supported', { status: 400 });
				}
				const upstream = new URL('/chat', backend);
				upstream.protocol = 'ws:';
				upstream.search = url.search;
				if (server.upgrade(request, { data: { url: upstream.href } })) return;
				return new Response('WebSocket required', { status: 426 });
			}
			return new Response('Method not allowed', { status: 405 });
		},
		websocket: {
			maxPayloadLength: maxPayload, closeOnBackpressureLimit: true, idleTimeout: 0,
			open(ws) {
				const upstream = ws.data.upstream = new WebSocket(ws.data.url);
				upstream.onmessage = ({ data }) => { if (typeof data === 'string') ws.send(data); };
				upstream.onerror = () => ws.close(1011, 'Space runtime unavailable');
				upstream.onclose = ({ code }) => ws.close(code === 1000 ? 1000 : 1011);
			},
			message(ws, message) {
				const upstream = ws.data.upstream;
				if (typeof message !== 'string') { ws.close(1003); return; }
				if (upstream?.readyState !== WebSocket.OPEN) { ws.close(1008, 'Wait for ready'); return; }
				if (upstream.bufferedAmount > maxPayload) { ws.close(1013, 'Space runtime is busy'); return; }
				upstream.send(message);
			},
			close(ws) { ws.data.upstream?.close(); },
		},
	});
}
