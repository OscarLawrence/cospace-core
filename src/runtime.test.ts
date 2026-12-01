import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeConfig } from './runtime';
import { load, requireTaskWorkspace } from './state';

function fixture(run: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), 'cospace-runtime-'));
	try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function workspace(dir: string, name: string) {
	const root = join(dir, name);
	mkdirSync(join(root, '.space'), { recursive: true });
	writeFileSync(join(root, '.space', 'space.yaml'), 'version: 1\nmanager: manager\n');
	return root;
}

function git(root: string, ...args: string[]) {
	const cmd = Bun.spawnSync(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: root, stderr: 'pipe' });
	if (cmd.exitCode !== 0) throw new Error(cmd.stderr.toString());
}

test('task workspace must be an ordinary Git top-level checked out on main with a commit', () => fixture(dir => {
	const root = workspace(dir, 'workspace');
	expect(() => requireTaskWorkspace(root)).toThrow('real, local .git');
	git(root, 'init', '-b', 'main');
	expect(() => requireTaskWorkspace(root)).toThrow('initial commit');
	git(root, 'add', '.space');
	git(root, 'commit', '-m', 'Initial commit');
	expect(() => requireTaskWorkspace(root)).not.toThrow();
	git(root, 'checkout', '--detach');
	expect(() => requireTaskWorkspace(root)).toThrow('main checked out');
	git(root, 'checkout', 'main');
	const nested = workspace(root, 'nested');
	expect(() => requireTaskWorkspace(nested)).toThrow('real, local .git');
	git(root, 'worktree', 'add', '--detach', join(dir, 'linked'), 'HEAD');
	expect(() => requireTaskWorkspace(join(dir, 'linked'))).toThrow('real, local .git');
	const linked = workspace(dir, 'symlinked');
	symlinkSync(join(root, '.git'), join(linked, '.git'));
	expect(() => requireTaskWorkspace(linked)).toThrow('real, local .git');
}));

test('task opt-in preserves registry and storage and segregates credentials and mounts', () => fixture(dir => {
	const home = join(dir, 'node');
	const root = workspace(dir, 'workspace with spaces');
	git(root, 'init', '-b', 'main');
	git(root, 'add', '.space');
	git(root, 'commit', '-m', 'Initial commit');
	const env: NodeJS.ProcessEnv = { ...Bun.env, COSPACE_HOME: home };
	const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, 'cli.ts'), ...args], { env, stderr: 'pipe' });
	for (const args of [['node', 'init'], ['space', 'add', 'registered', root], ['publish', 'manager', 'registered', 'agent']]) {
		expect(cli(...args).exitCode).toBe(0);
	}
	const before = load(home);
	const oldConfig = composeConfig(before);
	expect(oldConfig.services['tasks-registered']).toBeUndefined();
	expect(oldConfig.services['mas-registered']).toMatchObject({ working_dir: '/workspace', volumes: expect.arrayContaining([expect.objectContaining({ source: root, target: '/space' })]) });
	expect(cli('space', 'enable-tasks', 'registered').exitCode).toBe(0);
	const after = load(home);
	const { tasks, ...registered } = after.spaces.registered!;
	expect(registered).toEqual(before.spaces.registered!);
	expect(tasks!.kbToken).not.toBe(tasks!.masToken);
	expect(cli('space', 'enable-tasks', 'registered').exitCode).toBe(0);
	expect(load(home)).toEqual(after);
	const config = composeConfig(after);
	expect(config.volumes).toEqual(oldConfig.volumes);
	const mas = config.services['mas-registered'] as any;
	const controller = config.services['tasks-registered'] as any;
	const kb = config.services['kb-registered'] as any;
	const db = config.services['terminus-registered'] as any;
	expect(mas).toMatchObject({ working_dir: root, environment: { MAS_TASK_TOKEN: tasks!.masToken, MAS_TASK_URL: 'http://tasks-registered:3200' },
		depends_on: { 'tasks-registered': { condition: 'service_healthy' } } });
	expect(controller).toMatchObject({ image: mas.image, working_dir: root, environment: { MAS_TASK_TOKEN: tasks!.masToken, KB_TASK_TOKEN: tasks!.kbToken, TASK_WORKSPACE: root, TERMINUS_KB_URL: 'http://kb-registered:3100' },
		command: ['bun', '/opt/cospace/src/task-server.ts'] });
	expect(controller.ports).toBeUndefined();
	expect(controller.volumes).toContainEqual(expect.objectContaining({ target: '/opt/cospace', read_only: true }));
	for (const service of [mas, controller]) {
		expect(service.volumes.filter((mount: { source: string }) => mount.source === root)).toEqual([
			{ type: 'bind', source: root, target: root, read_only: false, bind: { create_host_path: false } },
		]);
		expect(service.networks).not.toContain(db.networks[0]);
	}
	expect(mas.environment.KB_TASK_TOKEN).toBeUndefined();
	expect(kb.environment.MAS_TASK_TOKEN).toBeUndefined();
	expect(kb.environment.KB_TASK_TOKEN).toBe(tasks!.kbToken);
	expect(config.networks[db.networks[0]]).toEqual({ internal: true });

	const fresh = workspace(dir, 'fresh');
	expect(cli('space', 'add', 'fresh', fresh, '--tasks').exitCode).toBe(1);
	expect(load(home)).toEqual(after);
	git(fresh, 'init', '-b', 'main');
	git(fresh, 'add', '.space');
	git(fresh, 'commit', '-m', 'Initial commit');
	expect(cli('space', 'add', 'fresh', fresh, '--tasks').exitCode).toBe(0);
	expect(load(home).spaces.fresh!.tasks).toBeDefined();

	// Probe the CLI-to-Compose boundary without a running project.
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	writeFileSync(join(bin, 'docker'), `#!${process.execPath}\nconsole.log(JSON.stringify(Bun.argv.slice(2)));\n`, { mode: 0o755 });
	env.PATH = `${bin}:${Bun.env.PATH}`;
	const candidate = '--candidate "quoted"';
	const status = ['task', 'status', 'registered'];
	const review = ['task', 'review', 'registered', 'task-id'];
	for (const [command, request] of [
		[status, ['GET', '/tasks']], [[...status, 'task-id'], ['GET', '/tasks/task-id']],
		[review, ['GET', '/tasks/task-id/review']],
		...['approve', 'merge'].map(action => [['task', action, 'registered', 'task-id', candidate], ['POST', `/tasks/task-id/${action}`, candidate]]),
	] as [string[], string[]][]) {
		const result = cli(...command);
		expect(result.exitCode).toBe(0);
		const args = JSON.parse(result.stdout.toString());
		expect(args.slice(5, 10)).toEqual(['exec', '-T', 'tasks-registered', 'bun', '-e']);
		expect(args[10]).toContain('http://127.0.0.1:3201');
		expect(args[10]).not.toContain(candidate);
		expect(args.slice(11)).toEqual(['--', ...request]);
	}
}));
