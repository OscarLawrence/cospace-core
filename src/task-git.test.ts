import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TaskGit } from './task-git';

const fixtures: string[] = [];
const target = 'refs/cospace/targets/main';

function git(cwd: string, ...args: string[]) {
	const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return result.stdout.toString().trim();
}

function fixture(format = 'sha1') {
	const cwd = mkdtempSync(join(tmpdir(), 'cospace task git-'));
	fixtures.push(cwd);
	git(cwd, 'init', '-b', 'main', `--object-format=${format}`);
	git(cwd, 'config', 'user.name', 'Task Git Test');
	git(cwd, 'config', 'user.email', 'task-git@example.invalid');
	const base = commit(cwd, 'base');
	return { cwd, base, tasks: new TaskGit(cwd) };
}

function commit(cwd: string, contents: string) {
	writeFileSync(join(cwd, 'file.txt'), contents);
	git(cwd, 'add', '--', 'file.txt');
	git(cwd, 'commit', '-m', contents);
	return git(cwd, 'rev-parse', 'HEAD');
}

afterEach(() => {
	for (const cwd of fixtures.splice(0)) rmSync(cwd, { force: true, recursive: true });
});

test('provisions an independent worktree, preserves edits on retry, and lands without touching checked-out main', async () => {
	const { cwd, base, tasks } = fixture();
	expect(tasks.main()).toBe(base);
	await tasks.create('ticket_1', base);
	const worktree = tasks.worktree('ticket_1');
	expect(tasks.head('ticket_1')).toBe(base);
	const candidate = commit(worktree, 'approved');
	writeFileSync(join(worktree, 'draft.txt'), 'keep this');
	writeFileSync(join(cwd, 'file.txt'), 'local main edit');
	const reopened = new TaskGit(cwd);
	await reopened.create('ticket_1', base);
	expect(reopened.worktree('ticket_1')).toBe(worktree);
	expect(readFileSync(join(worktree, 'draft.txt'), 'utf8')).toBe('keep this');
	reopened.verify('ticket_1', base, candidate);
	await reopened.merge('ticket_1', base, candidate);
	expect(reopened.main()).toBe(candidate);
	expect(git(cwd, 'rev-parse', 'HEAD')).toBe(base);
	expect(git(cwd, 'diff', '--cached')).toBe('');
	expect(readFileSync(join(cwd, 'file.txt'), 'utf8')).toBe('local main edit');
	expect(() => reopened.promote(base, candidate)).toThrow(/clean tracked worktree and index/);
	git(cwd, 'restore', '--', 'file.txt');
	reopened.promote(base, candidate);
	expect(git(cwd, 'rev-parse', 'HEAD')).toBe(candidate);
	await reopened.create('ticket_1', base);
});

test('receipt replays after further landings and worktree removal, including KB-only tasks', async () => {
	const { cwd, base, tasks } = fixture();
	await tasks.create('kb', base);
	tasks.verify('kb', base, base);
	await tasks.merge('kb', base, base);
	expect(tasks.main()).toBe(base);
	await tasks.create('next', base);
	const candidate = commit(tasks.worktree('next'), 'next');
	await tasks.merge('next', base, candidate);
	git(cwd, 'worktree', 'remove', tasks.worktree('kb'));
	const reopened = new TaskGit(cwd);
	await reopened.merge('kb', base, base);
	await reopened.merge('next', base, candidate);
	expect(reopened.main()).toBe(candidate);
	await expect(reopened.merge('kb', base, candidate)).rejects.toThrow(/different receipt/);
});

test('rejects spoofed, stale, and diverged candidates even when the target equals the requested candidate', async () => {
	const { cwd, base, tasks } = fixture();
	await tasks.create('one', base);
	await tasks.create('two', base);
	const one = tasks.worktree('one');
	const two = tasks.worktree('two');
	const first = commit(one, 'first');
	const second = commit(two, 'second');
	expect(() => tasks.verify('one', base, second)).toThrow(/exact task head/);
	expect(() => tasks.verify('one', base, 'HEAD')).toThrow(/full Git commit ID/);
	expect(() => tasks.verify('one', second, first)).toThrow(/provisioned task base/);
	const orphan = git(cwd, 'commit-tree', `${base}^{tree}`, '-m', 'unrelated');
	git(one, 'reset', '--hard', orphan);
	expect(() => tasks.verify('one', base, orphan)).toThrow(/not a fast-forward/);
	git(one, 'reset', '--hard', first);
	git(two, 'reset', '--hard', first);
	await tasks.merge('one', base, first);
	await expect(tasks.merge('two', base, first)).rejects.toThrow(/Stale Git base/);
	await expect(tasks.create('stale', base)).rejects.toThrow(/Stale Git base/);
});

test('pins a named target and uses full SHA-256 IDs where configured', async () => {
	const { cwd, base } = fixture('sha256');
	const release = new TaskGit(cwd, 'release');
	expect(release.main()).toBe(base);
	await release.create('release_1', base);
	const moved = commit(cwd, 'main moved');
	const genesis = new TaskGit(cwd);
	expect(genesis.main()).toBe(moved);
	await expect(genesis.create('release_1', base)).rejects.toThrow(/different Git target/);
	await expect(release.create('release_1', moved)).rejects.toThrow(/different Git base/);
	await expect(release.create('../escape', base)).rejects.toThrow(/Invalid TaskGit task ID/);
	expect(() => new TaskGit(cwd, 'refs/heads/trunk')).toThrow(/Invalid TaskGit target/);
	const candidate = commit(release.worktree('release_1'), 'release candidate');
	await release.merge('release_1', base, candidate);
	expect(candidate).toHaveLength(64);
	expect(git(cwd, 'rev-parse', 'refs/cospace/targets/release')).toBe(candidate);
	expect(genesis.main()).toBe(moved);
});

test('new Genesis tasks require a clean main at the integration baseline', async () => {
	const { cwd, base, tasks } = fixture();
	expect(tasks.main()).toBe(base);
	git(cwd, 'switch', '-c', 'other');
	await expect(tasks.create('wrong_branch', base)).rejects.toThrow(/refs\/heads\/main/);
	git(cwd, 'switch', '--detach', base);
	expect(() => tasks.checkMain(base)).toThrow(/refs\/heads\/main/);
	git(cwd, 'switch', 'main');
	writeFileSync(join(cwd, 'file.txt'), 'local');
	expect(() => tasks.checkMain(base)).toThrow(/clean tracked worktree and index/);
	git(cwd, 'add', '--', 'file.txt');
	await expect(tasks.create('dirty', base)).rejects.toThrow(/clean tracked worktree and index/);
	git(cwd, 'restore', '--staged', '--worktree', '--', 'file.txt');
	git(cwd, 'update-index', '--assume-unchanged', '--', 'file.txt');
	writeFileSync(join(cwd, 'file.txt'), 'hidden local edit');
	expect(() => tasks.checkMain(base)).toThrow(/assume-unchanged/);
	git(cwd, 'update-index', '--no-assume-unchanged', '--', 'file.txt');
	git(cwd, 'restore', '--', 'file.txt');
	const moved = commit(cwd, 'local commit');
	await expect(tasks.create('wrong_head', base)).rejects.toThrow(/HEAD does not match/);
	expect(git(cwd, 'for-each-ref', 'refs/cospace/tasks')).toBe('');
	expect(() => tasks.checkMain(base, moved)).not.toThrow();
	expect(() => tasks.checkMain('HEAD')).toThrow(/full Git commit ID/);
});

test('promotes only a landed candidate, without hooks, and can replay on a clean candidate', async () => {
	const { cwd, base, tasks } = fixture();
	const sibling = join(cwd, 'sibling repo');
	mkdirSync(sibling);
	expect(() => new TaskGit(sibling)).toThrow(/workspace must be the Git worktree root/);
	git(sibling, 'init');
	writeFileSync(join(sibling, 'local.txt'), 'leave alone');
	await tasks.create('ticket', base);
	const candidate = commit(tasks.worktree('ticket'), 'candidate');
	expect(() => tasks.promote(base, candidate)).toThrow(/integration target/);
	await tasks.merge('ticket', base, candidate);
	expect(git(cwd, 'rev-parse', target)).toBe(candidate);
	const receipt = 'refs/cospace/tasks/ticket/receipt';
	expect(JSON.parse(git(cwd, 'cat-file', 'blob', receipt))).toEqual({ target, base, candidate });
	expect(git(cwd, 'rev-parse', 'HEAD')).toBe(base);
	await expect(tasks.create('pending', candidate)).rejects.toThrow(/HEAD does not match/);
	const marker = join(cwd, 'hook-ran');
	writeFileSync(join(cwd, '.git', 'hooks', 'post-merge'), '#!/bin/sh\ntouch hook-ran\n', { mode: 0o755 });
	tasks.promote(base, candidate);
	new TaskGit(cwd).promote(base, candidate);
	expect(git(cwd, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
	expect(git(cwd, 'rev-parse', 'HEAD')).toBe(candidate);
	expect(readFileSync(join(cwd, 'file.txt'), 'utf8')).toBe('candidate');
	expect(readFileSync(join(sibling, 'local.txt'), 'utf8')).toBe('leave alone');
	expect(existsSync(marker)).toBe(false);
	await tasks.create('pending', candidate);
});

test('Git refuses promotion over untracked and ignored files and promotion can be retried', async () => {
	const { cwd, base, tasks } = fixture();
	await tasks.create('ticket', base);
	const path = tasks.worktree('ticket');
	writeFileSync(join(path, 'collision.txt'), 'approved');
	git(path, 'add', '--', 'collision.txt');
	git(path, 'commit', '-m', 'add collision');
	const candidate = tasks.head('ticket');
	await tasks.merge('ticket', base, candidate);
	const collision = join(cwd, 'collision.txt');
	writeFileSync(collision, 'operator file');
	for (const ignored of [false, true]) {
		if (ignored) writeFileSync(join(cwd, '.git', 'info', 'exclude'), '/collision.txt\n');
		expect(() => tasks.checkMain(base)).not.toThrow();
		expect(() => tasks.promote(base, candidate)).toThrow(/would be overwritten/);
		expect(readFileSync(collision, 'utf8')).toBe('operator file');
		expect(git(cwd, 'rev-parse', 'HEAD')).toBe(base);
		expect(tasks.main()).toBe(candidate);
	}
	await tasks.merge('ticket', base, candidate);
	rmSync(collision);
	tasks.promote(base, candidate);
	expect(readFileSync(collision, 'utf8')).toBe('approved');
});

test('review diff uses exact commit IDs, disables configured helpers, and refuses oversize output', async () => {
	const { cwd, base, tasks } = fixture();
	await tasks.create('ticket', base);
	const path = tasks.worktree('ticket');
	const candidate = commit(path, 'review me');
	writeFileSync(join(cwd, '.git', 'info', 'attributes'), 'file.txt diff=review\n');
	git(cwd, 'config', 'diff.external', 'false');
	git(cwd, 'config', 'diff.review.textconv', 'false');
	expect(tasks.diff(base, candidate)).toContain('+review me\n');
	expect(tasks.diff(base, base)).toBe('');
	expect(() => tasks.diff(base, '--output=oops')).toThrow(/full Git commit ID/);
	writeFileSync(join(path, 'large.txt'), 'large review line\n'.repeat(10_000));
	git(path, 'add', '--', 'large.txt');
	git(path, 'commit', '-m', 'large review');
	expect(() => tasks.diff(base, tasks.head('ticket'))).toThrow(/output limit/);
});

test('documentation edits commit only the selected worktree and reject outside paths and nested checkouts', async () => {
	const { cwd, tasks } = fixture();
	mkdirSync(join(cwd, 'genesis-guide'));
	for (const path of ['README.md', 'genesis-guide/README.md']) writeFileSync(join(cwd, path), 'Original text\n');
	git(cwd, 'add', '--', 'README.md', 'genesis-guide/README.md');
	git(cwd, 'commit', '-m', 'Add docs');
	const base = git(cwd, 'rev-parse', 'HEAD');
	await tasks.create('selected', base);
	await tasks.create('other', base);
	const selected = tasks.worktree('selected'), other = tasks.worktree('other');
	const nested = join(selected, 'genesis-guide');
	git(nested, 'init');
	const edit = (path: string) => tasks.editDocumentation('selected', base, path, 'Original', 'Updated');
	for (const path of [join(cwd, 'README.md'), join(other, 'README.md'), '../../other/worktree/README.md', 'cospace/README.md']) {
		await expect(edit(path)).rejects.toThrow('not approved');
	}
	await expect(edit('genesis-guide/README.md')).rejects.toThrow('nested checkout');
	rmSync(join(nested, '.git'), { recursive: true });
	for (const branch of ['refs/heads/main', 'refs/heads/cospace/tasks/other']) {
		git(selected, 'symbolic-ref', 'HEAD', branch);
		await expect(edit('README.md')).rejects.toThrow('not registered on its provisioned branch');
	}
	git(selected, 'symbolic-ref', 'HEAD', 'refs/heads/cospace/tasks/selected');
	rmSync(join(selected, 'README.md'));
	symlinkSync(join(other, 'README.md'), join(selected, 'README.md'));
	await expect(edit('README.md')).rejects.toThrow('regular Markdown file');
	rmSync(join(selected, 'README.md'));
	git(selected, 'restore', '--', 'README.md');
	writeFileSync(join(selected, 'file.txt'), 'staged draft');
	git(selected, 'add', '--', 'file.txt');
	await expect(edit('README.md')).rejects.toThrow('must be clean');
	git(selected, 'restore', '--staged', '--worktree', '--', 'file.txt');
	const candidate = await edit('README.md');
	expect(await edit('README.md')).toBe(candidate);
	expect(git(selected, 'diff', '--name-only', base, candidate)).toBe('README.md');
	expect(git(selected, 'status', '--porcelain')).toBe('');
	expect(readFileSync(join(selected, 'README.md'), 'utf8')).toBe('Updated text\n');
	for (const root of [cwd, other]) {
		expect(git(root, 'rev-parse', 'HEAD')).toBe(base);
		expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('Original text\n');
	}
	expect(readFileSync(join(nested, 'README.md'), 'utf8')).toBe('Original text\n');
});

function worker(cwd: string, method: 'create' | 'merge', id: string, base: string, candidate?: string) {
	const url = new URL('./task-git.ts', import.meta.url).href;
	return Bun.spawn([process.execPath, '-e', `
		import { TaskGit } from ${JSON.stringify(url)};
		const [cwd, method, id, base, candidate] = process.argv.slice(1);
		const tasks = new TaskGit(cwd);
		if (method === 'create') await tasks.create(id, base);
		else await tasks.merge(id, base, candidate);
	`, '--', cwd, method, id, base, ...(candidate ? [candidate] : [])], { stdout: 'pipe', stderr: 'pipe' });
}

async function outcome(child: ReturnType<typeof worker>) {
	const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	return { code, stderr };
}

test('concurrent processes provision the same task only once, then recover a completed checkout without its ready marker', async () => {
	const { cwd, base, tasks } = fixture();
	const results = await Promise.all(Array.from({ length: 3 }, () => outcome(worker(cwd, 'create', 'shared', base))));
	expect(results.every(result => result.code === 0)).toBe(true);
	const path = tasks.worktree('shared');
	expect(git(cwd, 'worktree', 'list', '--porcelain').match(/branch refs\/heads\/cospace\/tasks\/shared/g)).toHaveLength(1);
	rmSync(join(dirname(path), 'ready'));
	writeFileSync(join(path, 'file.txt'), 'unfinished edit');
	await expect(tasks.create('shared', base)).rejects.toThrow(/worktree is dirty/);
	expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('unfinished edit');
	git(path, 'restore', '--', 'file.txt');
	await tasks.create('shared', base);
	expect(tasks.worktree('shared')).toBe(path);
});

test('competing processes land at most one candidate and duplicate winning requests succeed', async () => {
	const { cwd, base, tasks } = fixture();
	await Promise.all([tasks.create('a', base), tasks.create('b', base)]);
	const a = commit(tasks.worktree('a'), 'a');
	const b = commit(tasks.worktree('b'), 'b');
	const results = await Promise.all([
		outcome(worker(cwd, 'merge', 'a', base, a)),
		outcome(worker(cwd, 'merge', 'b', base, b)),
		outcome(worker(cwd, 'merge', 'a', base, a)),
		outcome(worker(cwd, 'merge', 'b', base, b)),
	]);
	const winner = tasks.main();
	expect([a, b]).toContain(winner);
	for (const [index, result] of results.entries()) {
		if (winner === (index % 2 === 0 ? a : b)) expect(result.code).toBe(0);
		else {
			expect(result.code).not.toBe(0);
			expect(result.stderr).toMatch(/Stale Git base|compare-and-swap failed/);
		}
	}
});
