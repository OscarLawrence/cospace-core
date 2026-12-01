import { sign, verify } from 'node:crypto';
import { endpoint, nodeId, type State } from './state';

export const manifestPath = '/.well-known/cospace.json';
export type Manifest = ReturnType<typeof manifest>;

export function manifest(state: State) {
	return {
		version: 1,
		nodeId: nodeId(state.publicKey),
		spaces: Object.entries(state.spaces).filter(([, space]) => Object.keys(space.publications).length).map(([name, space]) => ({
			id: space.id, name,
			publications: Object.entries(space.publications).map(([id, publication]) => {
				const base = `/spaces/${name}/${id}`;
				switch (publication.kind) {
				case 'manager': return { id, kind: 'manager', ask: `${base}/ask`, chat: `${base}/chat`, auth: 'bearer' };
				case 'asset': return { id, kind: 'asset', url: base, sha256: publication.sha256 };
				case 'service': return { id, kind: 'service', url: publication.url };
				case 'release': return { id, kind: 'release', url: `${base}/releases/${publication.releaseId}`,
					releaseId: publication.releaseId, package: publication.package, artifact: publication.artifact,
					manifestSha256: publication.manifestSha256, sha256: publication.sha256, size: publication.size, declaredServices: publication.declaredServices };
				}
			}),
		})),
	};
}

export function signedManifest(state: State) {
	const payload = JSON.stringify(manifest(state));
	return { payload, publicKey: state.publicKey, signature: sign(null, Buffer.from(payload), state.privateKey).toString('base64') };
}

export async function discover(base: string, expectedId: string): Promise<Manifest> {
	const response = await fetch(new URL(manifestPath, endpoint(base)), { redirect: 'error', signal: AbortSignal.timeout(5000) });
	if (!response.ok || !response.body) throw new Error(`Peer discovery failed: HTTP ${response.status}`);
	const chunks = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.length;
		if (size > 1024 * 1024) throw new Error('Peer manifest is too large');
		chunks.push(chunk);
	}
	const { payload, publicKey, signature } = JSON.parse(Buffer.concat(chunks).toString());
	if ([payload, publicKey, signature].some((part) => typeof part !== 'string') || nodeId(publicKey) !== expectedId ||
		!verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, 'base64'))) throw new Error('Peer manifest does not match its pinned node identity');
	const data = JSON.parse(payload);
	if (data.version !== 1 || data.nodeId !== expectedId || !Array.isArray(data.spaces)) throw new Error('Unsupported peer manifest');
	return data;
}
