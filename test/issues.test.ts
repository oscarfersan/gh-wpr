import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { describeIssue } from '../src/commands/finish.ts';
import { parseConfig } from '../src/config.ts';
import { closeIssues, closingComment, closingIssues, unmentionedIssues } from '../src/finish/issues.ts';
import type { MergedPr } from '../src/finish/issues.ts';
import { renderMenu } from '../src/swiftbar.ts';
import { parseTeamFile } from '../src/team.ts';
import { assess } from '../src/turn.ts';
import { NOW, config, makePr } from './fixtures.ts';

/** Synthetic data only. */

const numbers = (body: string) => closingIssues(body, 'acme/api').map((r) => (r.repo === 'acme/api' ? r.number : `${r.repo}#${r.number}`));

describe('closingIssues', () => {
	it("reads GitHub's keywords, one per issue", () => {
		assert.deepEqual(numbers('Closes #1\nfixes: #2, RESOLVED #3 and closed #1'), [1, 2, 3]);
		assert.deepEqual(numbers('Closes #1, #2'), [1]);
		assert.deepEqual(numbers('Fixes acme/web#4\nResolves https://github.com/acme/web/issues/5'), ['acme/web#4', 'acme/web#5']);
	});
	it('ignores plain mentions, other words, code and HTML comments', () => {
		assert.deepEqual(numbers('Refs #1, see #2, discloses #3, auto-fix #4, Closes #5abc'), []);
		assert.deepEqual(numbers('`Closes #1`\n```\nCloses #2\n```\n<!-- Closes #3 -->\nCloses #4'), [4]);
		assert.deepEqual(numbers('Closes #4\n```\nCloses #2'), [4], 'an unclosed fence runs to the end');
		assert.deepEqual(numbers('Closes https://github.com/acme/api/pull/6'), []);
	});
});

describe('issues config', () => {
	it('is off by default and may be a team setting', () => {
		assert.deepEqual(config.issues, { closeOnMerge: false, doneStatus: 'Done' });
		assert.doesNotThrow(() => parseTeamFile({ issues: { closeOnMerge: true } }));
		assert.throws(() => parseConfig({ repos: ['acme/api'], issues: { closeOnMerge: 'yes' } }), /issues.closeOnMerge/);
	});
});

/*
 * A stand-in for `gh`: answers from state.json, applies the writes to it and logs them.
 */
const dir = mkdtempSync(join(tmpdir(), 'wpr-gh-'));
const stateFile = join(dir, 'state.json');
writeFileSync(
	join(dir, 'gh'),
	`#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const save = (write) => { state.writes.push(write); fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state)); };
const field = (name) => args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);
const fail = (message) => { process.stderr.write(message); process.exit(1); };
const reply = (repository) => console.log(JSON.stringify({ data: { repository } }));
if (args[1] === 'graphql') {
	const query = field('query');
	const issue = state.issues[field('number')];
	if (query.startsWith('mutation')) {
		const n = field('issueId');
		state.issues[n].status = field('statusId');
		save('status ' + n + ' ' + field('statusId'));
		console.log('{"data":{"setIssueStatus":{}}}');
	} else if (query.includes('issueOrPullRequest')) reply({ issueOrPullRequest: issue ? { __typename: 'Issue', ...issue } : state.prs[field('number')] ? { __typename: 'PullRequest' } : null });
	else if (query.includes('pullRequest(')) reply({ pullRequest: state.prs[field('number')] ?? null });
	else if (query.includes('linkedBranches')) reply({ issues: { nodes: state.linked } });
	else reply({ issue: { id: field('number'), viewerCanSetStatus: true, status: { name: issue.status } }, planningStatuses: { nodes: ['In review', 'Done'].map((name) => ({ id: name, name })) } });
} else if (args.includes('PATCH')) {
	const n = args[3].split('/').pop();
	if (state.refuse === n) fail('HTTP 403: Forbidden');
	state.issues[n].state = 'CLOSED';
	save('close ' + n + ' ' + field('state_reason'));
} else {
	save('comment ' + args[1].split('/')[4] + ' ' + field('body'));
	console.log('https://github.com/x');
}
`,
);
chmodSync(join(dir, 'gh'), 0o755);
const path = process.env.PATH;
process.env.PATH = `${dir}${delimiter}${path}`;
after(() => {
	process.env.PATH = path;
});

const on = { closeOnMerge: true, doneStatus: 'Done' };
const SHA = 'c'.repeat(40);
const merged = (body: string): MergedPr => ({ repo: 'acme/api', number: 42, url: 'https://github.com/acme/api/pull/42', baseRef: 'develop', body, mergeCommit: SHA });
const setup = (state: object) => writeFileSync(stateFile, JSON.stringify({ writes: [], issues: {}, prs: {}, linked: [], ...state }));
const writes = (): string[] => (JSON.parse(readFileSync(stateFile, 'utf8')) as { writes: string[] }).writes;
const open = { state: 'OPEN', stateReason: null, status: 'In review' };

describe('closeIssues', () => {
	beforeEach(() => setup({ issues: { 1: open, 2: open } }));

	it('closes each issue, comments and sets the status', async () => {
		const results = await closeIssues(on, merged('Closes #1\nCloses #2'), SHA, [], { dryRun: false });
		assert.deepEqual(results.map((r) => r.kind), ['closed', 'closed']);
		assert.deepEqual(writes().slice(0, 3), ['close 1 completed', `comment 1 Fixed by #42 (merge ${SHA}) into \`develop\`.`, 'status 1 Done']);
		assert.equal(writes().length, 6);
	});
	it('writes nothing on a second run or a dry run', async () => {
		const dry = await closeIssues(on, merged('Closes #1'), SHA, [], { dryRun: true });
		assert.equal(dry[0].kind, 'would_close');
		assert.deepEqual(writes(), []);
		setup({ issues: { 1: { state: 'CLOSED', stateReason: 'COMPLETED', status: 'Done' } } });
		const again = await closeIssues(on, merged('Closes #1'), SHA, [], { dryRun: false });
		assert.equal(again[0].kind, 'already_closed');
		assert.deepEqual(writes(), []);
	});
	it('corrects the status of a completed issue, not of one closed as not planned', async () => {
		setup({ issues: { 1: { ...open, state: 'CLOSED', stateReason: 'COMPLETED' }, 2: { state: 'CLOSED', stateReason: 'NOT_PLANNED', status: 'Not planned' } } });
		await closeIssues(on, merged('Closes #1\nCloses #2'), SHA, [], { dryRun: false });
		assert.deepEqual(writes(), ['status 1 Done']);
	});
	it('leaves the status alone without "doneStatus"', async () => {
		await closeIssues({ ...on, doneStatus: '' }, merged('Closes #1'), SHA, [], { dryRun: false });
		assert.equal(writes().some((w) => w.startsWith('status')), false);
	});
	it('leaves an issue open while another open PR closes it, checked against GitHub', async () => {
		const other = makePr({ number: 43, closes: [{ repo: 'acme/api', number: 1 }] });
		setup({ issues: { 1: open }, prs: { 43: { state: 'OPEN', body: 'Closes #1' } } });
		const kept = await closeIssues(on, merged('Closes #1'), SHA, [other], { dryRun: false });
		assert.equal(kept[0].kind, 'kept_open');
		assert.deepEqual(writes(), []);
		setup({ issues: { 1: open }, prs: { 43: { state: 'MERGED', body: 'Closes #1' } } });
		const closed = await closeIssues(on, merged('Closes #1'), SHA, [other], { dryRun: false });
		assert.equal(closed[0].kind, 'closed', 'the snapshot was behind');
	});
	it('goes on after a failure and reports PRs and missing numbers', async () => {
		setup({ issues: { 1: open, 2: open }, prs: { 7: { state: 'OPEN', body: '' } }, refuse: '1' });
		const pr = merged('Closes #1\nCloses #7\nCloses #8\nCloses #2');
		const results = await closeIssues(on, pr, SHA, [], { dryRun: false });
		assert.deepEqual(results.map((r) => r.kind), ['failed', 'not_an_issue', 'failed', 'closed']);
		assert.match(describeIssue(results[0], pr), /#1 not closed: HTTP 403.*gh wpr finish acme\/api#42/);
	});
});

describe('unmentionedIssues', () => {
	it('finds issues linked to the branch that the description leaves out', async () => {
		const linked = (number: number, name: string) => ({ number, linkedBranches: { nodes: [{ ref: { name } }, { ref: null }] } });
		setup({ linked: [linked(1, 'feature/x'), linked(2, 'feature/x'), linked(3, 'feature/y')] });
		assert.deepEqual(await unmentionedIssues({ repo: 'acme/api', headRef: 'feature/x', body: 'Refs #2 and #12' }), [1]);
	});
});

describe('closingComment', () => {
	it('names the repo when the issue lives in another one', () => {
		const pr = { repo: 'acme/api', number: 42, baseRef: 'develop' };
		assert.equal(closingComment({ repo: 'acme/web', number: 1 }, pr, 'abc'), 'Fixed by acme/api#42 (merge acme/api@abc) into `develop`.');
	});
});

describe('renderMenu issues', () => {
	it('links the issues the PR closes', () => {
		const a = assess(makePr({ closes: [{ repo: 'acme/api', number: 9 }, { repo: 'acme/web', number: 3 }] }), config, 'alice', NOW);
		const out = renderMenu([a], { plugin: '/tmp/wpr.1m.sh', now: NOW, viewer: 'alice', queued: 0, config });
		assert.match(out, /--Closes #9 \| size=12 href=https:\/\/github.com\/acme\/api\/issues\/9/);
		assert.match(out, /--Closes acme\/web#3 \| .*acme\/web\/issues\/3/);
	});
});
