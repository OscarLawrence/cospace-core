import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeId, requireTaskWorkspace, type State, writeState } from './state';

const root = fileURLToPath(new URL('../../', import.meta.url));
const masRoot = () => resolve(Bun.env.COSPACE_MAS_DIR || join(root, 'cospace-mas'));
const kbRoot = () => resolve(Bun.env.COSPACE_KB_DIR || join(root, 'cospace-kb'));
const bind = (source: string, target: string, read_only = true) => ({ type: 'bind', source, target, read_only, bind: { create_host_path: false } });
const health = (url: string) => ({ test: ['CMD', 'bun', '-e', `if (!(await fetch(${JSON.stringify(url)})).ok) process.exit(1)`], interval: '2s', timeout: '2s', retries: 30 });
const masSetup = 'rm -rf src && cp -R /opt/mas/src . && cp /opt/mas/package.json /opt/mas/bun.lock . && bun install --frozen-lockfile';
const composeLiteral = (value: string) => value.replaceAll('$', () => '$$');

export function composeConfig(state: State) {
	const services: Record<string, unknown> = {}, networks: Record<string, unknown> = {}, volumes: Record<string, unknown> = {};
	for (const [name, space] of Object.entries(state.spaces)) {
		// Runtime resource names use the stable space ID, so reconfiguration doesn't replace storage.
		const scope = `space-${space.id}`, db = `db-${space.id}`, kb = `kb-${name}`, terminus = `terminus-${name}`;
		const storage = `${scope}-kb`, home = `${scope}-home`, modules = `${scope}-modules`;
		const taskService = `tasks-${name}`, taskUrl = `http://${taskService}:3200`;
		const { tasks } = space, workspace = composeLiteral(space.workspace);
		const masImage = Bun.env.COSPACE_MAS_IMAGE ? { image: Bun.env.COSPACE_MAS_IMAGE } : {
			image: `cospace-mas-runtime:${process.getuid?.() || 1000}-${process.getgid?.() || 1000}`,
			build: { context: masRoot(), args: { DEV_UID: String(process.getuid?.() || 1000), DEV_GID: String(process.getgid?.() || 1000) } },
		};
		const healthyKb = { [kb]: { condition: 'service_healthy' } };
		networks[scope] = {};
		networks[db] = { internal: true };
		for (const volume of [storage, home, modules]) volumes[volume] = {};
		services[terminus] = {
			image: 'terminusdb/terminusdb-server@sha256:185b24a83c4ff2ccb0a2e8eae9da953ff88d22ad79bf9d19942dd758d87612fd',
			environment: { TERMINUSDB_ADMIN_PASS: space.kbPassword },
			volumes: [`${storage}:/app/terminusdb/storage`], networks: [db],
		};
		services[kb] = {
			image: 'oven/bun:1.4.4-slim', command: ['bun', '/opt/kb/server.ts'],
			environment: { TERMINUS_URL: `http://${terminus}:6363`, TERMINUS_PASSWORD: space.kbPassword, SPACE_NAME: name,
				...(tasks && { KB_TASK_TOKEN: tasks.kbToken, KB_TASKS_REQUIRE_REVIEW: '1' }) },
			volumes: [bind(kbRoot(), '/opt/kb')], networks: [scope, db], depends_on: [terminus],
			healthcheck: health('http://127.0.0.1:3100/health'),
		};
		if (tasks) services[taskService] = {
			...masImage, init: true, working_dir: workspace,
			command: ['bun', '/opt/cospace/src/task-server.ts'],
			environment: { TERMINUS_KB_URL: `http://${kb}:3100`, KB_TASK_TOKEN: tasks.kbToken, MAS_TASK_TOKEN: tasks.masToken, TASK_WORKSPACE: workspace },
			volumes: [bind(composeLiteral(join(root, 'cospace')), '/opt/cospace'), bind(workspace, workspace, false)],
			expose: ['3200'], networks: [scope], depends_on: healthyKb, healthcheck: health(`${taskUrl}/health`),
			security_opt: ['no-new-privileges:true'],
		};
		services[`mas-${name}`] = {
			...masImage, init: true, working_dir: tasks ? workspace : '/workspace',
			command: ['sh', '-ec', tasks ? `(cd /workspace && ${masSetup}) && exec bun /workspace/src/server.ts`
				: `${masSetup} && cd /space && exec bun /workspace/src/server.ts`],
			environment: { MAS_HOST: '0.0.0.0', MAS_PORT: '3000', MAS_KB_URL: `http://${kb}:3100`,
				...(tasks && { MAS_TASK_URL: taskUrl, MAS_TASK_TOKEN: tasks.masToken }) },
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
const [, method, path, candidateId] = Bun.argv;
const response = await fetch('http://127.0.0.1:3201' + path, {
	method, redirect: 'error', proxy: '', headers: { accept: 'application/json',
		...(method === 'POST' && { 'content-type': 'application/json' }) },
	body: method === 'POST' ? JSON.stringify({ candidateId }) : undefined,
});
// Preserve the controller's full JSON, including any patch evidence, without projection or truncation.
const text = await response.text();
if (response.ok) console.log(text);
else {
	console.error('Task operator API returned HTTP ' + response.status + (text ? ': ' + text : ''));
	process.exitCode = 1;
}`;

export function operateTask(dir: string, state: State, name: string, path: string, candidateId?: string) {
	compose(dir, state, ['exec', '-T', `tasks-${name}`, 'bun', '-e', taskOperator, '--',
		candidateId === undefined ? 'GET' : 'POST', path, ...(candidateId === undefined ? [] : [candidateId])]);
}

export async function startSpaces(dir: string, state: State) {
	const backends = new Map<string, string>();
	if (!Object.keys(state.spaces).length) return backends;
	for (const space of Object.values(state.spaces)) if (space.tasks) requireTaskWorkspace(space.workspace);
	writeState(dir, 'compose.json', composeConfig(state));
	compose(dir, state, ['up', '-d']);
	await Promise.all(Object.keys(state.spaces).map(async (name) => {
		const address = compose(dir, state, ['port', `mas-${name}`, '3000'], 'pipe');
		if (!address || !/^127\.0\.0\.1:\d+$/.test(address)) throw new Error(`Missing loopback port for ${name}`);
		const url = `http://${address}`;
		for (let i = 0; i < 60; i++) {
			if (await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false)) {
				backends.set(name, url);
				return;
			}
			await Bun.sleep(1000);
		}
		throw new Error(`MAS did not become ready for ${name}; check cospace space logs ${name}`);
	}));
	return backends;
}
