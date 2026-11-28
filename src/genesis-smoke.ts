import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discover } from './manifest';
import { startNode } from './node';
import { compose, startSpaces } from './runtime';
import { load, nodeId } from './state';

const root = fileURLToPath(new URL('..', import.meta.url));
const mas = resolve(Bun.env.COSPACE_MAS_DIR || join(root, '../cospace-mas'));
const suppliedImage = Bun.env.COSPACE_MAS_IMAGE;
const scratch = await mkdtemp(join(tmpdir(), 'cospace-genesis-smoke-'));
const dir = join(scratch, 'node');
const workspace = join(scratch, 'workspace');
const env = { ...Bun.env, COSPACE_HOME: dir };
const image = `cospace-genesis-smoke:${crypto.randomUUID()}`;
const baseImage = suppliedImage || `${image}-base`;
const built: string[] = [];
let state: ReturnType<typeof load> | undefined;
let server: ReturnType<typeof startNode> | undefined;

function run(command: string[], input?: string) {
	const result = Bun.spawnSync(command, { cwd: root, env, stdin: input === undefined ? 'ignore' : Buffer.from(input), stdout: 'inherit', stderr: 'inherit' });
	if (result.exitCode !== 0) throw new Error(`Failed (${result.exitCode}): ${command.join(' ')}`);
}

function cli(args: string[], input?: string) {
	run([process.execPath, join(root, 'src/cli.ts'), ...args], input);
}

async function chat(url: URL, token: string) {
	url.protocol = 'ws:';
	const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
	try {
		return await new Promise<string>((resolve, reject) => {
			let text = '', sent = false;
			const timer = setTimeout(() => reject(new Error('Timed out waiting for the manager fixture')), 25_000);
			const fail = (message: string) => { clearTimeout(timer); reject(new Error(message)); };
			socket.onerror = () => fail('Could not connect to the manager gateway');
			socket.onclose = ({ code }) => fail(`Manager gateway closed (${code})`);
			socket.onmessage = ({ data }) => {
				const event = JSON.parse(data);
				if (event.type === 'ready' && !sent) {
					sent = true;
					socket.send(JSON.stringify({ question: 'Run the scripted KB checks' }));
				} else if (event.type === 'chunk') text += event.text;
				else if (event.type === 'error') fail(event.message);
				else if (event.type === 'done') {
					clearTimeout(timer);
					resolve(text);
				}
			};
		});
	} finally { socket.close(); }
}

try {
	if (!suppliedImage) {
		run(['docker', 'build', '-t', baseImage, '--build-arg', `DEV_UID=${process.getuid?.() || 1000}`,
			'--build-arg', `DEV_GID=${process.getgid?.() || 1000}`, mas]);
		built.push(baseImage);
	}
	run(['docker', 'build', '-t', image, '--build-arg', `MAS_IMAGE=${baseImage}`, join(root, 'fixtures/genesis')]);
	built.push(image);
	Bun.env.COSPACE_MAS_IMAGE = image;
	// The MAS image may use a different UID. It needs to persist .mas-space in this disposable workspace only.
	await mkdir(join(workspace, '.space', 'agents'), { recursive: true });
	await chmod(scratch, 0o711);
	await chmod(workspace, 0o777);
	await Bun.write(join(workspace, '.space/space.yaml'), 'version: 1\nmanager: manager\n');
	await Bun.write(join(workspace, '.space/agents/manager.md'), '---\ndescription: Genesis smoke fixture\n---\nScripted KB check.\n');
	cli(['node', 'init']);
	cli(['space', 'add', 'genesis', workspace]);
	cli(['publish', 'manager', 'genesis', 'manager']);
	state = load(dir);
	const space = state.spaces.genesis!;
	const body = `The smoke marker is ${crypto.randomUUID()}.\n`;
	const boot = async () => startNode(dir, state!, await startSpaces(dir, state!), '127.0.0.1', 0);
	const verify = async (gateway: NonNullable<typeof server>) => {
		const catalog = await discover(gateway.url.href, nodeId(state!.publicKey));
		assert.equal(catalog.spaces[0]?.id, space.id);
		const publication = catalog.spaces[0]?.publications[0];
		assert(publication?.kind === 'manager' && publication.ask && publication.chat);
		const unauthorized = await fetch(new URL(publication.ask, gateway.url), { method: 'POST' });
		assert.equal(unauthorized.status, 401);
		const [home, page, search, missing] = JSON.parse(await chat(new URL(publication.chat, gateway.url), space.token));
		assert.equal(home.page.slug, 'home');
		assert.equal(page.page.slug, 'runbook');
		assert.equal(page.page.title, 'Smoke runbook');
		assert.equal(page.page.body, body);
		assert.deepEqual(search.matches, [{ slug: 'runbook', title: 'Smoke runbook' }]);
		assert.deepEqual(missing, { error: 'Page not found' });
		assert.equal(typeof page.revision, 'string');
		assert(page.revision);
		assert.equal(home.revision, page.revision);
		assert.equal(search.revision, page.revision);
		return page.revision;
	};
	server = await boot();
	cli(['space', 'page', 'genesis', 'runbook', 'Smoke runbook'], body);
	const before = await verify(server);
	await server.stop(true);
	server = undefined;
	cli(['node', 'down']);
	server = await boot();
	assert.equal(await verify(server), before);
	console.log('Genesis smoke passed: signed catalog, gateway → MAS → real MCP → TerminusDB, and persistence across down/up. ACP agent was scripted.');
} catch (error) {
	if (state && await Bun.file(join(dir, 'compose.json')).exists()) {
		try { compose(dir, state, ['logs', '--tail', '40']); }
		catch (logsError) { console.error(logsError); }
	}
	throw error;
} finally {
	await server?.stop(true);
	try {
		if (state && await Bun.file(join(dir, 'compose.json')).exists()) compose(dir, state, ['down', '-v']);
	} finally {
		if (built.length) run(['docker', 'image', 'rm', ...built.reverse()]);
		await rm(scratch, { recursive: true, force: true });
	}
}
