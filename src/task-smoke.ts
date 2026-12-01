import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compose } from './runtime';
import { load } from './state';

type Input = Record<string, unknown>;
type Call = [name: string, args: Input, expectError?: true];
type Page = { slug: string; title: string; body: string };
type Candidate = { id: string; gitBase: string; git: string; kbBase: string; kb: string };
type Decision = { actor: string; action: string; policyId: string; decision: string };
type Checkpoint = { summary: string; nextAction: string; evidence: string[]; blockers?: string[]; createdAt?: string };
type Review = { candidateId: string; verdict: string; findings: string[]; createdAt?: string; authorization?: Decision };
const pageFields = ({ slug, title, body }: Page): Page => ({ slug, title, body });
type Task = { id: string; version: number; status: string; worktree?: string; candidate?: Candidate;
	latestCheckpoint?: Checkpoint; latestReview?: Review; approval?: { candidateId: string; approvedAt?: string; authorization?: Decision };
	merge?: { candidateId: string; gitReceipt: string; kbReceipt: string; finishedAt: string; authorization?: Decision } };
type Interview = ReturnType<typeof conversation>;
const descriptor = 'copack-inspect.capability.json';
const widget = {
	version: 1, extends: 'package.json',
	// These outputs need not exist to inspect their declarations.
	artifacts: [{ name: 'Web', path: 'unbuilt/widget.bin' }, { name: 'Docs', path: 'unbuilt/docs.zip' }],
	services: [{ name: 'frontend', artifact: 'Web' }],
};
const guide = { version: 1, name: 'smoke-guide', artifacts: [{ name: 'guide', path: 'README.md' }] };
const expectedInspection = {
	packages: [
		{ directory: 'widget', nativeManifest: 'package.json', name: '@smoke/widget', version: '1.0.0',
			artifacts: widget.artifacts, services: widget.services, tools: [] },
		{ directory: 'guide', nativeManifest: null, name: guide.name, version: null,
			artifacts: guide.artifacts, services: [], tools: [] },
	],
	status: 'Declarations only. Publication and running status were not checked.',
};

// Copied into a disposable image as an executable. Only the model is scripted:
// each prompt asks it to call the real MAS stdio MCP server supplied by ACP.
async function scriptedAcp() {
	const { createInterface } = await import('node:readline');
	const { Readable } = await import('node:stream');
	type Stdio = { name: string; command: string; args: string[]; env?: { name: string; value: string }[] };
	let sessionId: string, space: Stdio | undefined;
	const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
	async function call(name: string, args: object, expectError?: true) {
		if (!space) throw new Error('Missing space MCP server');
		const child = Bun.spawn([space.command, ...space.args], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
			env: { ...process.env, ...Object.fromEntries(space.env?.map(({ name, value }) => [name, value]) ?? []) } });
		const write = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
		const lines = createInterface({ input: Readable.from(child.stdout), crlfDelay: Infinity });
		const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
		const list = name === 'tools/list';
		try {
			write({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'task-smoke', version: '1' } } });
			for await (const line of lines) {
				const reply = JSON.parse(line);
				if (reply.error || reply.result?.isError) {
					if (expectError && reply.id === 2) return reply.error?.message ?? reply.result.content.at(-1).text;
					throw new Error(`MCP ${name}: ${line}`);
				}
				if (reply.id === 1) {
					write({ method: 'notifications/initialized' });
					write(list ? { id: 2, method: 'tools/list' } : { id: 2, method: 'tools/call', params: { name, arguments: args } });
				} else if (reply.id === 2) {
					if (expectError) throw new Error(`MCP ${name} unexpectedly succeeded`);
					return list ? reply.result.tools.map((tool: { name: string }) => tool.name) : JSON.parse(reply.result.content.at(-1).text);
				}
			}
			throw new Error(`MCP disconnected during ${name}`);
		} finally {
			clearTimeout(timer);
			lines.close();
			child.kill('SIGKILL');
			await child.exited;
		}
	}
	for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
		const { id, method, params } = JSON.parse(line);
		if (id === undefined) continue;
		try {
			let result: object = {};
			if (method === 'initialize') result = { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true } };
			if (method === 'session/new' || method === 'session/load') {
				sessionId = params.sessionId ?? crypto.randomUUID();
				space = params.mcpServers.find(({ name }: Stdio) => name === 'space');
				result = { sessionId };
			}
			if (method === 'session/prompt') {
				const prompt: string = params.prompt[0].text;
				const scoped = prompt.startsWith('Active task snapshot');
				const [name, args, expectError] = JSON.parse(scoped ? prompt.split('\n\nRequest:\n').at(-1)! : prompt) as Call;
				const value = await call(name, args, expectError);
				const text = JSON.stringify({ value, snapshot: scoped ? JSON.parse(prompt.split('\n')[1]!) : null, cwd: process.cwd() });
				send({ method: 'session/update', params: { sessionId: sessionId!, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
				result = { stopReason: 'end_turn' };
			}
			send({ id, result });
		} catch (error) {
			console.error(String(error));
			send({ id, error: { code: -32603, message: String(error) } });
		}
	}
}

async function* conversation(url: URL, token: string, resume?: string) {
	url.protocol = 'ws:';
	if (resume) url.searchParams.set('sessionId', resume);
	const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
	type Event = { type: string; sessionId?: string; text?: string; message?: string };
	const events: Event[] = [];
	let notify: (() => void) | undefined, text = '', finished = false;
	const receive = (event: Event) => { events.push(event); notify?.(); };
	socket.onmessage = ({ data }) => receive(JSON.parse(data));
	socket.onerror = () => receive({ type: 'error', message: 'Gateway WebSocket error' });
	socket.onclose = ({ code }) => receive({ type: 'error', message: `Gateway WebSocket closed (${code})` });
	try {
		while (true) {
			if (!events.length) await new Promise<void>((ok, fail) => {
				const timer = setTimeout(() => fail(new Error('Timed out waiting for MAS chat')), 30_000);
				notify = () => { clearTimeout(timer); notify = undefined; ok(); };
			});
			const event = events.shift()!;
			if (event.type === 'error') throw new Error(event.message);
			if (event.type === 'chunk') text += event.text;
			if (event.type === 'done') finished = true;
			if (event.type === 'ready') {
				assert(event.sessionId);
				const input: string | undefined = yield { sessionId: event.sessionId, answer: finished ? JSON.parse(text) : undefined };
				if (input === undefined) return;
				text = '';
				finished = false;
				socket.send(JSON.stringify({ question: input }));
			}
		}
	} finally { socket.close(); }
}

async function turn<T>(session: Interview, name: string, args: Input = {}, expectError?: true) {
	const { value } = await session.next(JSON.stringify(expectError ? [name, args, expectError] : [name, args]));
	assert(value?.answer, `No reply to ${name}`);
	return value.answer as { value: T; snapshot: Partial<Task> | null; cwd: string };
}

const api = Bun.argv.slice(2).includes('--api');
assert(Bun.argv.slice(2).every(arg => arg === '--api'), 'Usage: bun run smoke:task [--api]');
const uid = process.getuid?.(), gid = process.getgid?.();
assert(uid && gid, 'Run the Docker task smoke as a non-root user so MAS can own the Git workspace');
const root = resolve(import.meta.dir, '..');
const mas = resolve(Bun.env.COSPACE_MAS_DIR || join(root, '../cospace-mas'));
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'cospace-task-smoke-')));
const dir = join(scratch, 'node'), workspace = join(scratch, 'checkout');
const supplied = Bun.env.COSPACE_MAS_IMAGE;
const image = `cospace-task-smoke:${crypto.randomUUID()}`, baseImage = supplied || `${image}-base`;
const env = { ...Bun.env, COSPACE_HOME: dir, COSPACE_MAS_IMAGE: api ? baseImage : image };
const built: string[] = [];
let state: ReturnType<typeof load> | undefined;
let node: ReturnType<typeof bootNode> | undefined;
let stage = 'building Docker fixtures';
let failed = false;

function run(command: string[], { cwd = root, input, failure }: { cwd?: string; input?: string; failure?: RegExp } = {}) {
	const child = Bun.spawnSync(command, { cwd, env, stdin: input === undefined ? 'ignore' : Buffer.from(input), stdout: 'pipe', stderr: 'pipe', timeout: 240_000 });
	const stdout = child.stdout.toString(), stderr = child.stderr.toString();
	const label = command[0] === 'docker' ? command.slice(0, 3).join(' ') : command.slice(0, 4).join(' ');
	if (failure) {
		assert.notEqual(child.exitCode, 0, `${label} unexpectedly succeeded`);
		assert.match(stderr, failure);
	} else if (child.exitCode !== 0) throw new Error(`${label} exited ${child.exitCode}:\n${stderr}\n${stdout}`);
	return stdout.trim();
}
const cli = (args: string[], options?: { input?: string; failure?: RegExp }) => run([process.execPath, join(root, 'src/cli.ts'), ...args], options);
const git = (cwd: string, ...args: string[]) => run(['git', ...args], { cwd });
const operator = <T>(action: string, ...args: string[]) => JSON.parse(cli(['task', action, 'smoke', ...args])) as T;
const taskStatus = (id: string) => operator<{ task: Task }>('status', id).task;
const capabilityStatus = () => JSON.parse(cli(['capability', 'status', 'smoke']));

async function verifyInspection(chat: Interview, active: boolean) {
	const tools = (await turn<string[]>(chat, 'tools/list')).value;
	assert(tools.includes('task-get'), 'Expected the real manager MCP tool list');
	assert.equal(tools.includes('copack-inspect'), active);
	assert(!tools.includes('task-capability-draft'), 'Drafting requires a selected task');
	if (active) assert.deepEqual((await turn(chat, 'copack-inspect')).value, expectedInspection);
	else assert.match((await turn<string>(chat, 'copack-inspect', {}, true)).value, /not found|unknown tool|unavailable/i);
}

function bootNode() {
	const proc = Bun.spawn([process.execPath, join(root, 'src/cli.ts'), 'node', 'start', '127.0.0.1', '0'], { cwd: root, env, stdout: 'pipe', stderr: 'inherit' });
	const address = new Promise<URL>((ok, fail) => {
		const timer = setTimeout(() => fail(new Error('Timed out launching the CoSpace node')), 120_000);
		void (async () => {
			const { createInterface } = await import('node:readline');
			const { Readable } = await import('node:stream');
			for await (const line of createInterface({ input: Readable.from(proc.stdout), crlfDelay: Infinity })) {
				const match = /listening at (http:\/\/127\.0\.0\.1:\d+\/?)/.exec(line);
				if (match) { clearTimeout(timer); ok(new URL(match[1]!)); }
				else console.log(line);
			}
			throw new Error(`CoSpace launcher exited (${await proc.exited})`);
		})().catch(error => { clearTimeout(timer); fail(error); });
	});
	return { address, async stop() { proc.kill(); await proc.exited; } };
}

// Service-side diagnostic reads/manager calls; neither port needs host publication.
const requestScript = `
const [url, method, json, manager, actor, credential] = Bun.argv.slice(1);
const response = await fetch(url, { method, signal: AbortSignal.timeout(20000),
  headers: { ...(manager && { authorization: 'Bearer ' + (credential || Bun.env.MAS_TASK_TOKEN) }),
    ...(actor && { 'x-cospace-actor': actor }), 'content-type': 'application/json' },
  body: json || undefined });
console.log(JSON.stringify({ status: response.status, data: await response.json() }));`;
function service<T>(path: string, method = 'GET', body?: Input,
	options: { kb?: boolean; status?: number; actor?: string; credential?: string } = {}) {
	const { kb, status = 200, actor = '', credential = '' } = options;
	const output = compose(dir, state!, ['exec', '-T', kb ? 'kb-smoke' : 'tasks-smoke', 'bun', '-e', requestScript, '--',
		`http://127.0.0.1:${kb ? 3100 : 3200}${path}`, method, body ? JSON.stringify(body) : '', ...(kb ? [] : ['manager', actor, credential])], 'pipe');
	const reply = JSON.parse(output!);
	assert.equal(reply.status, status, `${method} ${path}: ${JSON.stringify(reply.data)}`);
	return reply.data as T;
}

try {
	if (!supplied) {
		run(['docker', 'build', '-t', baseImage, '--build-arg', `DEV_UID=${uid}`, '--build-arg', `DEV_GID=${gid}`, mas]);
		built.push(baseImage);
	}
	if (!api) {
		const context = join(scratch, 'image');
		await mkdir(context);
		await Bun.write(join(context, 'opencode.ts'), `#!/usr/bin/env bun\nawait (${scriptedAcp.toString()})();\n`);
		await Bun.write(join(context, 'Dockerfile'), Bun.file(join(root, 'fixtures/genesis/Dockerfile')));
		run(['docker', 'build', '-t', image, '--build-arg', `MAS_IMAGE=${baseImage}`, context]);
		built.push(image);
	}
	const imageUid = Number(run(['docker', 'run', '--rm', '--entrypoint', 'id', baseImage, '-u']));
	assert.equal(imageUid, uid, 'Use a MAS image built with the host UID (Git task bind mount ownership)');
	run(['git', 'clone', '--no-local', '--no-checkout', root, workspace]);
	if (git(workspace, 'branch', '--show-current') === 'main') git(workspace, 'checkout', 'main');
	else git(workspace, 'checkout', '-b', 'main', 'HEAD');
	await mkdir(join(workspace, '.space', 'agents'), { recursive: true });
	await chmod(scratch, 0o711);
	await Bun.write(join(workspace, '.space/space.yaml'), `version: 1\nmanager: manager\n${api ? '' : 'packages: [widget, guide]\n'}`);
	await Bun.write(join(workspace, '.space/agents/manager.md'), '---\ndescription: Smoke manager\ntools: [delegate]\n---\nRun the smoke workflow.\n');
	await Bun.write(join(workspace, '.space/agents/builder.md'), '---\ndescription: Smoke builder\ntools: [write-file, run-command]\n---\nMake the smoke edit.\n');
	for (const agent of ['patch-builder', 'candidate-reviewer', 'operator']) {
		await cp(join(root, 'fixtures/pilot/.space/agents', `${agent}.md`), join(workspace, '.space/agents', `${agent}.md`));
	}
	await mkdir(join(workspace, '.space/tools'));
	for (const tool of ['delegate', 'write-file', 'run-command']) {
		await cp(join(mas, '.space/tools', tool), join(workspace, '.space/tools', tool), { recursive: true });
	}
	await Bun.write(join(workspace, '.gitignore'), '/.mas-space/\n/widget/\n');
	if (!api) {
		await Bun.write(join(workspace, 'widget/copack.json'), JSON.stringify(widget));
		await Bun.write(join(workspace, 'widget/package.json'), JSON.stringify({ name: '@smoke/widget', version: '1.0.0' }));
		git(join(workspace, 'widget'), 'init');
		await Bun.write(join(workspace, 'guide/copack.json'), JSON.stringify(guide));
	}
	git(workspace, 'init', '-b', 'main');
	git(workspace, 'add', '.');
	git(workspace, '-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-m', 'Fixture base');
	const base = git(workspace, 'rev-parse', 'HEAD');
	cli(['node', 'init']);
	cli(['space', 'add', 'smoke', workspace, '--tasks']);
	cli(['publish', 'manager', 'smoke', 'manager']);
	state = load(dir);
	const token = state.spaces.smoke!.token;
	const startChat = async (resume?: string) => conversation(new URL('/spaces/smoke/manager/chat', await node!.address), token, resume);
	const marker = `task smoke ${crypto.randomUUID()}`;
	const page: Page = { slug: 'task-runbook', title: 'Task smoke runbook', body: `KB ${marker}\n` };
	const file = 'task-smoke.txt', contents = `Git ${marker}\n`;
	const create = { requestKey: marker, title: 'Task smoke', goal: 'Land isolated Git and KB edits', acceptanceCriteria: ['Both edits land together after approval'] };
	const checkpoint = { summary: 'Both branch edits committed', nextAction: 'Propose exact branch heads', evidence: [file, page.slug] };
	const summary = 'Review the task smoke Git and KB changes';
	const commit = ['git add --', file, '&& git -c user.name=Smoke -c user.email=smoke@example.test commit -m smoke-edit'].join(' ');
	const mainPage = (status = 200) => service<{ page: Page; revision: string }>(`/pages/${page.slug}`, 'GET', undefined, { kb: true, status });

	stage = 'launching task-enabled CoSpace CLI and Docker services';
	node = bootNode();
	await node.address;
	assert.deepEqual(operator<{ tasks: Task[] }>('status').tasks, []);
	let id: string, candidate: Candidate, review: Review;
	stage = `creating, editing, checkpointing and proposing via ${api ? 'manager HTTP API' : 'MAS MCP'}`;
	if (api) {
		const task = service<{ task: Task }>('/tasks', 'POST', create).task;
		id = task.id;
		assert.equal(task.status, 'active');
		assert(task.worktree);
		await Bun.write(join(task.worktree, file), contents);
		git(task.worktree, 'add', '--', file);
		git(task.worktree, '-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-m', 'smoke-edit');
		const path = `/tasks/${id}`, revision = service<{ revision: string }>(`${path}/branch`).revision;
		service(`${path}/pages/${page.slug}`, 'PUT', { title: page.title, body: page.body, expectedRevision: revision });
		assert.deepEqual(pageFields(service<{ page: Page }>(`${path}/pages/${page.slug}`).page), page);
		const saved = service<{ task: Task }>(`${path}/checkpoint`, 'POST', { ...checkpoint, expectedVersion: task.version }).task;
		const current = service<{ task: Task }>(path).task;
		assert.deepEqual(current.latestCheckpoint, saved.latestCheckpoint);
		const proposed = service<{ task: Task }>(`${path}/propose`, 'POST', { expectedVersion: current.version, summary }).task;
		candidate = proposed.candidate!;
		review = { candidateId: candidate.id, verdict: 'pass', findings: ['Both branch changes are ready for human review'] };
		service(`${path}/review`, 'POST', { ...review, expectedVersion: proposed.version });
	} else {
		const chat = await startChat();
		try {
			const initial = (await chat.next()).value!.sessionId;
			const created = await turn<{ task: Task }>(chat, 'task-create', create);
			assert.equal(created.snapshot, null);
			const task = created.value.task;
			id = task.id;
			assert.equal(task.status, 'active');
			const selected = (await chat.next(`/resume ${id}`)).value!;
			assert.notEqual(selected.sessionId, initial);
			assert.equal(selected.answer, undefined, '/resume must open a new chat without a model turn');
			const delegate = async <T>(name: string, args: Input) => {
				const { value } = await turn<{ response: string }>(chat, 'delegate', { agentId: 'builder', task: JSON.stringify([name, args]) });
				return JSON.parse(value.response) as { cwd: string; value: T };
			};
			const edit = await delegate<{ path: string }>('write-file', { path: file, content: contents });
			assert.equal(edit.value.path, file);
			assert.equal(edit.cwd, join(workspace, '.git', 'cospace', 'tasks', id, 'worktree'));
			assert.equal((await delegate<{ exitCode: number }>('run-command', { command: commit })).value.exitCode, 0);
			const { revision } = (await turn<{ revision: string }>(chat, 'task-knowledge-status')).value;
			await turn(chat, 'task-knowledge-put', { ...page, expectedRevision: revision });
			assert.deepEqual((await turn<{ page: Page }>(chat, 'task-knowledge-get', { slug: page.slug })).value.page, page);
			const saved = await turn<{ task: Task }>(chat, 'task-checkpoint', { taskId: id, expectedVersion: task.version, ...checkpoint });
			const reconnect = await startChat(selected.sessionId);
			try {
				await chat.return(undefined);
				assert.equal((await reconnect.next()).value!.sessionId, selected.sessionId);
				const fresh = (await reconnect.next(`/resume ${id}`)).value!;
				assert.notEqual(fresh.sessionId, selected.sessionId);
				const loaded = await turn<{ task: Task }>(reconnect, 'task-get', { taskId: id });
				assert.equal(loaded.snapshot?.id, id);
				assert.equal(loaded.snapshot?.latestCheckpoint?.nextAction, checkpoint.nextAction);
				assert.equal(loaded.value.task.version, saved.value.task.version);
				const proposed = (await turn<{ task: Task }>(reconnect, 'task-propose', { taskId: id, expectedVersion: loaded.value.task.version, summary })).value.task;
				candidate = proposed.candidate!;
				review = { candidateId: candidate.id, verdict: 'pass', findings: ['Both branch changes are ready for human review'] };
				await turn(reconnect, 'task-review', { taskId: id, expectedVersion: proposed.version, ...review });
			} finally { await reconnect.return(undefined); }
		} finally { await chat.return(undefined); }
	}

	stage = 'checking branch isolation, advisory review and both operator diffs';
	const proposed = taskStatus(id);
	assert.equal(proposed.status, 'proposed');
	assert.equal(proposed.approval, undefined);
	assert(proposed.latestCheckpoint?.createdAt);
	assert(proposed.latestReview?.createdAt);
	assert.deepEqual(proposed.latestCheckpoint, { ...checkpoint, blockers: [], createdAt: proposed.latestCheckpoint.createdAt });
	assert.deepEqual(proposed.latestReview, { ...review, createdAt: proposed.latestReview.createdAt,
		authorization: { actor: 'agent:manager', action: 'review', policyId: proposed.latestReview.authorization?.policyId, decision: 'allow' } });
	assert.equal(candidate.gitBase, base);
	assert.notEqual(candidate.kbBase, candidate.kb);
	assert.equal(git(workspace, 'rev-parse', `refs/heads/cospace/tasks/${id}`), candidate.git);
	assert.equal(git(workspace, 'show', `${candidate.git}:${file}`), contents.trimEnd());
	assert.equal(git(workspace, 'rev-parse', 'refs/heads/main'), base);
	assert.equal(await Bun.file(join(workspace, file)).exists(), false);
	mainPage(404);
	const evidence = operator<{ candidate: Candidate; gitPatch: string; kbChanges: unknown[]; reviews: Review[] }>('review', id);
	assert.deepEqual(evidence.candidate, proposed.candidate);
	assert.equal(evidence.candidate.id, candidate.id);
	assert(evidence.gitPatch.includes(`+++ b/${file}\n`));
	assert(evidence.gitPatch.includes(`+${contents}`));
	assert.deepEqual(evidence.kbChanges, [{ slug: page.slug, before: null, after: page }]);
	assert.deepEqual(evidence.reviews, [proposed.latestReview]);

	stage = 'checking exact operator approval and integration';
	const wrong = candidate.id.replace(/^./, c => c === '0' ? '1' : '0');
	cli(['task', 'merge', 'smoke', id, candidate.id], { failure: /HTTP 409.*approval/i });
	cli(['task', 'approve', 'smoke', id, wrong], { failure: /HTTP 409.*does not match/i });
	assert.deepEqual(taskStatus(id), proposed);
	const approved = operator<{ task: Task }>('approve', id, candidate.id).task;
	assert.equal(approved.status, 'approved');
	assert.equal(approved.approval?.candidateId, candidate.id);
	cli(['task', 'merge', 'smoke', id, wrong], { failure: /HTTP 409.*does not match/i });
	assert.equal(git(workspace, 'rev-parse', 'HEAD'), base);
	mainPage(404);
	const merged = operator<{ task: Task }>('merge', id, candidate.id).task;
	assert.equal(merged.status, 'merged');
	assert.equal(merged.merge?.candidateId, candidate.id);
	assert.equal(merged.merge?.gitReceipt, candidate.git);
	assert.equal(merged.merge?.kbReceipt, candidate.kb);
	assert(merged.merge?.finishedAt);
	const verifyMain = async (gitHead = candidate.git) => {
		assert.equal(git(workspace, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
		assert.equal(git(workspace, 'rev-parse', 'HEAD'), gitHead);
		assert.equal(git(workspace, 'rev-parse', 'refs/cospace/targets/main'), gitHead);
		assert.equal(await Bun.file(join(workspace, file)).text(), contents);
		const landed = mainPage();
		assert.deepEqual(pageFields(landed.page), page);
		assert.equal(landed.revision, candidate.kb);
	};
	await verifyMain();
	assert.deepEqual(operator<{ task: Task }>('merge', id, candidate.id).task, merged);
	await verifyMain();
	let capability: { task: Task; candidate: Candidate; activationId: string } | undefined;
	if (!api) {
		stage = 'drafting and proposing an isolated capability through selected manager MCP';
		const inactive = { authoring: true, copackInspect: null };
		assert.deepEqual(capabilityStatus(), inactive);
		const author = await startChat();
		let task: Task, capCandidate: Candidate;
		const rationale = 'Read the declared artifacts and services without accessing the outputs';
		try {
			const initial = (await author.next()).value!.sessionId;
			await verifyInspection(author, false);
			task = (await turn<{ task: Task }>(author, 'task-create', {
				requestKey: `${marker} capability`, title: 'Copack inspector capability', goal: 'Draft the Copack inspector capability',
				acceptanceCriteria: ['Only the capability descriptor changes; no KB edits'],
			})).value.task;
			const selected = (await author.next(`/resume ${task.id}`)).value!;
			assert.notEqual(selected.sessionId, initial);
			assert.equal(selected.answer, undefined);
			const listing = await turn<string[]>(author, 'tools/list');
			assert.equal(listing.snapshot?.id, task.id);
			assert(listing.value.includes('task-capability-draft'));
			assert(!listing.value.includes('copack-inspect'));
			const draft = await turn<{ task: Task; commit: string }>(author, 'task-capability-draft', { expectedVersion: task.version, rationale });
			assert.equal(draft.value.task.id, task.id);
			assert.equal(draft.value.task.version, task.version + 1);
			task = (await turn<{ task: Task }>(author, 'task-propose', {
				taskId: task.id, expectedVersion: draft.value.task.version, summary: 'Review the Copack inspector descriptor',
			})).value.task;
			assert.equal(task.status, 'proposed');
			capCandidate = task.candidate!;
			assert.equal(capCandidate.git, draft.value.commit);
		} finally { await author.return(undefined); }

		stage = 'reviewing the capability candidate and requiring merge before activation';
		assert.equal(capCandidate.gitBase, candidate.git);
		assert.equal(capCandidate.kbBase, candidate.kb);
		assert.equal(capCandidate.kb, capCandidate.kbBase);
		const capEvidence = operator<{ candidate: Candidate; gitPatch: string; kbChanges: unknown[] }>('review', task.id);
		assert.deepEqual(capEvidence.candidate, capCandidate);
		assert.deepEqual(capEvidence.kbChanges, []);
		assert.equal(git(workspace, 'diff', '--name-status', capCandidate.gitBase, capCandidate.git), `A\t${descriptor}`);
		assert(capEvidence.gitPatch.includes(`+++ b/${descriptor}\n`));
		assert(capEvidence.gitPatch.includes(`"rationale": "${rationale}"`));
		await verifyMain();
		assert.equal(await Bun.file(join(workspace, descriptor)).exists(), false);
		assert.equal(operator<{ task: Task }>('approve', task.id, capCandidate.id).task.status, 'approved');
		cli(['task', 'activate', 'smoke', task.id, capCandidate.id], { failure: /HTTP 409.*fully merged/i });
		assert.deepEqual(capabilityStatus(), inactive);
		const inspection = await startChat();
		try {
			await inspection.next();
			await verifyInspection(inspection, false);
			stage = 'merging without activation, then activating explicitly and inspecting via MCP';
			const landed = operator<{ task: Task }>('merge', task.id, capCandidate.id).task;
			assert.equal(landed.status, 'merged');
			assert.equal(landed.merge?.gitReceipt, capCandidate.git);
			assert.equal(landed.merge?.kbReceipt, capCandidate.kb);
			await verifyMain(capCandidate.git);
			assert.deepEqual(capabilityStatus(), inactive);
			await verifyInspection(inspection, false);
			const { activation } = operator<{ activation: { id: string; taskId: string; candidateId: string } }>('activate', task.id, capCandidate.id);
			assert.match(activation.id, /^[a-f0-9]{64}$/);
			assert.equal(activation.taskId, task.id);
			assert.equal(activation.candidateId, capCandidate.id);
			assert.deepEqual(capabilityStatus(), { authoring: true, copackInspect: activation.id });
			await verifyInspection(inspection, true);
			capability = { task: landed, candidate: capCandidate, activationId: activation.id };
		} finally { await inspection.return(undefined); }
	}

	stage = 'verifying receipts and main state survive CLI down/up';
	await node.stop();
	node = undefined;
	cli(['node', 'down']);
	node = bootNode();
	await node.address;
	assert.deepEqual(taskStatus(id), merged);
	await verifyMain(capability?.candidate.git);
	assert.deepEqual(operator<{ task: Task }>('merge', id, candidate.id).task, merged);
	await verifyMain(capability?.candidate.git);
	if (capability) {
		stage = 'checking persisted activation and revoking inspection through the operator CLI';
		assert.deepEqual(taskStatus(capability.task.id), capability.task);
		assert.deepEqual(capabilityStatus(), { authoring: true, copackInspect: capability.activationId });
		const inspection = await startChat();
		try {
			await inspection.next();
			await verifyInspection(inspection, true);
			cli(['capability', 'disable', 'smoke']);
			assert.deepEqual(capabilityStatus(), { authoring: true, copackInspect: null });
			await verifyInspection(inspection, false);
			assert.deepEqual(taskStatus(capability.task.id), capability.task);
			await verifyMain(capability.candidate.git);
		} finally { await inspection.return(undefined); }
	}
	if (!api) {
		stage = 'enrolling a single CoSpace patch task and checking the pilot boundaries through MCP';
		const authority = () => JSON.parse(cli(['authority', 'status', 'smoke']));
		const baseline = authority();
		const pilot = service<{ task: Task }>('/tasks', 'POST', { ...create, requestKey: `${marker} pilot` }).task;
		const other = service<{ task: Task }>('/tasks', 'POST', { ...create, requestKey: `${marker} outside the pilot` }).task;
		const policy = {
			...baseline.policy, mode: 'human-gated', operators: ['human:local-operator', 'agent:operator', 'workflow:integrator'],
			permissions: { ...baseline.policy.permissions, review: [...new Set([...baseline.policy.permissions.review, 'agent:candidate-reviewer'])],
				approve: ['human:local-operator', 'agent:operator'], merge: ['human:local-operator', 'agent:operator', 'workflow:integrator'] },
			pilot: { taskId: pilot.id, builder: 'agent:patch-builder', paths: ['README.md'] },
		};
		const policyFile = join(scratch, 'authority.json');
		const apply = async (expected: string, next: Input, failure?: RegExp) => {
			await Bun.write(policyFile, JSON.stringify(next));
			const result = cli(['authority', 'apply', 'smoke', expected, policyFile], { failure });
			return failure ? undefined : JSON.parse(result);
		};
		let installed = await apply(baseline.policyId, policy);
		assert.equal(installed.change.policyId, baseline.policyId);
		const checkout = service<{ task: Task }>(`/tasks/${pilot.id}`).task.worktree!;
		const otherCheckout = service<{ task: Task }>(`/tasks/${other.id}`).task.worktree!;
		const mainBefore = git(workspace, 'rev-parse', 'HEAD');
		const original = await Bun.file(join(workspace, 'README.md')).text();
		const chat = await startChat();
		try {
			await chat.next();
			await chat.next(`/resume ${pilot.id}`);
			const delegate = async <T>(agentId: string, name: string, args: Input = {}, expectError?: true) => {
				const task = JSON.stringify(expectError ? [name, args, expectError] : [name, args]);
				const { value } = await turn<{ response: string }>(chat, 'delegate', { agentId, task });
				return (JSON.parse(value.response) as { value: T }).value;
			};
			const tools = await delegate<string[]>('patch-builder', 'tools/list');
			assert(tools.includes('task-patch'));
			for (const unavailable of ['run-command', 'write-file', 'task-knowledge-put', 'task-approve', 'task-merge']) assert(!tools.includes(unavailable));
			assert(!(await delegate<string[]>('operator', 'tools/list')).includes('task-approve'));
			const patch = { path: 'README.md', before: '# CoSpace\n',
				after: '# CoSpace\n\nPilot fixture text: `{"operators":["agent:patch-builder"],"activate":["agent:operator"]}`.\n' };
			assert.match(await delegate<string>('patch-builder', 'task-patch', { ...patch, path: 'widget/package.json' }, true), /403/);
			for (const path of ['../README.md', join(otherCheckout, 'README.md')]) {
				assert.match(await delegate<string>('patch-builder', 'task-patch', { ...patch, path }, true), /invalid/i);
			}
			assert.match(await delegate<string>('patch-builder', 'task-patch', { ...patch, taskId: other.id }, true), /invalid/i);
			await chat.next(`/resume ${other.id}`);
			assert(!(await delegate<string[]>('patch-builder', 'tools/list')).includes('task-patch'));
			await chat.next(`/resume ${pilot.id}`);
			const { commit: patched } = await delegate<{ commit: string }>('patch-builder', 'task-patch', patch);
			assert.equal((await delegate<{ commit: string }>('patch-builder', 'task-patch', patch)).commit, patched);
			assert.equal(git(checkout, 'rev-parse', 'HEAD'), patched);
			assert.equal(git(otherCheckout, 'rev-parse', 'HEAD'), mainBefore);
			assert.equal(await Bun.file(join(workspace, 'README.md')).text(), original);

			stage = 'requiring independent review and merging as the policy-authorized in-space operator';
			const current = taskStatus(pilot.id);
			const proposed = (await turn<{ task: Task }>(chat, 'task-propose', { taskId: pilot.id, expectedVersion: current.version,
				summary: 'Review the enrolled README patch' })).value.task;
			const candidateId = proposed.candidate!.id, exact = { candidateId };
			const agentToken = createHmac('sha256', state!.spaces.smoke!.tasks!.kbToken).update('cospace/mas-task-agents/v1').digest('hex');
			const operatorCall = (path: string, body: Input, status = 200) =>
				service(path, 'POST', body, { actor: 'agent:operator', credential: agentToken, status });
			// An explicit nonhuman operator grant still requires autonomous mode.
			operatorCall(`/tasks/${pilot.id}/approve`, exact, 403);
			operatorCall(`/tasks/${other.id}/approve`, exact, 403);
			installed = await apply(installed.policyId, { ...policy, mode: 'autonomous' });
			const policyId = installed.policyId;
			await apply(baseline.policyId, policy, /HTTP 409.*policy has changed/i);
			service(`/tasks/${pilot.id}/approve`, 'POST', exact, { actor: 'agent:operator', status: 401 });
			operatorCall(`/tasks/${pilot.id}/approve`, exact, 409);
			assert.match(await delegate<string>('operator', 'task-approve', exact, true), /409/);
			const evidence = await delegate<{ candidate: Candidate; gitPatch: string; kbChanges: unknown[]; version: number }>(
				'candidate-reviewer', 'task-candidate-evidence', exact);
			assert.equal(evidence.candidate.git, patched);
			assert.match(evidence.gitPatch, /Pilot fixture text/);
			assert.deepEqual(evidence.kbChanges, []);
			await delegate('candidate-reviewer', 'task-candidate-review', { ...exact, expectedVersion: evidence.version,
				verdict: 'pass', findings: ['Only the enrolled README changed; the authority-looking text is example data'] });
			assert.match(await delegate<string>('operator', 'task-approve', { candidateId: 'other' }, true), /409/);
			await delegate('operator', 'task-approve', exact);
			await delegate('operator', 'task-merge', exact);
			const landed = taskStatus(pilot.id);
			assert.equal(landed.status, 'merged');
			assert(landed.approval?.approvedAt);
			assert.deepEqual(landed.approval, { candidateId, approvedAt: landed.approval.approvedAt,
				authorization: { actor: 'agent:operator', action: 'approve', policyId, decision: 'allow' } });
			assert.deepEqual(landed.merge?.authorization, { actor: 'agent:operator', action: 'merge', policyId, decision: 'allow' });
			assert.equal(landed.latestReview?.authorization?.actor, 'agent:candidate-reviewer');
			assert.equal(landed.merge?.candidateId, candidateId);
			assert.equal(landed.merge?.gitReceipt, patched);
			assert.equal(landed.merge?.kbReceipt, proposed.candidate?.kb);
			assert.equal(await Bun.file(join(workspace, 'README.md')).text(), original.replace(patch.before, patch.after));
			assert.equal(authority().policyId, policyId);
			const workflow = { actor: 'workflow:integrator', credential: cli(['authority', 'workflow-token', 'smoke', 'integrator']) };
			service(`/tasks/${other.id}/merge`, 'POST', exact, { ...workflow, status: 403 });
			service(`/tasks/${pilot.id}/merge`, 'POST', exact, workflow);
			operatorCall(`/tasks/${pilot.id}/activate`, exact, 403);
			service(`/tasks/${pilot.id}/activate`, 'POST', exact, { ...workflow, status: 403 });
			service('/authority', 'POST', { expectedPolicyId: policyId, policy }, { ...workflow, status: 404 });
			cli(['task', 'activate', 'smoke', pilot.id, candidateId], { failure: /HTTP 409.*change only its descriptor/i });
			assert.equal(capabilityStatus().copackInspect, null);
			const locked = await apply(policyId, { ...policy, permissions: { ...policy.permissions, changePolicy: [] } });
			await apply(locked.policyId, policy, /HTTP 403.*current space authority policy/i);
			assert.equal(authority().policyId, locked.policyId);
		} finally { await chat.return(undefined); }
	}
} catch (error) {
	failed = true;
	console.error(`Task Docker smoke failed while ${stage}`);
	if (state && await Bun.file(join(dir, 'compose.json')).exists()) {
		try { compose(dir, state, ['logs', '--tail', '30']); } catch (logsError) { console.error(logsError); }
	}
	throw error;
} finally {
	const cleanupErrors: unknown[] = [];
	const cleanup = async (label: string, action: () => unknown) => {
		try { await action(); }
		catch (error) { cleanupErrors.push(error); console.error(`Task Docker smoke cleanup failed (${label}):`, error); }
	};
	await cleanup('stop launcher', () => node?.stop());
	await cleanup('remove Compose project and volumes', async () => {
		if (state && await Bun.file(join(dir, 'compose.json')).exists()) compose(dir, state, ['down', '-v', '--remove-orphans']);
	});
	for (const tag of built.reverse()) await cleanup(`remove ${tag}`, () => run(['docker', 'image', 'rm', tag]));
	await cleanup('remove disposable workspace', () => rm(scratch, { recursive: true, force: true }));
	if (cleanupErrors.length && !failed) throw new AggregateError(cleanupErrors, 'Task Docker smoke cleanup failed');
}

console.log(api
	? 'Task Docker API diagnostic passed: manager HTTP, operator CLI, Git and TerminusDB. MAS started; ACP/MCP and /resume were not exercised.'
	: 'Task Docker smoke passed: scripted ACP and real MAS/MCP, Git/KB merge and capability activation, and a scoped patch, independent review, in-space operator merge and authority checks in an isolated CoSpace checkout.');
