import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type Publication = { kind: 'manager' } | { kind: 'service'; url: string } |
	{ kind: 'asset'; filename: string; sha256: string };
export type Space = { id: string; workspace: string; kbPassword: string; token: string; publications: Record<string, Publication> };
export type State = { version: 1; publicKey: string; privateKey: string; spaces: Record<string, Space>; peers: Record<string, string> };
export const home = () => resolve(Bun.env.COSPACE_HOME || join(homedir(), '.cospace'));
export const token = () => randomBytes(32).toString('hex');
export const digest = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex');
export const nodeId = (publicKey: string) => digest(publicKey);
export const own = <T>(record: Record<string, T>, key: string): T | undefined => Object.hasOwn(record, key) ? record[key] : undefined;

export function slug(value: string | undefined) {
	if (!value || !/^[a-z][a-z0-9-]{0,47}$/.test(value)) throw new Error('Use an ID with lowercase letters, numbers and hyphens (max 48 characters)');
	return value;
}

export function endpoint(input: string | undefined) {
	const url = new URL(input ?? '');
	if (!(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) || url.username || url.password) {
		throw new Error('Use an HTTPS URL, or HTTP on loopback for development');
	}
	return url;
}

export function load(dir: string): State {
	try { return JSON.parse(readFileSync(join(dir, 'node.json'), 'utf8')); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Run cospace node init first');
		throw error;
	}
}

export function writeState(dir: string, file: string, data: unknown) {
	const temp = join(dir, randomUUID());
	writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
	renameSync(temp, join(dir, file));
}

export function init(dir: string) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
		publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
	});
	const state: State = { version: 1, publicKey, privateKey, spaces: {}, peers: {} };
	writeFileSync(join(dir, 'node.json'), JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
	return nodeId(publicKey);
}
