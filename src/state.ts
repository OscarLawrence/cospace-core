import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { CopackRelease } from './copack';

export type Publication = { kind: 'manager' } | { kind: 'service'; url: string } |
	{ kind: 'asset'; filename: string; sha256: string } | ({ kind: 'release' } & CopackRelease);
export type TaskAccess = { kbToken: string; masToken: string };
export type Space = { id: string; workspace: string; kbPassword: string; token: string; publications: Record<string, Publication>;
	tasks?: TaskAccess; collaborators?: Record<string, string> }; // collaborator ID -> token SHA-256
export type State = { version: 1; publicKey: string; privateKey: string; spaces: Record<string, Space>; peers: Record<string, string> };
export const home = () => resolve(Bun.env.COSPACE_HOME || join(homedir(), '.cospace'));
export const token = () => randomBytes(32).toString('hex');
export const digest = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex');
export const nodeId = (publicKey: string) => digest(publicKey);
export const own = <T>(record: Record<string, T>, key: string): T | undefined => Object.hasOwn(record, key) ? record[key] : undefined;

export function requireTaskWorkspace(workspace: string) {
	if (!statSync(join(workspace, '.space', 'space.yaml'), { throwIfNoEntry: false })?.isFile()) throw new Error('Workspace needs a .space/space.yaml');
	const gitDir = join(workspace, '.git');
	const rootError = 'Tasks require the exact Git working tree root with a real, local .git directory';
	if (!lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(rootError);
	// An absolute bind must not hide runtime files or put the MAS staging area inside the live repo.
	for (const path of ['/opt/cospace', '/opt/mas', '/home/dev', '/workspace/src', '/workspace/package.json', '/workspace/bun.lock', '/workspace/node_modules', '/var/lib/cospace-capabilities']) {
		if (workspace === path || workspace.startsWith(path + sep) || path.startsWith(workspace + sep)) {
			throw new Error(`Task workspace path overlaps a container runtime path: ${path}`);
		}
	}
	if (!Bun.which('git')) throw new Error('Tasks require Git on the CoSpace host');
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(['git', '--no-replace-objects', ...args], { cwd: workspace, env, stdin: 'ignore', stderr: 'ignore' });
		return result.exitCode === 0 ? result.stdout.toString() : undefined;
	};
	if (git('rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir') !==
		`${workspace}\n${gitDir}\n${gitDir}\n`) throw new Error(rootError);
	if (git('symbolic-ref', '--quiet', '--no-recurse', 'HEAD') !== 'refs/heads/main\n') throw new Error('Task workspace must have main checked out');
	if (!git('rev-parse', '--verify', 'HEAD^{commit}')) throw new Error('Task workspace needs an initial commit on main');
}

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
