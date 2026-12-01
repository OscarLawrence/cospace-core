// Bounded parser ported from CoSpace_v4/cospace/apps/copack/manifest.ts.
export const MAX_COPACK_MANIFEST_BYTES = 1024 * 1024;
const MAX_ENTRIES = 100;
const MAX_DEPTH = 64;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

type Artifact = { name: string; path: string };
type Service = { name: string; artifact: string };
export type CopackManifest = { version: 1; name: string; artifacts?: Artifact[]; services?: Service[] };
export const isCopackName = (value: unknown): value is string => typeof value === 'string' && NAME.test(value);

// JSON.parse alone discards duplicate keys, including differently escaped spellings.
function checkJsonKeys(text: string): void {
	const stack: { closing: string; keys?: Set<string> }[] = [];
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (char === '"') {
			const start = i++;
			while (i < text.length && text[i] !== '"') {
				if (text[i] === '\\') i++;
				i++;
			}
			if (i >= text.length) throw new Error('copack.json must be valid UTF-8 JSON');
			const frame = stack[stack.length - 1];
			let next = i + 1;
			while (next < text.length && /[\x20\t\r\n]/.test(text[next]!)) next++;
			if (frame?.keys && text[next] === ':') {
				let key: string;
				try { key = JSON.parse(text.slice(start, i + 1)); }
				catch { throw new Error('copack.json must be valid UTF-8 JSON'); }
				if (frame.keys.has(key)) throw new Error(`copack.json has duplicate object key ${JSON.stringify(key)}`);
				frame.keys.add(key);
			}
		} else if (char === '{' || char === '[') {
			if (stack.length >= MAX_DEPTH) throw new Error(`copack.json exceeds maximum nesting depth ${MAX_DEPTH}`);
			stack.push(char === '{' ? { closing: '}', keys: new Set() } : { closing: ']' });
		} else if (char === '}' || char === ']') {
			if (stack.pop()?.closing !== char) throw new Error('copack.json must be valid UTF-8 JSON');
		}
	}
	if (stack.length) throw new Error('copack.json must be valid UTF-8 JSON');
}

function object(value: unknown, label: string, keys: string[]): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
	const record = value as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!keys.includes(key)) throw new Error(`${label}: unknown property ${JSON.stringify(key)}`);
	}
	return record;
}

function name(value: unknown, label: string): string {
	if (!isCopackName(value)) throw new Error(`${label} must be a 1–64 character identifier`);
	return value;
}

function entries<T>(value: unknown, label: string, parse: (value: unknown, label: string) => T): T[] {
	if (!Array.isArray(value) || value.length > MAX_ENTRIES) throw new Error(`${label} must be an array of at most ${MAX_ENTRIES} entries`);
	return value.map((entry, index) => parse(entry, `${label}[${index}]`));
}

function validate(value: unknown): CopackManifest {
	const root = object(value, 'manifest', ['version', 'name', 'artifacts', 'services']);
	if (root.version !== 1) throw new Error('version must be 1');
	const result: CopackManifest = { version: 1, name: name(root.name, 'name') };
	if (root.artifacts !== undefined) result.artifacts = entries(root.artifacts, 'artifacts', (value, label) => {
		const item = object(value, label, ['name', 'path']);
		if (typeof item.path !== 'string' || !item.path.length || Array.from(item.path).length > 1024) throw new Error(`${label}.path must be a 1–1024 character string`);
		return { name: name(item.name, `${label}.name`), path: item.path };
	});
	if (root.services !== undefined) result.services = entries(root.services, 'services', (value, label) => {
		const item = object(value, label, ['name', 'artifact']);
		return { name: name(item.name, `${label}.name`), artifact: name(item.artifact, `${label}.artifact`) };
	});
	const artifactNames = new Set<string>();
	for (const artifact of result.artifacts ?? []) {
		if (artifactNames.has(artifact.name)) throw new Error(`duplicate artifact: ${artifact.name}`);
		artifactNames.add(artifact.name);
	}
	const serviceNames = new Set<string>();
	for (const service of result.services ?? []) {
		if (serviceNames.has(service.name)) throw new Error(`duplicate service: ${service.name}`);
		serviceNames.add(service.name);
		if (!artifactNames.has(service.artifact)) throw new Error(`service ${service.name} references unknown artifact: ${service.artifact}`);
	}
	return result;
}

/** Validate untrusted manifest bytes without accessing declared paths. */
export function parseManifestBytes(bytes: Uint8Array): CopackManifest {
	if (bytes.byteLength > MAX_COPACK_MANIFEST_BYTES) throw new Error(`copack.json exceeds ${MAX_COPACK_MANIFEST_BYTES} bytes`);
	let text: string;
	try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
	catch { throw new Error('copack.json must be valid UTF-8 JSON'); }
	checkJsonKeys(text);
	let value: unknown;
	try { value = JSON.parse(text); }
	catch { throw new Error('copack.json must be valid UTF-8 JSON'); }
	return validate(value);
}
