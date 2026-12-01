import { createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collaboratorHashes } from './collaborator';
import { nodeId, requireTaskWorkspace, type State, writeState } from './state';

const root = fileURLToPath(new URL('../../', import.meta.url));
const masRoot = () => resolve(Bun.env.COSPACE_MAS_DIR || join(root, 'cospace-mas'));
const kbRoot = () => resolve(Bun.env.COSPACE_KB_DIR || join(root, 'cospace-kb'));
const bind = (source: string, target: string, read_only = true) => ({ type: 'bind', source, target, read_only, bind: { create_host_path: false } });
const health = (url: string) => ({ test: ['CMD', 'bun', '-e', `if (!(await fetch(${JSON.stringify(url)})).ok) process.exit(1)`], interval: '2s', timeout: '2s', retries: 30 });
const masSetup = 'rm -rf src && cp -R /opt/mas/src . && cp /opt/mas/package.json /opt/mas/bun.lock . && bun install --frozen-lockfile';
const composeLiteral = (value: string) => value.replaceAll('$', () => '$$');

const capabilityDir = (dir: string, spaceId: string) => resolve(dir, 'capabilities', spaceId);

export function composeConfig(state: State, dir?: string) {
	const services: Record<string, unknown> = {}, networks: Record<string, unknown> = {}, volumes: Record<string, unknown> = {};
	for (const [name, space] of Object.entries(state.spaces)) {
		// Runtime resource names use the stable space ID, so reconfiguration doesn't replace storage.
		const scope = `space-${space.id}`, db = `db-${space.id}`, kb = `kb-${name}`, terminus = `terminus-${name}`;
		const bootstrap = `kb-bootstrap-${name}`;
		const storage = `${scope}-kb`, home = `${scope}-home`, modules = `${scope}-modules`;
		const taskService = `tasks-${name}`, taskUrl = `http://${taskService}:3200`;
		const { tasks } = space, workspace = composeLiteral(space.workspace);
		const agentToken = tasks && createHmac('sha256', tasks.kbToken).update('cospace/mas-task-agents/v1').digest('hex');
		const capabilityMount = tasks && dir ? bind(composeLiteral(capabilityDir(dir, space.id)), '/var/lib/cospace-capabilities', false) : undefined;
		const masImage = Bun.env.COSPACE_MAS_IMAGE ? { image: Bun.env.COSPACE_MAS_IMAGE } : {
			image: `cospace-mas-runtime:${process.getuid?.() || 1000}-${process.getgid?.() || 1000}`,
			build: { context: masRoot(), args: { DEV_UID: String(process.getuid?.() || 1000), DEV_GID: String(process.getgid?.() || 1000) } },
		};
		const healthyKb = { [kb]: { condition: 'service_healthy' } };
		// Derive a stable service credential without exposing the random administrator key to KB runtime.
		const kbEnv = { TERMINUS_URL: `http://${terminus}:6363`, TERMINUS_SPACE_ORG: scope,
			TERMINUS_PASSWORD: createHmac('sha256', space.kbPassword).update(`cospace/terminus-kb/v1/${space.id}`).digest('hex') };
		const kbImage = 'oven/bun:1.4.4-slim', kbMount = bind(kbRoot(), '/opt/kb');
		networks[scope] = {};
		networks[db] = { internal: true };
		for (const volume of [storage, home, modules]) volumes[volume] = {};
		services[terminus] = {
			image: 'terminusdb/terminusdb-server@sha256:185b24a83c4ff2ccb0a2e8eae9da953ff88d22ad79bf9d19942dd758d87612fd',
			environment: { TERMINUSDB_ADMIN_PASS: composeLiteral(space.kbPassword) },
			volumes: [`${storage}:/app/terminusdb/storage`], networks: [db],
		};
		services[bootstrap] = {
			image: kbImage, command: ['bun', '/opt/kb/bootstrap.ts'],
			environment: { ...kbEnv, TERMINUS_ADMIN_PASSWORD: composeLiteral(space.kbPassword) },
			volumes: [kbMount], networks: [db], depends_on: [terminus],
		};
		services[kb] = {
			image: kbImage, command: ['bun', '/opt/kb/server.ts'],
			environment: { ...kbEnv, SPACE_NAME: name,
				...(tasks && { KB_TASK_TOKEN: tasks.kbToken, KB_TASKS_REQUIRE_REVIEW: '1' }) },
			volumes: [kbMount], networks: [scope, db], depends_on: { [terminus]: { condition: 'service_started' },
				[bootstrap]: { condition: 'service_completed_successfully' } },
			healthcheck: health('http://127.0.0.1:3100/health'),
			// The KB listener also has internal routes. Only expose it on a trusted local host.
			...(collaboratorHashes(space).length > 0 && { ports: ['127.0.0.1::3100'] }),
		};
		if (tasks) services[taskService] = {
			...masImage, init: true, working_dir: workspace,
			command: ['bun', '/opt/cospace/src/task-server.ts'],
			environment: { TERMINUS_KB_URL: `http://${kb}:3100`, KB_TASK_TOKEN: tasks.kbToken, MAS_TASK_TOKEN: tasks.masToken,
				MAS_TASK_AGENT_TOKEN: agentToken, TASK_WORKSPACE: workspace,
				...(capabilityMount && { TASK_CAPABILITY_DIR: capabilityMount.target }) },
			volumes: [bind(composeLiteral(join(root, 'cospace')), '/opt/cospace'), bind(workspace, workspace, false), ...(capabilityMount ? [capabilityMount] : [])],
			expose: ['3200'], networks: [scope], depends_on: healthyKb, healthcheck: health(`${taskUrl}/health`),
			security_opt: ['no-new-privileges:true'],
		};
		services[`mas-${name}`] = {
			...masImage, init: true, working_dir: tasks ? workspace : '/workspace',
			command: ['sh', '-ec', tasks ? `(cd /workspace && ${masSetup}) && exec bun /workspace/src/server.ts`
				: `${masSetup} && cd /space && exec bun /workspace/src/server.ts`],
			environment: { MAS_HOST: '0.0.0.0', MAS_PORT: '3000', MAS_KB_URL: `http://${kb}:3100`,
				...(tasks && { MAS_TASK_URL: taskUrl, MAS_TASK_TOKEN: tasks.masToken, MAS_TASK_AGENT_TOKEN: agentToken }) },
			volumes: [bind(masRoot(), '/opt/mas'), bind(workspace, tasks ? workspace : '/space', false),
				`${modules}:/workspace/node_modules`, `${home}:/home/dev`],
			ports: ['127.0.0.1::3000'], networks: [scope],
			depends_on: { ...healthyKb, ...(tasks && { [taskService]: { condition: 'service_healthy' } }) },
			security_opt: ['no-new-privileges:true'],
		};
	}
	return { services, networks, volumes };
}

export function compose(dir: string, state: State, args: string[], io: 'inherit' | 'pipe' = 'inherit') {
	const child = Bun.spawnSync(['docker', 'compose', '-p', `cospace-${nodeId(state.publicKey).slice(0, 16)}`,
		'-f', join(dir, 'compose.json'), ...args], { stdout: io, stderr: 'inherit', stdin: io });
	if (child.exitCode !== 0) throw new Error(`Docker Compose ${args[0]} failed`);
	return child.stdout?.toString().trim();
}

// Keep code and destination static. Identifiers are passed as argv, never as shell or JS source.
const taskOperator = `
const [, method, path, argument] = Bun.argv;
const response = await fetch('http://127.0.0.1:3201' + path, {
	method, redirect: 'error', proxy: '', headers: { accept: 'application/json',
		...(argument !== undefined && { 'content-type': 'application/json' }) },
	body: argument === undefined ? undefined : path === '/authority' ? argument : JSON.stringify({ candidateId: argument }),
});
// Preserve the controller's full JSON, including any patch evidence, without projection or truncation.
const text = await response.text();
if (response.ok) console.log(text);
else {
	console.error('Task operator API returned HTTP ' + response.status + (text ? ': ' + text : ''));
	process.exitCode = 1;
}`;

export function operateTask(dir: string, state: State, name: string, path: string, candidateId?: string, method = candidateId === undefined ? 'GET' : 'POST') {
	compose(dir, state, ['exec', '-T', `tasks-${name}`, 'bun', '-e', taskOperator, '--',
		method, path, ...(candidateId === undefined ? [] : [candidateId])]);
}

export async function startSpaces(dir: string, state: State, knowledgeBackends?: Map<string, string>) {
	const backends = new Map<string, string>();
	if (!Object.keys(state.spaces).length) return backends;
	for (const space of Object.values(state.spaces)) if (space.tasks) {
		requireTaskWorkspace(space.workspace);
		mkdirSync(capabilityDir(dir, space.id), { recursive: true, mode: 0o700 });
	}
	writeState(dir, 'compose.json', composeConfig(state, dir));
	compose(dir, state, ['up', '-d']);
	const loopback = (service: string, port: string) => {
		const address = compose(dir, state, ['port', service, port], 'pipe');
		if (!address || !/^127\.0\.0\.1:\d+$/.test(address)) throw new Error(`Missing loopback port for ${service}`);
		return `http://${address}`;
	};
	await Promise.all(Object.entries(state.spaces).map(async ([name, space]) => {
		const url = loopback(`mas-${name}`, '3000');
		for (let i = 0; i < 60; i++) {
			if (await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false)) {
				if (knowledgeBackends && collaboratorHashes(space).length) knowledgeBackends.set(name, loopback(`kb-${name}`, '3100'));
				backends.set(name, url);
				return;
			}
			await Bun.sleep(1000);
		}
		throw new Error(`MAS did not become ready for ${name}; check cospace space logs ${name}`);
	}));
	return backends;
}
