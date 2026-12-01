import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const component = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const mainBranch = 'refs/heads/main';
const genesisTarget = 'refs/cospace/targets/main';
const reviewLimit = 128 * 1024;
const gitArgs = ['git', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.filesRefLockTimeout=1000'];
// Repository selection comes from cwd, not from a parent Git invocation's environment.
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));

function run(cwd: string, args: string[], input?: string) {
	const result = Bun.spawnSync([...gitArgs, ...args], {
		cwd, env: gitEnv(), stdin: input === undefined ? 'ignore' : Buffer.from(input), stdout: 'pipe', stderr: 'pipe',
	});
	return { code: result.exitCode, out: result.stdout.toString(), error: result.stderr.toString().trim() };
}

function git(cwd: string, args: string[], input?: string) {
	const result = run(cwd, args, input);
	if (result.code !== 0) throw new Error(`Git ${args[0]} failed: ${result.error || result.code}`);
	return result.out.replace(/\n$/, '');
}

// Serialize provisioning and duplicate merges for a task across processes. Git ref locks
// separately handle competing tasks on the same target. flock releases on process exit.
async function taskLock<T>(path: string, fn: () => T): Promise<T> {
	const child = Bun.spawn(['flock', '-x', path, 'sh', '-c', "printf 'locked\\n'; read -r unused || :"], {
		stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
	});
	const output = child.stdout.getReader();
	try {
		let line = '';
		while (!line.includes('\n')) {
			const chunk = await output.read();
			if (chunk.done) throw new Error('Could not acquire TaskGit task lock');
			line += Buffer.from(chunk.value).toString();
		}
		if (line !== 'locked\n') throw new Error('Invalid TaskGit lock response');
		return fn();
	} finally {
		child.stdin.end();
		output.releaseLock();
		await child.exited;
	}
}

type Provision = { target: string; base: string };

/** Local Git state for Genesis tasks. The integration target is a direct ref, never a branch. */
export class TaskGit {
	private readonly root: string;
	private readonly common: string;
	private readonly state: string;
	private readonly oid: RegExp;
	private readonly target: string;
	private readonly seed: string;

	constructor(cwd: string, target = 'main') {
		if (!component.test(target)) throw new Error('Invalid TaskGit target name');
		this.root = realpathSync(resolve(cwd));
		if (this.root !== realpathSync(git(this.root, ['rev-parse', '--show-toplevel']))) {
			throw new Error('TaskGit workspace must be the Git worktree root');
		}
		this.common = realpathSync(git(this.root, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
		this.state = join(this.common, 'cospace', 'tasks');
		this.target = `refs/cospace/targets/${target}`;
		this.seed = `refs/cospace/seeds/${target}`;
		const format = git(this.root, ['rev-parse', '--show-object-format']);
		if (format !== 'sha1' && format !== 'sha256') throw new Error(`Unsupported Git object format: ${format}`);
		this.oid = new RegExp(`^[0-9a-f]{${format === 'sha1' ? 40 : 64}}$`);
	}

	private commit(oid: string) {
		if (!this.oid.test(oid)) throw new Error('Expected a full Git commit ID');
		if (git(this.root, ['cat-file', '-t', oid]) !== 'commit') throw new Error(`Not a Git commit: ${oid}`);
		return oid;
	}

	private ref(name: string) {
		const rows = git(this.root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', name]);
		for (const row of rows.split('\n')) {
			const [ref, oid, symref] = row.split('\0');
			if (ref !== name) continue;
			if (symref || !oid || !this.oid.test(oid)) throw new Error(`Expected a direct Git ref: ${name}`);
			return oid;
		}
		return undefined;
	}

	private transaction(commands: string[]) {
		return run(this.root, ['update-ref', '--stdin'],
			['start', ...commands.flatMap(command => ['option no-deref', command]), 'prepare', 'commit', ''].join('\n'));
	}

	private blob(value: object) {
		return git(this.root, ['hash-object', '-w', '--stdin'], JSON.stringify(value));
	}

	private task(taskId: string) {
		if (!component.test(taskId)) throw new Error('Invalid TaskGit task ID');
		const branch = `cospace/tasks/${taskId}`;
		const dir = join(this.state, taskId);
		return {
			branch, branchRef: `refs/heads/${branch}`, dir, path: join(dir, 'worktree'), ready: join(dir, 'ready'),
			provision: `refs/cospace/tasks/${taskId}/provision`, receipt: `refs/cospace/tasks/${taskId}/receipt`,
		};
	}

	private provision(ref: string): Provision | undefined {
		const oid = this.ref(ref);
		if (!oid) return undefined;
		const value = JSON.parse(git(this.root, ['cat-file', 'blob', oid])) as Provision;
		if (value.target !== this.target) throw new Error('Task is pinned to a different Git target');
		this.commit(value.base);
		return value;
	}

	main(): string {
		const current = this.ref(this.target);
		if (current) return this.commit(current);
		if (this.ref(this.seed)) {
			const initialized = this.ref(this.target); // May have been initialized concurrently.
			if (initialized) return this.commit(initialized);
			throw new Error(`Initialized Git target is missing: ${this.target}`);
		}
		const seed = this.commit(git(this.root, ['rev-parse', '--verify', 'HEAD']));
		const result = this.transaction([`create ${this.target} ${seed}`, `create ${this.seed} ${seed}`]);
		if (result.code === 0) return seed;
		const winner = this.ref(this.target);
		if (winner) return this.commit(winner);
		throw new Error(`Could not initialize Git target: ${result.error}`);
	}

	private mainHead(): string {
		const branch = run(this.root, ['symbolic-ref', '--quiet', '--no-recurse', 'HEAD']);
		if (branch.code !== 0 || branch.out !== `${mainBranch}\n`) {
			throw new Error(`Git workspace must be checked out on ${mainBranch}`);
		}
		const head = this.ref(mainBranch);
		if (!head) throw new Error(`Missing Git branch: ${mainBranch}`);
		return head;
	}

	checkMain(base: string, candidate?: string): void {
		this.commit(base);
		if (candidate !== undefined) this.commit(candidate);
		const head = this.mainHead();
		if (head !== base && head !== candidate) throw new Error('Git main HEAD does not match the expected base or candidate');
		// Status can hide edits to assume-unchanged and skip-worktree entries.
		if (/(?:^|\0)[a-zS] /.test(git(this.root, ['ls-files', '-v', '-z']))) {
			throw new Error('Git main cannot use assume-unchanged or skip-worktree index entries');
		}
		if (git(this.root, ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=none'])) {
			throw new Error('Git main must have a clean tracked worktree and index');
		}
	}

	/** Publish an already landed integration commit to the checked-out main worktree. */
	promote(base: string, candidate: string): void {
		this.checkMain(base, candidate);
		if (this.ref(this.target) !== candidate) throw new Error('Git integration target does not match the promotion candidate');
		const head = this.mainHead();
		if (head === candidate) return;
		if (head !== base) throw new Error('Git main HEAD changed before promotion');
		// Use the checked OID; resolving the ref again could merge a different commit.
		git(this.root, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--no-squash', '--no-stat', candidate]);
		if (this.mainHead() !== candidate) throw new Error('Git main HEAD did not reach the promotion candidate');
	}

	diff(base: string, candidate: string): string {
		const [command, ...args] = gitArgs;
		const result = spawnSync(command!, [...args, 'diff', '--patch', '--binary', '--no-color', '--no-ext-diff', '--no-textconv',
			this.commit(base), this.commit(candidate), '--'], {
			cwd: this.root, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: reviewLimit, timeout: 10_000,
		});
		const errorCode = result.error && 'code' in result.error ? result.error.code : undefined;
		if (errorCode === 'ENOBUFS' || result.stdout?.length > reviewLimit || result.stderr?.length > reviewLimit) {
			throw new Error(`Git review diff exceeds the ${reviewLimit}-byte output limit`);
		}
		if (result.error) throw new Error(`Git review diff failed: ${result.error.message}`);
		if (result.status !== 0) throw new Error(`Git review diff failed: ${result.stderr.toString().trim() || result.signal || result.status}`);
		return result.stdout.toString();
	}

	async create(taskId: string, base: string): Promise<void> {
		const task = this.task(taskId);
		this.commit(base);
		mkdirSync(task.dir, { recursive: true });
		await taskLock(join(task.dir, 'lock'), () => {
			const pinned = this.provision(task.provision);
			if (pinned) {
				if (pinned.base !== base) throw new Error('Task is already provisioned with a different Git base');
			} else {
				const target = this.main();
				if (target !== base) throw new Error('Stale Git base: integration target has moved');
				if (this.target === genesisTarget) this.checkMain(target);
				const metadata = this.blob({ target: this.target, base });
				const result = this.transaction([
					`verify ${this.target} ${base}`, `create ${task.provision} ${metadata}`, `create ${task.branchRef} ${base}`,
				]);
				if (result.code !== 0) throw new Error(`Could not provision Git task: ${result.error}`);
			}
			if (!this.ref(task.branchRef)) throw new Error('Provisioned Git task branch is missing');
			if (existsSync(task.ready)) {
				this.worktreeHead(task);
				return;
			}
			if (!existsSync(task.path)) git(this.root, ['worktree', 'add', '--', task.path, task.branch]);
			this.worktreeHead(task);
			// An interrupted checkout may leave a registered but incomplete worktree.
			// Never reset or delete it on retry, since its files may contain user edits.
			if (git(task.path, ['status', '--porcelain', '--untracked-files=all'])) {
				throw new Error('Unfinished Git worktree is dirty; repair it before retrying provisioning');
			}
			writeFileSync(task.ready, '', { flag: 'wx' });
		});
	}

	private worktreeHead(task: ReturnType<TaskGit['task']>) {
		if (!existsSync(task.path) || !lstatSync(task.path).isDirectory() || !existsSync(join(task.path, '.git')) ||
			!lstatSync(join(task.path, '.git')).isFile()) throw new Error('Missing or invalid Git task worktree');
		const root = realpathSync(git(task.path, ['rev-parse', '--show-toplevel']));
		const common = realpathSync(git(task.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
		const branch = run(task.path, ['symbolic-ref', '--quiet', '--no-recurse', 'HEAD']);
		const listed = git(this.root, ['worktree', 'list', '--porcelain', '-z']).split('\0\0');
		if (root !== realpathSync(task.path) || common !== this.common || branch.out !== `${task.branchRef}\n` ||
			!listed.some(row => row.startsWith(`worktree ${task.path}\0`) && row.split('\0').includes(`branch ${task.branchRef}`))) {
			throw new Error('Git task worktree is not registered on its provisioned branch');
		}
		return this.commit(git(task.path, ['rev-parse', '--verify', 'HEAD']));
	}

	private readyTask(taskId: string) {
		const task = this.task(taskId);
		const pin = this.provision(task.provision);
		if (!pin || !existsSync(task.ready)) throw new Error('Git task is not provisioned');
		return { task, pin };
	}

	head(taskId: string): string {
		return this.worktreeHead(this.readyTask(taskId).task);
	}

	worktree(taskId: string): string {
		const { task } = this.readyTask(taskId);
		this.worktreeHead(task);
		return task.path;
	}

	verify(taskId: string, base: string, candidate: string): void {
		const { task, pin } = this.readyTask(taskId);
		if (pin.base !== base) throw new Error('Git base does not match provisioned task base');
		this.commit(candidate);
		if (this.worktreeHead(task) !== candidate || this.ref(task.branchRef) !== candidate) {
			throw new Error('Git candidate does not match the exact task head');
		}
		const ancestry = run(this.root, ['merge-base', '--is-ancestor', base, candidate]);
		if (ancestry.code === 1) throw new Error('Git candidate is not a fast-forward from the task base');
		if (ancestry.code !== 0) throw new Error(`Could not verify Git ancestry: ${ancestry.error}`);
	}

	hasReceipt(taskId: string, base: string, candidate: string): boolean {
		const receipt = this.ref(this.task(taskId).receipt);
		if (!receipt) return false;
		if (git(this.root, ['cat-file', 'blob', receipt]) !== JSON.stringify({ target: this.target, base, candidate })) {
			throw new Error('Git task already merged with a different receipt');
		}
		return true;
	}

	async merge(taskId: string, base: string, candidate: string): Promise<void> {
		const task = this.task(taskId);
		this.commit(candidate);
		if (this.provision(task.provision)?.base !== base) throw new Error('Git base does not match provisioned task base');
		const prior = () => this.hasReceipt(taskId, base, candidate);
		// A receipt is replayable even after the worktree and its local state are removed.
		if (prior()) return;
		await taskLock(join(task.dir, 'lock'), () => {
			if (prior()) return;
			this.verify(taskId, base, candidate);
			// Check direct-ref ownership; the transaction below is the authoritative base check.
			if (!this.ref(this.target)) throw new Error(`Initialized Git target is missing: ${this.target}`);
			const receiptOid = this.blob({ target: this.target, base, candidate });
			const result = this.transaction([
				`verify ${task.branchRef} ${candidate}`,
				base === candidate ? `verify ${this.target} ${base}` : `update ${this.target} ${candidate} ${base}`,
				`create ${task.receipt} ${receiptOid}`,
			]);
			if (result.code !== 0 && !prior()) {
				if (this.ref(this.target) !== base) throw new Error('Stale Git base: integration target has moved');
				throw new Error(`Git merge compare-and-swap failed: ${result.error}`);
			}
		});
	}
}
