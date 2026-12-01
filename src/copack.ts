import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isCopackName, MAX_COPACK_MANIFEST_BYTES, parseManifestBytes } from './copack-manifest';
import { digest, type Space } from './state';

const MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_RECEIPT = 16 * 1024;
const O_PATH = 0o10000000; // Linux: pin an inode without opening it for I/O.
const directoryFlags = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const sha256Pattern = /^[a-f0-9]{64}$/;
export const isReleaseId = (value: unknown): value is string => typeof value === 'string' && sha256Pattern.test(value);

type Receipt = {
	version: 1;
	spaceId: string;
	package: string;
	artifact: string;
	filename: string;
	manifestSha256: string;
	sha256: string;
	size: number;
	declaredServices: string[];
};
export type CopackRelease = Omit<Receipt, 'version' | 'spaceId'> & { releaseId: string };

async function readBounded(file: FileHandle, limit: number, label: string) {
	const before = await file.stat({ bigint: true });
	if (!before.isFile()) throw new Error(`${label} must be a regular file`);
	if (before.size > limit) throw new Error(`${label} exceeds ${limit} bytes`);
	const bytes = Buffer.alloc(Number(before.size) + 1);
	let size = 0;
	while (size < bytes.length) {
		const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
		if (!bytesRead) break;
		size += bytesRead;
	}
	const after = await file.stat({ bigint: true });
	if (size !== Number(before.size) || after.size !== before.size ||
		after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new Error(`${label} changed while being read`);
	return bytes.subarray(0, size);
}

export const validPathText = (path: string) => path.isWellFormed() && !/[\x00-\x1f\x7f\\]/.test(path);

function outputPath(path: string) {
	const parts = path.split('/');
	if (!validPathText(path) || isAbsolute(path) || /^[a-z]:/i.test(path) ||
		parts.includes('..') || !parts.at(-1) || parts.at(-1) === '.') throw new Error('Artifact path must be a workspace-relative file path without traversal');
	return parts.filter(part => part && part !== '.');
}

const fdPath = (file: FileHandle) => `/proc/self/fd/${file.fd}`;

export async function readWorkspaceFile(workspace: string, parts: readonly string[], limit: number, label: string) {
	if (process.platform !== 'linux') throw new Error('Copack requires Linux with /proc/self/fd for safe workspace reads');
	if (!isAbsolute(workspace)) throw new Error('Workspace must be an absolute path');
	if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || part.includes('/') || !validPathText(part))) {
		throw new Error('Expected a safe workspace-relative file path');
	}
	const directories = [...workspace.split('/').filter(Boolean), ...parts.slice(0, -1)];
	if (directories.some(part => part === '.' || part === '..')) throw new Error('Workspace path must be canonical');
	let directory = await open('/', directoryFlags);
	try {
		// Walk without following symlinks. The descriptor anchors each lookup even if
		// a workspace path is replaced while reading.
		for (const part of directories) {
			const next = await open(`${fdPath(directory)}/${part}`, directoryFlags);
			const previous = directory;
			directory = next;
			await previous.close();
		}
		const pinned = await open(`${fdPath(directory)}/${parts.at(-1)!}`, O_PATH | constants.O_NOFOLLOW);
		try {
			if (!(await pinned.stat()).isFile()) throw new Error(`${label} must be a regular file (no symlinks)`);
			const file = await open(fdPath(pinned), constants.O_RDONLY);
			try { return await readBounded(file, limit, label); }
			finally { await file.close(); }
		} finally { await pinned.close(); }
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOTDIR' || code === 'ELOOP') throw new Error(`${label} must be inside the workspace without symlinks`);
		if (code === 'ENOENT') throw new Error(`${label} is missing in the workspace`, { cause: error });
		throw error;
	} finally { await directory.close(); }
}

async function readStored(dir: string, kind: 'blobs' | 'releases', hash: string, limit: number) {
	if (!isReleaseId(hash)) throw new Error('Expected a lowercase SHA-256 digest');
	const file = await open(join(dir, 'copack', kind, hash), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const bytes = await readBounded(file, limit, `Copack ${kind} object`);
		if (digest(bytes) !== hash) throw new Error(`Copack ${kind} object failed SHA-256 verification`);
		return bytes;
	} finally { await file.close(); }
}

async function store(dir: string, kind: 'blobs' | 'releases', bytes: Uint8Array, limit: number) {
	const hash = digest(bytes);
	const root = join(dir, 'copack', kind);
	await mkdir(root, { recursive: true, mode: 0o700 });
	const tmp = join(root, `tmp-${randomUUID()}`);
	try {
		await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 });
		// Install only the complete object, without replacing an existing entry.
		try { await link(tmp, join(root, hash)); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			await readStored(dir, kind, hash, limit);
		}
	} finally {
		await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error; });
	}
	return hash;
}

/** Freeze exactly one declared output and its associated declaration metadata. */
export async function createCopackRelease(dir: string, space: Space, artifactName: string) {
	if (!isCopackName(artifactName)) throw new Error('Invalid Copack artifact name');
	const { manifest, manifestSha256 } = await readCopackManifest(space.workspace);
	const artifact = manifest.artifacts?.find(item => item.name === artifactName);
	if (!artifact) throw new Error(`Unknown Copack artifact: ${artifactName}`);
	const parts = outputPath(artifact.path);
	const bytes = await readWorkspaceFile(space.workspace, parts, MAX_OUTPUT, 'Artifact output');
	const sha256 = await store(dir, 'blobs', bytes, MAX_OUTPUT);
	const receipt: Receipt = {
		version: 1, spaceId: space.id, package: manifest.name, artifact: artifact.name,
		filename: parts.at(-1)!, manifestSha256, sha256, size: bytes.length,
		declaredServices: (manifest.services ?? []).filter(service => service.artifact === artifact.name).map(service => service.name).sort(),
	};
	return store(dir, 'releases', Buffer.from(JSON.stringify(receipt)), MAX_RECEIPT);
}

export async function readCopackManifest(workspace: string) {
	const bytes = await readWorkspaceFile(workspace, ['copack.json'], MAX_COPACK_MANIFEST_BYTES, 'copack.json');
	return { manifest: parseManifestBytes(bytes), manifestSha256: digest(bytes) };
}

/** Load the digest-pinned receipt for a release made in the specified space. */
export async function readCopackRelease(dir: string, spaceId: string, releaseId: string): Promise<CopackRelease> {
	const bytes = await readStored(dir, 'releases', releaseId, MAX_RECEIPT).catch(error => {
		if (error.code === 'ENOENT') throw new Error(`Unknown Copack release: ${releaseId}`);
		throw error;
	});
	const { version, spaceId: receiptSpace, package: name, artifact, filename, manifestSha256, sha256, size, declaredServices } = JSON.parse(bytes.toString()) as Receipt;
	if (version !== 1 || receiptSpace !== spaceId) throw new Error('Copack release does not belong to this space');
	if (!isCopackName(name) || !isCopackName(artifact) || typeof filename !== 'string' || !validPathText(filename) ||
		!filename || filename === '.' || filename === '..' || filename.includes('/') || !isReleaseId(sha256) || !isReleaseId(manifestSha256) ||
		!Number.isSafeInteger(size) || size < 0 || size > MAX_OUTPUT ||
		!Array.isArray(declaredServices) || declaredServices.length > 100 || !declaredServices.every(isCopackName)) throw new Error('Invalid Copack release receipt');
	return { releaseId, package: name, artifact, filename, manifestSha256, sha256, size, declaredServices };
}

/** Return the exact verified bytes; callers never serve a second, unchecked read. */
export async function readCopackBytes(dir: string, release: Pick<CopackRelease, 'sha256' | 'size'>) {
	const bytes = await readStored(dir, 'blobs', release.sha256, MAX_OUTPUT);
	if (bytes.length !== release.size) throw new Error('Copack output size does not match the release');
	return bytes;
}
