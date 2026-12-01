// Bounded parser ported from CoSpace_v4/cospace/apps/copack/manifest.ts.
export const MAX_COPACK_MANIFEST_BYTES = 1024 * 1024;
const MAX_ENTRIES = 100;
const MAX_DEPTH = 64;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

type Artifact = { name: string; path: string };
type Service = { name: string; artifact: string };
type Tool = { name: string; description: string };
type Contributions = { artifacts?: Artifact[]; services?: Service[] };
export type CopackManifest = Contributions & { version: 1; name: string };
export const isCopackName = (value: unknown): value is string => typeof value === 'string' && NAME.test(value);

// JSON.parse alone discards duplicate keys, including differently escaped spellings.
function checkJsonKeys(text: string, label: string): void {
	const stack: { closing: string; keys?: Set<string> }[] = [];
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (char === '"') {
			const start = i++;
			while (i < text.length && text[i] !== '"') {
				if (text[i] === '\\') i++;
				i++;
			}
			if (i >= text.length) throw new Error(`${label} must be valid UTF-8 JSON`);
			const frame = stack[stack.length - 1];
			let next = i + 1;
			while (next < text.length && /[\x20\t\r\n]/.test(text[next]!)) next++;
			if (frame?.keys && text[next] === ':') {
				let key: string;
				try { key = JSON.parse(text.slice(start, i + 1)); }
				catch { throw new Error(`${label} must be valid UTF-8 JSON`); }
				if (frame.keys.has(key)) throw new Error(`${label} has duplicate object key ${JSON.stringify(key)}`);
				frame.keys.add(key);
			}
		} else if (char === '{' || char === '[') {
			if (stack.length >= MAX_DEPTH) throw new Error(`${label} exceeds maximum nesting depth ${MAX_DEPTH}`);
			stack.push(char === '{' ? { closing: '}', keys: new Set() } : { closing: ']' });
		} else if (char === '}' || char === ']') {
			if (stack.pop()?.closing !== char) throw new Error(`${label} must be valid UTF-8 JSON`);
		}
	}
	if (stack.length) throw new Error(`${label} must be valid UTF-8 JSON`);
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

function contributions(root: Record<string, unknown>): Contributions {
	const result: Contributions = {};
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

function parseJson(bytes: Uint8Array, label: string): unknown {
	if (bytes.byteLength > MAX_COPACK_MANIFEST_BYTES) throw new Error(`${label} exceeds ${MAX_COPACK_MANIFEST_BYTES} bytes`);
	let text: string;
	try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
	catch { throw new Error(`${label} must be valid UTF-8 JSON`); }
	checkJsonKeys(text, label);
	try { return JSON.parse(text); }
	catch { throw new Error(`${label} must be valid UTF-8 JSON`); }
}

/** Validate the legacy root release manifest without accessing declared paths. */
export function parseManifestBytes(bytes: Uint8Array): CopackManifest {
	const root = object(parseJson(bytes, 'copack.json'), 'manifest', ['version', 'name', 'artifacts', 'services']);
	if (root.version !== 1) throw new Error('version must be 1');
	return { version: 1, name: name(root.name, 'name'), ...contributions(root) };
}

export function parseMemberManifest(bytes: Uint8Array) {
	const root = object(parseJson(bytes, 'copack.json'), 'manifest', ['version', 'name', 'extends', 'artifacts', 'services', 'tools']);
	if (root.version !== 1) throw new Error('version must be 1');
	if (root.extends !== undefined && root.extends !== 'package.json') throw new Error('extends must be "package.json"');
	if (root.extends && root.name !== undefined) throw new Error('name must come from package.json when extends is set');
	const identity = root.extends === 'package.json'
		? { nativeManifest: 'package.json' } as const
		: { nativeManifest: null, name: name(root.name, 'name') };
	const toolNames = new Set<string>();
	const tools = root.tools === undefined ? [] : entries<Tool>(root.tools, 'tools', (value, label) => {
		const item = object(value, label, ['name', 'description']);
		const toolName = name(item.name, `${label}.name`);
		if (toolNames.has(toolName)) throw new Error(`duplicate tool: ${toolName}`);
		toolNames.add(toolName);
		if (typeof item.description !== 'string' || !item.description.trim() || item.description.length > 400 ||
			!item.description.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(item.description)) {
			throw new Error(`${label}.description must be 1–400 characters of plain text`);
		}
		return { name: toolName, description: item.description };
	});
	return { identity, ...contributions(root), tools };
}

export function parseNativeIdentity(bytes: Uint8Array) {
	const value = parseJson(bytes, 'package.json');
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('package.json must be an object');
	const { name, version } = value as Record<string, unknown>;
	if (typeof name !== 'string' || name.length > 214 || !/^(?:@[a-z\d][a-z\d._~-]*\/)?[a-z\d][a-z\d._~-]*$/i.test(name)) {
		throw new Error('package.json must have a valid package name');
	}
	if (version !== undefined && (typeof version !== 'string' || !version || version.length > 256 || !/^[\w.+-]+$/.test(version))) {
		throw new Error('package.json version must be a non-empty version string');
	}
	return { name, version: version ?? null };
}
