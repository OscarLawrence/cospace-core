import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectCopack } from './capabilities';
import { parseManifestBytes } from './copack-manifest';
import { discover } from './manifest';
import { startNode } from './node';
import { digest, load } from './state';

let root: string;
let stateDir: string;
let workspace: string;
let nodeId: string;
const servers: ReturnType<typeof startNode>[] = [];

function cli(...args: string[]) {
	const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'cli.ts'), ...args], {
		cwd: root, env: { ...process.env, COSPACE_HOME: stateDir },
	});
	return { status: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString().trim() };
}

function run(...args: string[]) {
	const { status, out, err } = cli(...args);
	if (status !== 0) throw new Error(`cospace ${args.join(' ')}: ${err}`);
	return out;
}

function writeManifest(path: string) {
	writeFileSync(join(workspace, 'copack.json'), JSON.stringify({
		version: 1, name: 'example.Widget',
		artifacts: [{ name: 'Web', path }, { name: 'Other', path: '../never-read-this' }],
		services: [{ name: 'frontend', artifact: 'Web' }, { name: 'another-service', artifact: 'Other' }],
	}));
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), 'cospace-copack-test-')));
	stateDir = join(root, 'state');
	workspace = join(root, 'workspace');
	nodeId = run('node', 'init');
	for (const [name, path] of [['genesis', workspace], ['other', join(root, 'other')]] as const) {
		mkdirSync(join(path, '.space'), { recursive: true });
		writeFileSync(join(path, '.space', 'space.yaml'), '');
		run('space', 'add', name, path);
	}
});

afterEach(async () => {
	await Promise.all(servers.splice(0).map(server => server.stop(true)));
	rmSync(root, { recursive: true, force: true });
});

test('release snapshots one artifact and publishes the immutable bytes through signed discovery', async () => {
	// Explicit inventory must not change the root-only release workflow.
	writeFileSync(join(workspace, '.space', 'space.yaml'), 'version: 1\nmanager: manager\npackages: [never-read]\n');
	const original = Uint8Array.of(0, 0x80, 0xff, 0x20);
	const path = join(workspace, 'private-build', 'bundle.bin');
	mkdirSync(join(workspace, 'private-build'));
	writeFileSync(path, original);
	writeManifest('./private-build/bundle.bin');
	const manifestSha256 = digest(readFileSync(join(workspace, 'copack.json')));
	const releaseId = run('copack', 'release', 'genesis', 'Web');
	expect(releaseId).toMatch(/^[a-f0-9]{64}$/);
	expect(run('copack', 'release', 'genesis', 'Web')).toBe(releaseId);
	expect(load(stateDir).spaces.genesis!.publications).toEqual({});

	writeFileSync(path, 'new build');
	const nextId = run('copack', 'release', 'genesis', 'Web');
	expect(nextId).not.toBe(releaseId);
	rmSync(join(workspace, 'private-build'), { recursive: true });
	rmSync(join(workspace, 'copack.json'));
	run('publish', 'release', 'genesis', 'web', releaseId);
	run('publish', 'service', 'genesis', 'site', 'https://example.org/');
	const gateway = startNode(stateDir, load(stateDir), new Map(), '127.0.0.1', 0);
	servers.push(gateway);
	const catalog = await discover(gateway.url.href, nodeId);
	const url = `/spaces/genesis/web/releases/${releaseId}`;
	expect(catalog.spaces[0]!.publications).toEqual([
		{ id: 'web', kind: 'release', url, releaseId, package: 'example.Widget', artifact: 'Web',
			manifestSha256, sha256: digest(original), size: original.length, declaredServices: ['frontend'] },
		{ id: 'site', kind: 'service', url: 'https://example.org/' },
	]);
	expect(JSON.stringify(catalog)).not.toContain('private-build');
	const result = await fetch(new URL(url, gateway.url));
	expect(result.status).toBe(200);
	expect(result.headers.get('content-disposition')).toContain('attachment');
	const contents = new Uint8Array(await result.arrayBuffer());
	expect(contents).toEqual(original);
	const head = await fetch(new URL(url, gateway.url), { method: 'HEAD' });
	expect(head.status).toBe(200);
	expect(head.headers.get('content-length')).toBe(String(original.length));
	expect(await head.text()).toBe('');
	for (const unpublished of ['/spaces/genesis/frontend', '/spaces/genesis/web', `/spaces/genesis/web/releases/${nextId}`]) {
		expect((await fetch(new URL(unpublished, gateway.url))).status).toBe(404);
	}

	// Reusing the publication name doesn't change what its former URL can serve.
	run('publish', 'release', 'genesis', 'web', nextId);
	const restarted = startNode(stateDir, load(stateDir), new Map(), '127.0.0.1', 0);
	servers.push(restarted);
	expect((await fetch(new URL(url, restarted.url))).status).toBe(404);
	expect(await (await fetch(new URL(`/spaces/genesis/web/releases/${nextId}`, restarted.url))).text()).toBe('new build');
});

function members(packages?: unknown) {
	const config = { version: 1, manager: 'manager', ...(packages !== undefined && { packages }) };
	writeFileSync(join(workspace, '.space', 'space.yaml'), Bun.YAML.stringify(config));
}

function member(directory: string, manifest: object, native?: object) {
	const path = join(workspace, directory);
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, 'copack.json'), JSON.stringify({ version: 1, ...manifest }));
	if (native) writeFileSync(join(path, 'package.json'), JSON.stringify(native));
	return path;
}

test('zero explicit members; omitted membership preserves the legacy root inspector response', async () => {
	members();
	member('unlisted', { name: 'unlisted' });
	expect(JSON.parse(run('copack', 'list', 'genesis'))).toEqual({ packages: [] });
	expect(await inspectCopack(workspace)).toMatchObject({ packages: [] });
	writeManifest('out');
	expect(await inspectCopack(workspace)).toEqual({
		package: 'example.Widget',
		artifacts: [{ name: 'Web' }, { name: 'Other' }],
		services: [{ name: 'frontend', artifact: 'Web' }, { name: 'another-service', artifact: 'Other' }],
		status: 'Declarations only. Publication and running status were not checked.',
	});
	members([]);
	expect(await inspectCopack(workspace)).toMatchObject({ packages: [] });
});

test('lists one custom member, then multiple members with native identity and declared contributions', async () => {
	const guide = { directory: 'guide', name: 'handbook', nativeManifest: null, version: null,
		artifacts: [{ name: 'guide', path: 'unbuilt/docs.md' }], services: [], tools: [] };
	member(guide.directory, { name: guide.name, artifacts: guide.artifacts });
	members([guide.directory]);
	const state = readFileSync(join(stateDir, 'node.json'), 'utf8');
	expect(JSON.parse(run('copack', 'list', 'genesis'))).toEqual({ packages: [guide] });
	const js = { directory: 'components/mas', name: '@genesis/mas', nativeManifest: 'package.json', version: '2.1.0-beta.1',
		artifacts: [{ name: 'bin', path: 'unbuilt/index.js' }], services: [{ name: 'manager-chat', artifact: 'bin' }],
		tools: [{ name: 'tui', description: 'Open the manager terminal client.' }] };
	const path = member(js.directory, { extends: js.nativeManifest, artifacts: js.artifacts, services: js.services, tools: js.tools },
		{ name: js.name, version: js.version, dependencies: { unavailable: 'workspace:*' }, scripts: { build: 'exit 1' } });
	members([js.directory, guide.directory]);
	const inventory = { packages: [js, guide] };
	expect(JSON.parse(run('copack', 'list', 'genesis'))).toEqual(inventory);
	expect(await inspectCopack(workspace)).toMatchObject(inventory);
	writeFileSync(join(path, 'package.json'), '{"name":"@genesis/renamed"}');
	expect(await inspectCopack(workspace)).toMatchObject({ packages: [{ ...js, name: '@genesis/renamed', version: null }, guide] });
	expect(readFileSync(join(stateDir, 'node.json'), 'utf8')).toBe(state);
	expect(cli('copack', 'release', 'genesis', 'bin').err).toContain('copack.json is missing');
});

test('rejects invalid membership and duplicate directories or package names', () => {
	member('one', { name: 'same' });
	member('two', { extends: 'package.json' }, { name: 'same' });
	for (const [packages, error] of [
		[null, 'must be a list'],
		[['missing'], 'copack.json is missing'],
		[['one', 42], 'packages[1]'],
		[['one', 'one'], 'Duplicate Copack member directory'],
		[['one', 'two'], 'Duplicate Copack package name'],
	] as const) {
		members(packages);
		const result = cli('copack', 'list', 'genesis');
		expect(result.status).toBe(1);
		expect(result.out).toBe('');
		expect(result.err).toContain(error);
	}
});

test('requires a valid adjacent native manifest and rejects Copack overrides', () => {
	members(['js']);
	for (const [manifest, error] of [
		[{ extends: '../package.json' }, 'extends must be'],
		[{ extends: 'package.json' }, 'package.json is missing'],
		[{ extends: 'package.json', name: 'overridden' }, 'name must come from package.json'],
		[{ extends: 'package.json', dependencies: {} }, 'unknown property "dependencies"'],
		[{ extends: 'package.json', scripts: {} }, 'unknown property "scripts"'],
	] as const) {
		member('js', manifest);
		expect(cli('copack', 'list', 'genesis').err).toContain(error);
	}
	member('js', { extends: 'package.json' }, { version: '1.0.0' });
	expect(cli('copack', 'list', 'genesis').err).toContain('valid package name');
});

test('contains membership reads and artifact declarations inside the workspace', () => {
	const outside = join(root, 'outside');
	mkdirSync(outside);
	writeFileSync(join(outside, 'copack.json'), '{"version":1,"name":"outside"}');
	writeFileSync(join(outside, 'package.json'), '{"name":"outside"}');
	symlinkSync(outside, join(workspace, 'linked'));
	for (const path of [outside, '../outside', 'one/../../outside', '.', './one', 'one//child', 'C:\\package', 'C:/package']) {
		members([path]);
		expect(cli('copack', 'list', 'genesis').err).toContain('canonical relative path');
	}
	members(['linked']);
	expect(cli('copack', 'list', 'genesis').err).toContain('without symlinks');

	members(['one']);
	const local = member('one', { name: 'local', artifacts: [{ name: 'out', path: '../outside' }] });
	expect(cli('copack', 'list', 'genesis').err).toContain('Artifact out path');
	rmSync(join(local, 'copack.json'));
	symlinkSync(join(outside, 'copack.json'), join(local, 'copack.json'));
	expect(cli('copack', 'list', 'genesis').err).toContain('no symlinks');
	rmSync(join(local, 'copack.json'));

	member('one', { extends: 'package.json' });
	symlinkSync(join(outside, 'package.json'), join(local, 'package.json'));
	expect(cli('copack', 'list', 'genesis').err).toContain('no symlinks');

	const config = join(workspace, '.space', 'space.yaml');
	const outsideConfig = join(outside, 'space.yaml');
	writeFileSync(outsideConfig, 'version: 1\npackages: []\n');
	rmSync(config);
	symlinkSync(outsideConfig, config);
	expect(cli('copack', 'list', 'genesis').err).toContain('no symlinks');
});

test('release rejects paths outside the registered workspace, symlinks, and non-file or oversized outputs', () => {
	const outside = join(root, 'outside.txt');
	writeFileSync(outside, 'private');
	symlinkSync(outside, join(workspace, 'link'));
	symlinkSync(root, join(workspace, 'linked-parent'));
	mkdirSync(join(workspace, 'folder'));
	const big = join(workspace, 'big');
	writeFileSync(big, '');
	truncateSync(big, 32 * 1024 * 1024 + 1);
	for (const [path, error] of [
		[outside, 'workspace-relative'], ['../outside.txt', 'workspace-relative'], ['folder/../../outside.txt', 'workspace-relative'],
		['C:\\outside.txt', 'workspace-relative'], ['link', 'no symlinks'], ['linked-parent/outside.txt', 'without symlinks'],
		['folder', 'regular file'], ['missing', 'missing in the workspace'], ['big', 'exceeds'],
	] as const) {
		writeManifest(path);
		const result = cli('copack', 'release', 'genesis', 'Web');
		expect(result.status).toBe(1);
		expect(result.err).toContain(error);
	}
	expect(cli('copack', 'release', 'genesis', 'not-declared').err).toContain('Unknown Copack artifact');
	const manifest = join(workspace, 'copack.json');
	rmSync(manifest);
	symlinkSync(outside, manifest);
	expect(cli('copack', 'release', 'genesis', 'Web').err).toContain('no symlinks');
	expect(load(stateDir).spaces.genesis!.publications).toEqual({});
});

test('publish checks space scope and release integrity; the gateway refuses a corrupted blob', async () => {
	const contents = 'good';
	writeFileSync(join(workspace, 'out'), contents);
	writeManifest('out');
	const releaseId = run('copack', 'release', 'genesis', 'Web');
	expect(cli('publish', 'release', 'other', 'web', releaseId).err).toContain('does not belong to this space');
	expect(cli('publish', 'release', 'genesis', 'web', '../outside').err).toContain('lowercase SHA-256');
	expect(cli('publish', 'release', 'genesis', 'web', digest('nonexistent')).err).toContain('Unknown Copack release');
	run('publish', 'release', 'genesis', 'web', releaseId);
	const gateway = startNode(stateDir, load(stateDir), new Map(), '127.0.0.1', 0);
	servers.push(gateway);
	writeFileSync(join(stateDir, 'copack', 'blobs', digest(contents)), 'evil'); // Same size, different bytes.
	expect(cli('publish', 'release', 'genesis', 'second', releaseId).err).toContain('failed SHA-256 verification');
	expect(cli('copack', 'release', 'genesis', 'Web').err).toContain('failed SHA-256 verification');
	expect(load(stateDir).spaces.genesis!.publications.second).toBeUndefined();
	const url = new URL(`/spaces/genesis/web/releases/${releaseId}`, gateway.url);
	expect((await fetch(url)).status).toBe(404);
	expect((await fetch(url, { method: 'HEAD' })).status).toBe(404);
	writeFileSync(join(stateDir, 'copack', 'releases', releaseId), '{}');
	expect(cli('publish', 'release', 'genesis', 'second', releaseId).err).toContain('failed SHA-256 verification');
});

test('the ported parser bounds input and rejects ambiguities, execution fields, and dangling service references', () => {
	const parse = (text: string) => parseManifestBytes(Buffer.from(text));
	expect(() => parse('{"version":1,"name":"x","artifacts":[{"name":"a","pa\\u0074h":"a","path":"b"}]}')).toThrow('duplicate object key');
	expect(() => parse('{"version":1,"name":"x","command":"bun run"}')).toThrow('unknown property');
	expect(() => parse('{"version":1,"name":"x","services":[{"name":"svc","artifact":"missing"}]}')).toThrow('references unknown artifact');
	expect(() => parse('['.repeat(65) + ']'.repeat(65))).toThrow('maximum nesting depth');
	expect(() => parseManifestBytes(new Uint8Array(1024 * 1024 + 1))).toThrow('exceeds');
	expect(() => parseManifestBytes(Uint8Array.of(0xff))).toThrow('valid UTF-8');
});
