import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { repoFromRemote } from '../checkouts.ts';
import { BACKPORT_BRANCH_PREFIX } from '../config.ts';
import type { BackportRule } from '../config.ts';
import { gh } from '../github.ts';
import { git, removeWorktree, worktreeDir } from './rebase.ts';

export interface Candidate {
	base: string;
	oid: string;
	dispatchedAt?: string;
	runId?: number;
}

export interface Backport extends BackportRule {
	mergeCommit?: string;
	worktreeBase?: string;
	awaitingResolution?: boolean;
	candidate?: Candidate;
	status?: string;
	runUrl?: string;
}

type Target = { repo: string; number: number; headOid: string; backport: Backport };
type Result = { done: boolean; status: string; runUrl?: string };

const headRef = (branch: string): string => `refs/heads/${branch}`;
const candidateBranch = (target: Target, candidate: Candidate): string => `${BACKPORT_BRANCH_PREFIX}pr-${target.number}/${candidate.oid}`;
const backportWorktree = (target: Target): string => `${worktreeDir(target)}-backport`;

async function checkOrigin(clone: string, repo: string): Promise<void> {
	const [fetch, push] = await Promise.all([
		git(clone, ['remote', 'get-url', 'origin']),
		git(clone, ['remote', 'get-url', '--push', '--all', 'origin']),
	]);
	const github = /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])/i;
	if ([fetch, ...push.split('\n')].some((url) => !github.test(url) || repoFromRemote(url) !== repo.toLowerCase())) {
		throw new Error(`The clone’s origin fetch and push URLs must point to github.com/${repo}`);
	}
}

export async function checkBackport(clone: string, repo: string, rule: BackportRule): Promise<void> {
	await checkOrigin(clone, repo);
	const [, , state] = await Promise.all([
		git(clone, ['ls-remote', '--exit-code', 'origin', headRef(rule.branch)]),
		gh(['api', '-X', 'GET', `repos/${repo}/contents/.github/workflows/${rule.workflow}`, '-f', `ref=${rule.branch}`, '--silent']),
		gh(['api', `repos/${repo}/actions/workflows/${rule.workflow}`, '--jq', '.state']),
	]);
	if (state.trim() !== 'active') throw new Error(`The GitHub Actions workflow ${rule.workflow} is not active`);
}

async function fetchCommit(clone: string, oid: string): Promise<void> {
	await git(clone, ['cat-file', '-e', `${oid}^{commit}`]).catch(() => git(clone, ['fetch', '--quiet', '--no-tags', 'origin', oid]));
}

async function fetchBase(clone: string, branch: string): Promise<string> {
	const [oid] = (await git(clone, ['ls-remote', '--exit-code', 'origin', headRef(branch)])).split(/\s+/);
	await fetchCommit(clone, oid);
	return oid;
}

async function integrated(clone: string, candidate: Candidate, base: string): Promise<boolean> {
	// A force update can replace the destination with unrelated history.
	return (await git(clone, ['merge-base', candidate.oid, base]).catch(() => null)) === candidate.oid;
}

async function removeCandidate(clone: string, target: Target, candidate: Candidate): Promise<void> {
	const ref = headRef(candidateBranch(target, candidate));
	await git(clone, ['push', `--force-with-lease=${ref}:${candidate.oid}`, 'origin', `:${ref}`]).catch(() => undefined);
}

async function prepare(
	clone: string, target: Target, base: string, save: () => void, resume: boolean,
): Promise<{ candidate: Candidate } | { status: string; done: boolean }> {
	const state = target.backport;
	const dir = backportWorktree(target);
	const merge = state.mergeCommit as string;
	const patch = state.candidate?.oid ?? merge;
	if (!state.candidate) {
		await fetchCommit(clone, merge);
		const parents = (await git(clone, ['show', '-s', '--format=%P', merge])).split(' ');
		if (parents.length !== 2 || parents[1] !== target.headOid) {
			throw new Error('The original PR must be integrated with a merge commit for its queued head');
		}
	}
	if (!state.worktreeBase) {
		if (existsSync(dir)) await removeWorktree(clone, dir);
		state.worktreeBase = base;
		save();
	}
	if (!existsSync(dir)) {
		mkdirSync(dirname(dir), { recursive: true });
		await git(clone, ['worktree', 'add', '--quiet', '--detach', dir, state.worktreeBase]);
	}
	const conflict = { done: false, status: `Resolve the cherry-pick in ${dir} (git cherry-pick --continue), then run gh wpr finish ${target.repo}#${target.number}` };
	const cherryPickInProgress = () => git(dir, ['rev-parse', '--verify', 'CHERRY_PICK_HEAD']).then(() => true, () => false);
	if (await cherryPickInProgress()) {
		state.awaitingResolution = true;
		return conflict;
	}
	if (state.awaitingResolution && !resume) return conflict;
	const workingChanges = await git(dir, ['status', '--porcelain']);
	if (workingChanges) return { done: false, status: `Commit the resolution in ${dir}, then run gh wpr finish ${target.repo}#${target.number}` };
	if ((await git(dir, ['rev-parse', 'HEAD'])) === state.worktreeBase) {
		const options = state.candidate ? [] : ['-m', '1'];
		try {
			await git(dir, ['cherry-pick', '-x', ...options, patch]);
		} catch (error) {
			if (!(await cherryPickInProgress())) throw error;
			if (await git(dir, ['status', '--porcelain'])) {
				state.awaitingResolution = true;
				return conflict;
			}
			await git(dir, ['cherry-pick', '--abort']);
			return { done: true, status: 'the change is already present' };
		}
	}
	const [oid, ...parents] = (await git(dir, ['show', '-s', '--format=%H %P', 'HEAD'])).split(' ');
	if (parents.length !== 1 || parents[0] !== state.worktreeBase) {
		return { done: false, status: `The worktree at ${dir} must contain one commit on ${state.worktreeBase} before resuming` };
	}
	return { candidate: { base: state.worktreeBase, oid } };
}

interface WorkflowRun {
	id: number;
	head_sha: string;
	head_branch: string;
	event: string;
	status: string;
	conclusion: string | null;
	html_url: string;
}

const DISPATCH_EVENT = 'workflow_dispatch';
const DISPATCH_GRACE_MS = 3 * 60_000;

async function candidateRun(target: Target, branch: string, candidate: Candidate): Promise<WorkflowRun | undefined> {
	if (candidate.runId) {
		const run = JSON.parse(await gh(['api', `repos/${target.repo}/actions/runs/${candidate.runId}`])) as WorkflowRun;
		if (run.head_sha !== candidate.oid || run.head_branch !== branch || run.event !== DISPATCH_EVENT) {
			throw new Error(`The dispatched workflow ran on a different commit or branch than ${branch}`);
		}
		return run;
	}
	// Recover a dispatch that GitHub accepted before its response reached this process.
	const { workflow_runs } = JSON.parse(await gh([
		'api', '-X', 'GET', `repos/${target.repo}/actions/workflows/${target.backport.workflow}/runs`,
		'-f', `branch=${branch}`, '-f', `head_sha=${candidate.oid}`, '-f', `event=${DISPATCH_EVENT}`, '-f', 'per_page=10',
	])) as { workflow_runs: WorkflowRun[] };
	return workflow_runs.find((run) => run.head_sha === candidate.oid && run.head_branch === branch && run.event === DISPATCH_EVENT);
}

async function dispatchCandidate(target: Target, branch: string, candidate: Candidate, save: () => void): Promise<Result> {
	const workflow = target.backport.workflow;
	if (candidate.dispatchedAt && Date.now() - Date.parse(candidate.dispatchedAt) < DISPATCH_GRACE_MS) {
		return { done: false, status: `waiting for ${workflow} on ${branch}`, runUrl: target.backport.runUrl };
	}
	candidate.dispatchedAt = new Date().toISOString();
	save();
	const result = await gh([
		'api', '-X', 'POST', `repos/${target.repo}/actions/workflows/${workflow}/dispatches`,
		'-H', 'X-GitHub-Api-Version: 2026-03-10', '-f', `ref=${branch}`,
	]);
	const dispatch = result.trim() ? JSON.parse(result) as { workflow_run_id: number; html_url: string } : undefined;
	if (dispatch) {
		candidate.runId = dispatch.workflow_run_id;
		target.backport.runUrl = dispatch.html_url;
		save();
	}
	return { done: false, status: `started ${workflow} on ${branch}`, runUrl: dispatch?.html_url };
}

export async function advanceBackport(clone: string, target: Target, save: () => void, resume: boolean): Promise<Result> {
	await checkOrigin(clone, target.repo);
	const state = target.backport;
	const base = await fetchBase(clone, state.branch);
	if (state.candidate) await fetchCommit(clone, state.candidate.oid);
	if (state.candidate && await integrated(clone, state.candidate, base)) {
		await removeCandidate(clone, target, state.candidate);
		return { done: true, status: 'the tested commit is integrated' };
	}
	if (!state.candidate || state.candidate.base !== base) {
		const previous = state.candidate;
		const prepared = await prepare(clone, target, base, save, resume);
		if (!('candidate' in prepared)) {
			if (!prepared.done) return prepared;
			await removeWorktree(clone, backportWorktree(target));
			if (state.worktreeBase !== base) {
				delete state.worktreeBase;
				delete state.awaitingResolution;
				return { done: false, status: `${state.branch} advanced; checking the change against the new tip` };
			}
			if (previous) await removeCandidate(clone, target, previous);
			return prepared;
		}
		state.candidate = prepared.candidate;
		delete state.worktreeBase;
		delete state.awaitingResolution;
		delete state.runUrl;
		save();
		await removeWorktree(clone, backportWorktree(target));
		if (previous) await removeCandidate(clone, target, previous);
		if (state.candidate.base !== base) {
			return { done: false, status: `${state.branch} advanced; preparing the resolved change on the new tip` };
		}
	}
	const candidate = state.candidate;
	const branch = candidateBranch(target, candidate);
	const ref = headRef(branch);
	const remote = (await git(clone, ['ls-remote', 'origin', ref])).split(/\s+/)[0];
	if (!remote) {
		await git(clone, ['push', `--force-with-lease=${ref}:`, 'origin', `${candidate.oid}:${ref}`]);
	} else if (remote !== candidate.oid) {
		throw new Error(`The temporary branch ${branch} was updated outside gh wpr`);
	}
	const run = await candidateRun(target, branch, candidate);
	if (!run) return dispatchCandidate(target, branch, candidate, save);
	if (!candidate.runId) {
		candidate.runId = run.id;
		save();
	}
	if (run.status !== 'completed') return { done: false, status: `${state.workflow} is running`, runUrl: run.html_url };
	if (run.conclusion !== 'success') {
		return { done: false, status: `${state.workflow} finished with ${run.conclusion}; rerun it in GitHub Actions to resume`, runUrl: run.html_url };
	}
	// The candidate is a child of the tested base. The lease also rejects a concurrent rewind.
	if ((await git(clone, ['show', '-s', '--format=%P', candidate.oid])) !== base) throw new Error('The tested commit must have the destination tip as its only parent');
	const destination = headRef(state.branch);
	await git(clone, ['push', `--force-with-lease=${destination}:${base}`, 'origin', `${candidate.oid}:${destination}`]);
	await removeCandidate(clone, target, candidate);
	return { done: true, status: `integrated as ${candidate.oid.slice(0, 7)}`, runUrl: run.html_url };
}
