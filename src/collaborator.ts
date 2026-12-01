import { timingSafeEqual } from 'node:crypto';
import { digest, token, type Space } from './state';

export const collaboratorToken = () => `csc_${token()}`;

export function collaboratorHashes(space: Space) {
	return Object.values(space.collaborators ?? {})
		.filter(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash));
}

export function collaboratorAuthorized(request: Request, hashes: readonly Buffer[]) {
	const match = /^Bearer (csc_[a-f0-9]{64})$/.exec(request.headers.get('authorization') ?? '');
	if (!match) return false;
	const actual = Buffer.from(digest(match[1]!), 'hex');
	return hashes.some(expected => timingSafeEqual(actual, expected));
}
