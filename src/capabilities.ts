import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCopackInventory } from './copack-inventory';
import { readCopackManifest } from './copack';
import type { Decision } from './task-authority';

export const capabilityPath = 'copack-inspect.capability.json';
export const capabilityLimit = 4096;
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
const name = 'copack-inspect';

export function inspectorDigest() {
	const hash = createHash('sha256');
	for (const part of ['capabilities.ts', 'copack.ts', 'copack-manifest.ts', 'copack-inventory.ts']) {
		const bytes = readFileSync(new URL(part, import.meta.url));
		hash.update(`${part}:${bytes.length}:`).update(bytes);
	}
	return hash.digest('hex');
}

export function capabilityDraft(implementationSha256: string, rationale: string) {
	if (typeof rationale !== 'string' || !rationale.trim() || rationale.length > 400 || /[\p{Cc}\p{Cf}]/u.test(rationale) || !rationale.isWellFormed()) {
		throw new Error('Invalid capability rationale');
	}
	return `${JSON.stringify({ version: 1, name, implementationSha256, rationale }, null, 2)}\n`;
}

export function verifyDraft(bytes: string, pin: string) {
	const value = JSON.parse(bytes);
	if (!value || capabilityDraft(pin, value.rationale) !== bytes) throw new Error('Expected the canonical Copack inspector descriptor for this deployment');
	return sha(bytes);
}

type Provenance = { taskId: string; candidateId: string; git: string; kb: string; descriptorSha256: string; implementationSha256: string;
	authorization?: Decision };
type Activation = Provenance & { version: 1; id: string; generation: string };

// Directory is mounted only in the task controller from operator-owned node state.
export function capabilityStore(dir: string) {
	const file = join(dir, 'active.json');
	function read(): Activation | undefined {
		try {
			const bytes = readFileSync(file, 'utf8');
			if (Buffer.byteLength(bytes) > capabilityLimit) throw new Error('Oversized capability state');
			const { id, ...value } = JSON.parse(bytes) as Activation;
			if (value.version !== 1 || typeof id !== 'string' || !hashPattern.test(id) || sha(JSON.stringify(value)) !== id) {
				throw new Error('Invalid capability state');
			}
			return { ...value, id };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
	}
	return {
		read,
		activate(provenance: Provenance) {
			const previous = read();
			if (previous && Object.entries(provenance).every(([key, value]) => previous[key as keyof Provenance] === value)) return previous;
			const value = { version: 1 as const, generation: randomUUID(), ...provenance };
			const activation = { ...value, id: sha(JSON.stringify(value)) };
			const tmp = join(dir, `${value.generation}.tmp`);
			try {
				writeFileSync(tmp, JSON.stringify(activation), { flag: 'wx', mode: 0o600 });
				renameSync(tmp, file);
			} finally { rmSync(tmp, { force: true }); }
			return activation;
		},
		disable() {
			try { unlinkSync(file); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
		},
	};
}

export async function inspectCopack(workspace: string) {
	const status = 'Declarations only. Publication and running status were not checked.';
	const packages = await readCopackInventory(workspace);
	if (packages !== undefined) return { packages, status };
	const root = await readCopackManifest(workspace).catch((error: Error) => {
		if ((error.cause as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error;
		return undefined;
	});
	if (!root) return { packages: [], status };
	const { manifest } = root;
	return {
		package: manifest.name,
		artifacts: (manifest.artifacts ?? []).map(({ name }) => ({ name })),
		services: manifest.services ?? [],
		status,
	};
}
