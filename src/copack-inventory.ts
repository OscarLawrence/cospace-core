import { MAX_COPACK_MANIFEST_BYTES, parseMemberManifest, parseNativeIdentity } from './copack-manifest';
import { readWorkspaceFile, validPathText } from './copack';

const spacePath = '.space/space.yaml';
const maxMembers = 100;

function relativeParts(path: unknown, label: string): string[] {
	if (typeof path === 'string' && path.length <= 1024 && path === path.trim() &&
		validPathText(path) && !/^[a-z]:/i.test(path)) {
		const parts = path.split('/');
		if (parts.every(part => part && part !== '.' && part !== '..')) return parts;
	}
	throw new Error(`${label} must be a canonical relative path without traversal`);
}

async function readPackage(workspace: string, directory: string, parts: string[]) {
	const read = (file: string) => readWorkspaceFile(workspace, [...parts, file], MAX_COPACK_MANIFEST_BYTES, file);
	try {
		const { identity, artifacts = [], services = [], tools } = parseMemberManifest(await read('copack.json'));
		for (const { name, path } of artifacts) relativeParts(path, `Artifact ${name} path`);
		const { nativeManifest } = identity;
		const metadata = nativeManifest === null
			? { name: identity.name, version: null }
			: parseNativeIdentity(await read(nativeManifest));
		return { directory, nativeManifest, ...metadata, artifacts, services, tools };
	} catch (cause) {
		throw new Error(`Copack member ${JSON.stringify(directory)}: ${cause instanceof Error ? cause.message : 'unreadable manifest'}`, { cause });
	}
}

/** Read explicit members in declaration order. Omission allows legacy inspector fallback. */
export async function readCopackInventory(workspace: string) {
	const bytes = await readWorkspaceFile(workspace, ['.space', 'space.yaml'], MAX_COPACK_MANIFEST_BYTES, spacePath);
	let config: unknown;
	try { config = Bun.YAML.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
	catch { throw new Error(`${spacePath} must be valid UTF-8 YAML`); }
	if (typeof config !== 'object' || !config || Array.isArray(config) || !('version' in config) || config.version !== 1) {
		throw new Error(`${spacePath} must be a version 1 space manifest`);
	}
	if (!('packages' in config) || !Object.hasOwn(config, 'packages')) return undefined;
	const { packages } = config;
	if (!Array.isArray(packages) || packages.length > maxMembers) {
		throw new Error(`${spacePath} packages must be a list of at most ${maxMembers} member directories`);
	}

	const directories = new Set<string>();
	const members = packages.map((directory: unknown, index) => {
		const parts = relativeParts(directory, `packages[${index}]`);
		const path = parts.join('/');
		if (directories.has(path)) throw new Error(`Duplicate Copack member directory: ${JSON.stringify(path)}`);
		directories.add(path);
		return { path, parts };
	});
	const inventory: Awaited<ReturnType<typeof readPackage>>[] = [];
	const names = new Set<string>();
	for (const { path, parts } of members) {
		const member = await readPackage(workspace, path, parts);
		if (names.has(member.name)) throw new Error(`Duplicate Copack package name: ${member.name}`);
		names.add(member.name);
		inventory.push(member);
	}
	return inventory;
}
