import type { IssuesConfig } from '../config.ts';
import { gh, graphql, postComment } from '../github.ts';
import type { IssueRef, PullRequest } from '../types.ts';

/*
 * Closes the issues a PR says it closes. GitHub only does it when the PR targets the
 * repository's default branch, so teams that merge into "develop" have to do it by hand.
 */

const REPO = '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+';
const CLOSING_RE = new RegExp(
	`(?<![\\w-])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \\t]+(?:https://github\\.com/(${REPO})/issues/(\\d+)|(${REPO})?#(\\d+))(?![\\w])`,
	'gi',
);

/** Text GitHub does not read references from: HTML comments and code. */
const withoutCode = (body: string): string =>
	body
		.replace(/<!--[\s\S]*?-->/g, ' ')
		.replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))/gm, ' ')
		.replace(/`[^`\n]*`/g, ' ');

export const sameIssue = (a: IssueRef, b: IssueRef): boolean => a.number === b.number && a.repo.toLowerCase() === b.repo.toLowerCase();

/**
 * The issues a PR description closes, with GitHub's keywords ("Closes #12", "Fixes owner/repo#12",
 * "Resolves <issue URL>"). As on GitHub, each issue needs its own keyword.
 */
export function closingIssues(body: string, repo: string): IssueRef[] {
	const out: IssueRef[] = [];
	for (const m of withoutCode(body).matchAll(CLOSING_RE)) {
		const ref = { repo: m[1] ?? m[3] ?? repo, number: Number(m[2] ?? m[4]) };
		if (!out.some((o) => sameIssue(o, ref))) out.push(ref);
	}
	return out;
}

export const issueUrl = (ref: IssueRef): string => `https://github.com/${ref.repo}/issues/${ref.number}`;

/** "#12" in the PR's own repository, "owner/repo#12" in another one. */
export const issueName = (ref: IssueRef, repo: string): string =>
	ref.repo.toLowerCase() === repo.toLowerCase() ? `#${ref.number}` : `${ref.repo}#${ref.number}`;

export interface MergedPr {
	repo: string;
	number: number;
	url: string;
	baseRef: string;
	body: string;
	/** The merge commit, or null while the PR is not merged. */
	mergeCommit: string | null;
}

/** Reads the PR as it is now: its description may have changed while it waited for CI. */
export async function readPr(repo: string, number: number): Promise<MergedPr & { state: 'open' | 'closed' }> {
	const raw = JSON.parse(await gh(['api', `repos/${repo}/pulls/${number}`])) as {
		html_url: string;
		body: string | null;
		state: 'open' | 'closed';
		merged: boolean;
		merge_commit_sha: string | null;
		base: { ref: string };
	};
	return { repo, number, url: raw.html_url, baseRef: raw.base.ref, state: raw.state, body: raw.body ?? '', mergeCommit: raw.merged ? raw.merge_commit_sha : null };
}

const inRepo = (repo: string): Record<string, string> => {
	const [owner, name] = repo.split('/');
	return { owner, name };
};

interface IssueState {
	state: 'OPEN' | 'CLOSED';
	stateReason: string | null;
}

/** null when the number is a PR. Throws when it does not exist or cannot be read. */
async function readIssue(ref: IssueRef): Promise<IssueState | null> {
	const data = await graphql<{ repository: { issueOrPullRequest: ({ __typename: string } & IssueState) | null } | null }>(
		`query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
			issueOrPullRequest(number: $number) { __typename ... on Issue { state stateReason } }
		} }`,
		{ ...inRepo(ref.repo), number: ref.number },
	);
	const issue = data.repository?.issueOrPullRequest;
	if (!issue) throw new Error('issue not found');
	return issue.__typename === 'Issue' ? issue : null;
}

/** Names of the issue statuses a repository defines (Backlog, In review, Done...). */
export async function repoStatuses(repo: string): Promise<{ hasIssues: boolean; statuses: string[] }> {
	const data = await graphql<{ repository: { hasIssuesEnabled: boolean; planningStatuses: { nodes: { name: string }[] } } }>(
		'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { hasIssuesEnabled planningStatuses(first: 50) { nodes { name } } } }',
		inRepo(repo),
	);
	return { hasIssues: data.repository.hasIssuesEnabled, statuses: data.repository.planningStatuses.nodes.map((s) => s.name) };
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Sets the issue's native status (not a Projects field). Returns whether it had to change. */
async function setStatus(ref: IssueRef, name: string): Promise<boolean> {
	const { repository } = await graphql<{
		repository: {
			issue: { id: string; viewerCanSetStatus: boolean; status: { name?: string } | null };
			planningStatuses: { nodes: { id: string; name: string }[] };
		};
	}>(
		`query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
			issue(number: $number) { id viewerCanSetStatus status { ... on PlanningStatus { name } } }
			planningStatuses(first: 50) { nodes { id name } }
		} }`,
		{ ...inRepo(ref.repo), number: ref.number },
	);
	const { issue, planningStatuses } = repository;
	if (issue.status?.name && sameName(issue.status.name, name)) return false;
	const status = planningStatuses.nodes.find((s) => sameName(s.name, name));
	if (!status) throw new Error(`${ref.repo} has no issue status "${name}"`);
	if (!issue.viewerCanSetStatus) throw new Error('your account cannot set its status');
	await graphql('mutation($issueId: ID!, $statusId: ID!) { setIssueStatus(input: { issueId: $issueId, statusId: $statusId }) { clientMutationId } }', {
		issueId: issue.id,
		statusId: status.id,
	});
	return true;
}

/** Another PR that also closes the issue and is still open right now (snapshots can lag behind a merge). */
async function otherOpenPr(ref: IssueRef, pr: MergedPr, open: PullRequest[]): Promise<{ repo: string; number: number } | null> {
	for (const other of open) {
		if (sameIssue(other, pr) || !other.closes?.some((c) => sameIssue(c, ref))) continue;
		const data = await graphql<{ repository: { pullRequest: { state: string; body: string } | null } | null }>(
			'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { state body } } }',
			{ ...inRepo(other.repo), number: other.number },
		);
		const now = data.repository?.pullRequest;
		if (now?.state === 'OPEN' && closingIssues(now.body, other.repo).some((c) => sameIssue(c, ref))) return other;
	}
	return null;
}

export type IssueResult = { ref: IssueRef } & (
	| { kind: 'closed' | 'would_close'; status: string | null; problems: string[] }
	/** Closed before; `status` is set when it had to be corrected. */
	| { kind: 'already_closed'; status: string | null; problems: string[] }
	| { kind: 'kept_open'; other: { repo: string; number: number } }
	| { kind: 'not_an_issue' }
	| { kind: 'failed'; error: string }
);

const firstLine = (error: unknown): string => (error as Error).message.split('\n')[0];

export function closingComment(ref: IssueRef, pr: { repo: string; number: number; baseRef: string }, commit: string): string {
	const own = ref.repo.toLowerCase() === pr.repo.toLowerCase();
	return `Fixed by ${own ? '' : pr.repo}#${pr.number} (merge ${own ? '' : `${pr.repo}@`}${commit}) into \`${pr.baseRef}\`.`;
}

async function closeIssue(config: IssuesConfig, ref: IssueRef, pr: MergedPr, commit: string, open: PullRequest[], dryRun: boolean): Promise<IssueResult> {
	const issue = await readIssue(ref);
	if (!issue) return { ref, kind: 'not_an_issue' };
	const wasOpen = issue.state === 'OPEN';
	if (wasOpen) {
		const other = await otherOpenPr(ref, pr, open);
		if (other) return { ref, kind: 'kept_open', other };
		if (dryRun) return { ref, kind: 'would_close', status: config.doneStatus || null, problems: [] };
	}
	const problems: string[] = [];
	if (wasOpen) {
		// Close first: if it fails, trying again does not repeat the comment.
		await gh(['api', '-X', 'PATCH', `repos/${ref.repo}/issues/${ref.number}`, '-f', 'state=closed', '-f', 'state_reason=completed', '--silent']);
		await postComment(ref.repo, ref.number, closingComment(ref, pr, commit)).catch((error) => problems.push(`no comment: ${firstLine(error)}`));
	}
	let status: string | null = null;
	// An issue someone closed as not planned or duplicate keeps its status.
	if (config.doneStatus && !dryRun && (wasOpen || issue.stateReason === 'COMPLETED')) {
		try {
			const changed = await setStatus(ref, config.doneStatus);
			if (changed || wasOpen) status = config.doneStatus;
		} catch (error) {
			problems.push(`status not set: ${firstLine(error)}`);
		}
	}
	return { ref, kind: wasOpen ? 'closed' : 'already_closed', status, problems };
}

/** Closes every issue the merged PR closes. One that fails does not stop the others. */
export async function closeIssues(config: IssuesConfig, pr: MergedPr, commit: string, open: PullRequest[], options: { dryRun: boolean }): Promise<IssueResult[]> {
	const results: IssueResult[] = [];
	for (const ref of closingIssues(pr.body, pr.repo)) {
		try {
			results.push(await closeIssue(config, ref, pr, commit, open, options.dryRun));
		} catch (error) {
			results.push({ ref, kind: 'failed', error: firstLine(error) });
		}
	}
	return results;
}

/** Open issues whose linked branch is the PR's, but that its description does not mention at all. */
export async function unmentionedIssues(pr: { repo: string; headRef: string; body: string }): Promise<number[]> {
	const data = await graphql<{
		repository: { issues: { nodes: { number: number; linkedBranches: { nodes: { ref: { name: string } | null }[] } }[] } };
	}>(
		`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
			issues(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
				nodes { number linkedBranches(first: 10) { nodes { ref { name } } } }
			}
		} }`,
		inRepo(pr.repo),
	);
	return data.repository.issues.nodes
		.filter((i) => i.linkedBranches.nodes.some((b) => b.ref?.name === pr.headRef))
		.map((i) => i.number)
		.filter((n) => !new RegExp(`(?:#|/issues/)${n}(?!\\d)`).test(pr.body));
}
