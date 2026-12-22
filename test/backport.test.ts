import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { finish, runFinishQueue } from '../src/commands/finish.ts';
import { parseConfig } from '../src/config.ts';
import { readFinishQueue, writeFinishQueue } from '../src/finish/queue.ts';

const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const repo = 'acme/api';
const url = `https://github.com/${repo}/pull/42`;
const workflow = 'test-dev.yml';
const path = process.env.PATH;
const savedState = process.env.GH_WPR_STATE_DIR;

describe('two-branch Finish', () => {
	let root: string;
	let clone: string;
	let origin: string;
	let primary: string;
	let head: string;
	let destination: string;
	let stateDir: string;
	let mockWorkflow: string;
	let mockPull: string;
	let dispatchesPath: string;

	const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
	const commit = (file: string, contents: string) => {
		writeFileSync(join(clone, file), contents);
		git(clone, 'add', file);
		git(clone, 'commit', '-qm', contents);
	};
	const writeQueue = () => writeFinishQueue([{
		repo, number: 42, url, headRef: 'feature', headOid: head, baseRef: 'development',
		isCrossRepository: false, pushed: false, createdAt: new Date().toISOString(),
		backport: { branch: 'development_v3', workflow },
	}]);
	const config = () => parseConfig({ repos: [repo], localPaths: { [repo]: clone } });
	const tick = () => runFinishQueue(config(), { dryRun: false });
	const candidate = () => {
		const oid = readFinishQueue()[0].backport?.candidate?.oid;
		assert.ok(oid);
		return oid;
	};
	const setRun = (oid: string, conclusion: string, returnedHead = oid) => {
		const branch = `wpr/finish/pr-42/${oid}`;
		const id = dispatches().indexOf(branch) + 1;
		assert.ok(id, 'the candidate was dispatched');
		writeFileSync(mockWorkflow, JSON.stringify({ workflow_runs: [{
			id, head_sha: returnedHead, head_branch: branch, event: 'workflow_dispatch',
			status: 'completed', conclusion, html_url: 'https://github.com/acme/api/actions/runs/5',
		}] }));
	};
	const dispatches = (): string[] => JSON.parse(readFileSync(dispatchesPath, 'utf8'));
	const tip = () => git(origin, 'rev-parse', 'development_v3');

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'wpr-backport-'));
		origin = join(root, 'origin.git');
		clone = join(root, 'clone');
		stateDir = join(root, 'state');
		mockWorkflow = join(root, 'workflow.json');
		mockPull = join(root, 'pull.json');
		dispatchesPath = join(root, 'dispatches.json');
		const bin = join(root, 'bin');
		mkdirSync(bin);
		mkdirSync(origin);
		git(origin, 'init', '-q', '--bare', '-b', 'development');
		git(root, 'clone', '-q', origin, clone);
		git(clone, 'config', 'user.name', 'test');
		git(clone, 'config', 'user.email', 'test@example.com');
		git(clone, 'config', 'commit.gpgsign', 'false');
		commit('shared.txt', 'common\n');
		git(clone, 'branch', 'development_v3');
		commit('dev-only.txt', 'development only\n');
		git(clone, 'switch', '-qc', 'feature');
		commit('shared.txt', 'feature\n');
		head = git(clone, 'rev-parse', 'HEAD');
		git(clone, 'switch', '-q', 'development');
		git(clone, 'merge', '-q', '--no-ff', 'feature', '-m', 'Merge feature');
		primary = git(clone, 'rev-parse', 'HEAD');
		git(clone, 'switch', '-q', 'development_v3');
		commit('pivot.txt', 'v3 only\n');
		git(clone, 'push', '-q', 'origin', 'development', 'development_v3');
		destination = tip();
		writeFileSync(mockPull, JSON.stringify({ html_url: url, body: '', state: 'closed', merged: true, merge_commit_sha: primary, base: { ref: 'development' } }));
		writeFileSync(mockWorkflow, JSON.stringify({ workflow_runs: [] }));
		writeFileSync(dispatchesPath, '[]');

		// Git uses a real bare repo. The shims supply the remote identity and deterministic HTTP responses.
		writeFileSync(join(bin, 'git'), `#!/bin/sh
if [ "$3" = "remote" ] && [ "$4" = "get-url" ]; then
	printf '%s\\n' 'https://github.com/acme/api.git'
else
	exec "${realGit}" "$@"
fi
`, { mode: 0o755 });
		writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const workflow = 'repos/acme/api/actions/workflows/test-dev.yml';
const dispatchesPath = ${JSON.stringify(dispatchesPath)};
const dispatches = JSON.parse(readFileSync(dispatchesPath));
const workflowRuns = JSON.parse(readFileSync(${JSON.stringify(mockWorkflow)}));
if (args[1] === 'graphql') {
	console.log(JSON.stringify({ data: { viewer: { login: 'test' }, search: { nodes: [], pageInfo: { hasNextPage: false } } } }));
} else if (args.includes('repos/acme/api/pulls/42')) {
	process.stdout.write(readFileSync(${JSON.stringify(mockPull)}));
} else if (args.includes(workflow + '/runs') && args.includes('event=workflow_dispatch')) {
	console.log(JSON.stringify(workflowRuns));
} else if (args.includes(workflow + '/dispatches') && args.includes('POST')) {
	const branch = args.find((arg) => arg.startsWith('ref=')).slice(4);
	if (!branch.startsWith('wpr/finish/pr-42/')) throw new Error('Expected to dispatch the temporary branch');
	dispatches.push(branch);
	writeFileSync(dispatchesPath, JSON.stringify(dispatches));
	console.log(JSON.stringify({ workflow_run_id: dispatches.length, html_url: 'https://github.com/acme/api/actions/runs/' + dispatches.length }));
} else if (args[1].startsWith('repos/acme/api/actions/runs/')) {
	const id = Number(args[1].split('/').at(-1));
	const branch = dispatches[id - 1];
	const run = workflowRuns.workflow_runs.find((run) => run.id === id);
	console.log(JSON.stringify(run ?? { id, head_branch: branch, head_sha: branch.split('/').at(-1), event: 'workflow_dispatch', status: 'queued' }));
} else {
	console.error('Unexpected GitHub request', args);
	process.exitCode = 1;
}
`, { mode: 0o755 });
		process.env.GH_WPR_STATE_DIR = stateDir;
		process.env.PATH = `${bin}:${path}`;
		writeQueue();
	});

	afterEach(() => {
		process.env.PATH = path;
		if (savedState === undefined) delete process.env.GH_WPR_STATE_DIR;
		else process.env.GH_WPR_STATE_DIR = savedState;
		rmSync(root, { recursive: true, force: true });
	});

	it('keeps a closed PR queued until its exact candidate passes CI and tests again if v3 advances', async () => {
		assert.match((await tick()).lines.join('\n'), /development_v3 pending/);
		assert.equal(readFinishQueue()[0].backport?.mergeCommit, primary);
		const first = candidate();
		assert.deepEqual(dispatches(), [`wpr/finish/pr-42/${first}`]);
		assert.equal(tip(), destination);
		assert.equal(git(origin, 'show', `${first}:pivot.txt`), 'v3 only');
		assert.equal(git(origin, 'show', `${first}:shared.txt`), 'feature');
		assert.throws(() => git(origin, 'show', `${first}:dev-only.txt`));

		setRun(first, 'success', primary);
		await tick();
		assert.equal(tip(), destination);
		assert.equal(dispatches().length, 1);
		setRun(first, 'failure');
		assert.match((await tick()).lines.join('\n'), /finished with failure/);
		assert.equal(tip(), destination);

		commit('v3-later.txt', 'v3 advanced\n');
		git(clone, 'push', '-q', 'origin', 'development_v3');
		const advanced = tip();
		setRun(first, 'success');
		await tick();
		const second = candidate();
		assert.notEqual(second, first);
		assert.deepEqual(dispatches(), [first, second].map((oid) => `wpr/finish/pr-42/${oid}`));
		assert.equal(tip(), advanced);
		assert.equal(git(origin, 'show', `${second}:v3-later.txt`), 'v3 advanced');
		assert.equal(git(origin, 'for-each-ref', '--format=%(objectname)', 'refs/heads/wpr'), second);

		setRun(second, 'success');
		assert.match((await tick()).lines.join('\n'), /development_v3: integrated/);
		assert.equal(tip(), second);
		assert.equal(git(origin, 'rev-parse', 'development'), primary);
		assert.equal(git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/wpr'), '');
		assert.deepEqual(readFinishQueue(), []);
	});

	it('keeps conflict resolutions local until Finish is explicitly resumed', async () => {
		commit('shared.txt', 'different on v3\n');
		git(clone, 'push', '-q', 'origin', 'development_v3');
		const conflicted = tip();
		assert.match((await tick()).lines.join('\n'), /Resolve the cherry-pick/);
		const worktree = join(stateDir, 'worktrees', 'acme__api-42-backport');
		writeFileSync(join(worktree, 'shared.txt'), 'resolved\n');
		git(worktree, 'add', 'shared.txt');
		git(worktree, '-c', 'core.editor=true', 'cherry-pick', '--continue');
		await tick();
		assert.equal(readFinishQueue()[0].backport?.candidate, undefined);
		assert.equal(tip(), conflicted);

		assert.equal(await finish(config(), 'acme/api#42', undefined, { dryRun: false, claude: false }), 0);
		const oid = candidate();
		assert.equal(git(origin, 'show', `${oid}:shared.txt`), 'resolved');
		assert.equal(tip(), conflicted);
		setRun(oid, 'success');
		await tick();
		assert.equal(tip(), oid);
	});

	it('completes without publishing a temporary branch when the change is already present', async () => {
		commit('shared.txt', 'feature\n');
		git(clone, 'push', '-q', 'origin', 'development_v3');
		const existing = tip();
		assert.match((await tick()).lines.join('\n'), /the change is already present/);
		assert.equal(tip(), existing);
		assert.equal(git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/wpr'), '');
		assert.deepEqual(dispatches(), []);
		assert.deepEqual(readFinishQueue(), []);
	});
});
