import type { Config } from '../config.ts';
import { color } from '../format.ts';
import { setLabel } from '../github.ts';
import { loadSnapshot } from '../snapshot.ts';
import { resolveTarget } from '../target.ts';
import type { PullRequest } from '../types.ts';

export interface EditOptions {
	/** true adds the `labels.codexOptional` label, false removes it. */
	codexOptional: boolean;
	dryRun: boolean;
}

/** The PR carries the label that tells the team a Codex review is not needed. */
export function codexMarkedOptional(pr: PullRequest, config: Config): boolean {
	const label = config.labels.codexOptional.toLowerCase();
	return label !== '' && pr.labels.some((l) => l.toLowerCase() === label);
}

/**
 * Edits a PR's labels. The Codex label is only for the team to see: Codex can still be
 * requested and its verdict counts as before.
 */
export async function edit(config: Config, target: string, repo: string | undefined, options: EditOptions): Promise<number> {
	const label = config.labels.codexOptional;
	if (!label) {
		console.log(`${color.yellow('!')} "labels.codexOptional" is empty, so there is no label to set.`);
		return 1;
	}
	const snapshot = await loadSnapshot(config);
	const pr = resolveTarget(target, repo, config, snapshot.prs);
	const has = codexMarkedOptional(pr, config);
	const ref = `${pr.repo}#${pr.number}`;
	if (has === options.codexOptional) {
		console.log(color.dim(`${ref} ${has ? 'already has' : 'does not have'} the "${label}" label`));
		return 0;
	}
	const verb = options.codexOptional ? 'add' : 'remove';
	if (options.dryRun) {
		console.log(`${color.yellow('○')} Would ${verb} the "${label}" label ${options.codexOptional ? 'to' : 'from'} ${ref}`);
		return 0;
	}
	await setLabel(pr.repo, pr.number, label, options.codexOptional);
	console.log(
		`${color.green('✓')} ${options.codexOptional ? 'Added' : 'Removed'} "${label}" ${options.codexOptional ? 'to' : 'from'} ${ref}` +
			color.dim(options.codexOptional ? ' (Codex review not needed; it can still be requested)' : ''),
	);
	return 0;
}
