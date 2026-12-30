<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { slide } from 'svelte/transition';
	import PublishSchedule from './PublishSchedule.svelte';
	import SegmentCard from './SegmentCard.svelte';
	import RecoveryPanel from './RecoveryPanel.svelte';
	import type { PendingChange, PublicationRecoveryPreview, PublishData, PublishSchedule as Schedule } from '#lib/types.js';

	let {
		changes, lastPublishedAt, pendingPush = false, publicationRecovery, backupStatus, mastersBackup = null, schedule = null, scheduleDrift = null
	}: {
		changes: PendingChange[]; lastPublishedAt: string | null; pendingPush?: boolean;
		publicationRecovery?: PublicationRecoveryPreview;
		backupStatus?: { pendingCommit: string | null; error: string | null; message: string | null; remoteCommit: string | null };
		mastersBackup?: { pending: number; failed: boolean } | null;
		schedule?: Schedule | null; scheduleDrift?: string | null;
	} = $props();

	let publishing = $state(false);
	let result = $state<PublishData | null>(null);
	let error = $state<string | null>(null);
	let pinned = $state(new Set<string>());
	let hovered = $state<string | null>(null);
	let hoverTimer: ReturnType<typeof setTimeout> | undefined;

	function togglePinned(path: string) {
		const next = new Set(pinned);
		if (!next.delete(path)) next.add(path);
		pinned = next;
	}

	function hoverStart(path: string) {
		clearTimeout(hoverTimer);
		hoverTimer = setTimeout(() => (hovered = path), 400);
	}

	function hoverEnd() {
		clearTimeout(hoverTimer);
		hovered = null;
	}

	let staged = $derived(changes.filter((change) => change.staged));
	let stageable = $derived(changes.filter((change) => !change.blocked));
	let canRetryPush = $derived(pendingPush || Boolean(result?.push.output.startsWith('Committed but not pushed')));
	let pendingSchedule = $derived(schedule?.state === 'pending' ? schedule : null);
	let scheduleBlockedReason = $derived(
		canRetryPush
			? 'Retry the pending publish push before scheduling.'
			: publicationRecovery?.reconciliation
				? 'Finish the publish recovery review before scheduling.'
				: changes.some((change) => change.editedAfterStaging)
					? 'Restage or unstage posts edited after staging before scheduling.'
					: !staged.length ? 'Stage changes to schedule them.' : null
	);

	let totals = $derived({
		added: changes.reduce((sum, change) => sum + (change.added ?? 0), 0),
		deleted: changes.reduce((sum, change) => sum + (change.deleted ?? 0), 0)
	});

	function scaleWord(change: PendingChange) {
		if (change.status === 'ready') return 'new';
		if (change.status === 'unpublish' || change.status === 'delete') return '';
		if (change.added == null || change.deleted == null) return '';
		const touched = change.added + change.deleted;
		if (touched <= 8) return 'typos';
		return 'reworked';
	}

	function barSegments(change: PendingChange) {
		if (change.status === 'ready') return { add: 100, del: 0 };
		const added = change.added ?? 0;
		const deleted = change.deleted ?? 0;
		const touched = added + deleted;
		if (!touched) return { add: 0, del: 0 };
		const span = Math.min(100, Math.round((touched / 60) * 100));
		return {
			add: Math.round((added / touched) * span),
			del: Math.round((deleted / touched) * span)
		};
	}

	async function setStaged(paths: string[], wanted: boolean) {
		error = null;
		const responses = await Promise.all(
			paths.map((path) => {
				const fd = new FormData();
				fd.set('path', path);
				return fetch(wanted ? '?/stage' : '?/unstage', { method: 'POST', body: fd });
			})
		);
		const outcomes = await Promise.all(responses.map((res) => res.json().catch(() => ({ type: 'error' }))));
		const refused = paths.filter((_, index) => outcomes[index].type !== 'success');
		if (refused.length) error = `Not staged: ${refused.join(', ')}`;
		await refreshAll();
	}

	async function resolveSite(path: string, choice: 'mine' | 'theirs') {
		error = null;
		const fd = new FormData();
		fd.set('path', path);
		fd.set('choice', choice);
		const res = await fetch('?/resolveSite', { method: 'POST', body: fd });
		const outcome = await res.json().catch(() => ({ type: 'error' }));
		if (outcome.type !== 'success') error = `Could not resolve ${path}`;
		await refreshAll();
	}

	async function runPublish() {
		publishing = true;
		error = null;
		result = null;
		try {
			const res = await fetch('/api/publish', { method: 'POST' });
			const data = await res.json();
			await refreshAll();
			if (!res.ok) {
				if (Array.isArray(data.results)) result = data;
				throw new Error(data.message ?? 'Publish failed');
			}
			result = data;
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		} finally {
			publishing = false;
		}
	}

	function outputLinks(output: string) {
		return Array.from(
			new Set(
				output.match(/https:\/\/[^\s)]+\.workers\.dev[^\s)]*|https:\/\/[^\s)]+\.pages\.dev[^\s)]*/g) ?? []
			)
		);
	}
</script>

<div class="publish-view">
	<header class="view-head">
		<a class="back" href={resolve('/[[stage=stage]]', {})} aria-label="Back to posts">‹</a>
		<h2>Publish</h2>
		<span class="summary">
			{changes.length} pending
			{#if totals.added || totals.deleted}
				· <em class="add">+{totals.added}</em> <em class="del">−{totals.deleted}</em>
			{/if}
		</span>
	</header>

	<div class="changes">
		{#if changes.length}
			<div class="stage-all">
				<span>
					{staged.length} of {changes.length} staged for next publish
					{#if stageable.length < changes.length}· {changes.length - stageable.length} edited on the site too{/if}
				</span>
				<button
					type="button"
					disabled={!stageable.length}
					onclick={() => setStaged(stageable.map((change) => change.path), staged.length !== stageable.length)}
				>
					{stageable.length && staged.length === stageable.length ? 'Unstage all' : 'Stage all'}
				</button>
			</div>
		{/if}
		{#each changes as change (change.path)}
			{@const bar = barSegments(change)}
			<div
				class="change-row"
				role="presentation"
				class:staged={change.staged}
				class:blocked={change.blocked}
				onpointerenter={() => hoverStart(change.path)}
				onpointerleave={hoverEnd}
			>
				<input
					type="checkbox"
					aria-label="{change.editedAfterStaging ? 'Restage' : 'Stage'} {change.title} for next publish"
					checked={change.staged}
					disabled={change.blocked}
					title={change.blocked ? 'Edited on the site and in the CMS: resolve first' : undefined}
					onchange={() => setStaged([change.path], !change.staged)}
				/>
				<a class="change-link" href={resolve('/[[stage=stage]]/posts/[slug]', { slug: change.slug })}>
					<span class="title">{change.title} <span class="date">{change.date}</span></span>
					<span class="right">
						{#if change.status === 'unpublish' || change.status === 'delete'}
							<span class="badge">{change.status === 'delete' ? 'remove' : 'unpublish'}</span>
						{/if}
						{#if change.blocked}
							<span class="badge site">site version</span>
						{/if}
						<span class="bar" aria-hidden="true">
							{#if bar.add}<i class="add" style:width="{bar.add}%"></i>{/if}
							{#if bar.del}<i class="del" style:width="{bar.del}%"></i>{/if}
						</span>
					</span>
					<span class="delta">
						{#if change.status === 'ready'}
							<em class="add">+{change.words} words</em>
						{:else if change.segments?.length === 0 && (change.added || change.deleted)}
							whitespace only
						{:else if change.added != null && change.deleted != null}
							<em class="add">+{change.added}</em>
							<em class="del">−{change.deleted}</em>
							{#if scaleWord(change)}· {scaleWord(change)}{/if}
						{:else}
							no baseline to diff
						{/if}
						· {change.blocked ? 'edited on the site too' : change.editedAfterStaging ? 'edited after staging · restage' : change.staged ? 'next' : 'ready'}
					</span>
				</a>
				{#if change.segments?.length}
					<button type="button" class="toggle" aria-expanded={pinned.has(change.path)} onclick={() => togglePinned(change.path)}>
						{change.segments.length} {change.segments.length === 1 ? 'change' : 'changes'}
					</button>
					{#if pinned.has(change.path) || hovered === change.path}
						<div class="segments" transition:slide={{ duration: 180 }}>
							{#each change.segments as segment, index (index)}
								<SegmentCard
									kind={segment.kind}
									label={segment.kind}
									theirs={segment.kind === 'removed' ? null : segment.theirs}
									yours={segment.kind === 'removed' ? segment.yours : segment.kind === 'modified' ? `was: ${segment.yours}` : null}
									strike={segment.kind === 'removed'}
								/>
							{/each}
						</div>
					{/if}
				{/if}
				{#if change.blocked}
					<span class="resolve">
						<button type="button" onclick={() => resolveSite(change.path, 'mine')}>keep draft</button>
						<button type="button" onclick={() => resolveSite(change.path, 'theirs')}>use site text</button>
						<a href={resolve('/[[stage=stage]]/posts/[slug]', { slug: change.slug })}>compare</a>
					</span>
				{/if}
			</div>
		{:else}
			<p class="empty">{pendingPush ? 'The captured publication is waiting for remote delivery.' : 'No content changes queued in the CMS.'}</p>
		{/each}
	</div>

	<button class="publish-btn" type="button" onclick={runPublish} disabled={publishing || (!staged.length && !canRetryPush)}>
		{publishing
			? 'Publishing…'
			: canRetryPush
				? 'Retry publish push'
				: !staged.length
					? 'Nothing staged'
					: pendingSchedule
						? 'Publish now instead and cancel the schedule'
						: `Publish ${staged.length} staged ${staged.length === 1 ? 'change' : 'changes'}`}
	</button>

	<PublishSchedule {schedule} drift={scheduleDrift} stagedCount={staged.length} blockedReason={scheduleBlockedReason} />

	{#if lastPublishedAt}
		<p class="note">last publication committed {new Date(lastPublishedAt).toLocaleString()}</p>
	{/if}
	{#if mastersBackup?.pending}
		<p class={mastersBackup.failed ? 'error' : 'note'} role={mastersBackup.failed ? 'alert' : undefined}>
			{mastersBackup.pending === 1 ? '1 image is' : `${mastersBackup.pending} images are`} not backed up yet.{mastersBackup.failed ? ' The last attempt failed and will be retried.' : ''}
		</p>
	{/if}
	{#if publicationRecovery && backupStatus}
		<RecoveryPanel publication={publicationRecovery} backup={backupStatus} disabled={publishing}
			onPublicationVerified={() => { result = null; error = null; }} />
	{/if}

	<div role="status" aria-atomic="true">
		{#if result}
			<section class="result" class:ok={result.ok}>
				<h3>{result.ok ? 'Published' : 'Publish errored'}</h3>
				{#if !result.push.ok && result.lastPublishedAt}
					<p>Committed but not pushed. Retry the publish push when the remote is available.</p>
				{/if}
				{#each result.results as target (target.name)}
					<details open={!target.ok}>
						<summary>
							<span>{target.name}</span>
							<em>{target.ok ? `ok · ${(target.durationMs / 1000).toFixed(1)}s` : 'failed'}</em>
						</summary>
						{#if outputLinks(target.output).length}
							<div class="links">
								{#each outputLinks(target.output) as link (link)}
									<a href={link} target="_blank" rel="noreferrer">{link}</a>
								{/each}
							</div>
						{/if}
						{#if !target.ok && target.output.trim()}
							<pre class="output-tail">{target.output.slice(-600)}</pre>
						{/if}
					</details>
				{/each}
			</section>
		{:else if error}
			<p class="error" role="alert">{error}</p>
		{/if}
	</div>
</div>

<style>
	.publish-view {
		max-width: 560px;
		margin: 0 auto;
		display: flex;
		flex-direction: column;
		gap: 16px;
		padding-top: 4vh;
	}

	.view-head {
		display: flex;
		align-items: baseline;
		gap: 10px;
	}

	.view-head .back {
		color: var(--ink-3);
		font-size: 18px;
		text-decoration: none;
	}

	.view-head h2 {
		font-family: var(--font-display);
		font-size: 26px;
		font-weight: 600;
		letter-spacing: -0.01em;
		margin: 0;
	}

	.summary {
		color: var(--ink-2);
		font-size: 13px;
	}

	.summary em,
	.delta em {
		font-style: normal;
	}

	.add {
		color: var(--ok);
	}

	.del {
		color: var(--danger);
	}

	.changes {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.stage-all {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		color: var(--ink-3);
		font-size: 11.5px;
		padding: 0 2px;
	}

	.toggle {
		grid-column: 2;
		justify-self: start;
		background: none;
		border: none;
		color: var(--ink-3);
		cursor: pointer;
		font: inherit;
		font-size: 11.5px;
		padding: 0;
	}

	.toggle[aria-expanded='true'] {
		color: var(--accent-ink);
	}

	.segments {
		grid-column: 2;
		padding-top: 6px;
	}

	.stage-all button {
		background: none;
		border: none;
		color: var(--accent-ink);
		cursor: pointer;
		font: inherit;
		font-size: 11.5px;
		padding: 0;
	}

	.change-row {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		gap: 10px;
		align-items: center;
		background: var(--bg);
		border: 1px solid var(--line);
		border-radius: 10px;
		padding: 10px 12px;
		font-size: 13px;
	}

	.change-row.staged {
		border-color: var(--accent);
	}

	.change-row:hover {
		border-color: var(--ink-3);
	}

	.change-row input {
		accent-color: var(--accent);
		margin: 0;
	}

	.change-row.blocked {
		border-style: dashed;
	}

	.resolve {
		grid-column: 2;
		display: flex;
		gap: 6px;
		align-items: baseline;
		font-size: 11.5px;
	}

	.resolve button {
		background: var(--hover);
		border: 1px solid var(--line);
		border-radius: 999px;
		color: inherit;
		cursor: pointer;
		font: inherit;
		font-size: 11.5px;
		padding: 2px 9px;
	}

	.resolve button:hover {
		border-color: var(--ink-3);
	}

	.resolve a {
		color: var(--ink-3);
		margin-left: auto;
	}

	.badge.site {
		background: color-mix(in srgb, var(--warn) 16%, transparent);
		color: var(--warn);
	}

	.stage-all button:disabled {
		color: var(--ink-3);
		cursor: not-allowed;
	}

	.change-link {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		gap: 4px 10px;
		color: inherit;
		text-decoration: none;
	}

	.title {
		font-weight: 600;
	}

	.date {
		color: var(--ink-3);
		font-size: 11px;
		font-weight: 400;
	}

	.right {
		grid-row: span 2;
		display: grid;
		gap: 5px;
		justify-items: end;
		align-content: center;
	}

	.badge {
		font-size: 10px;
		font-weight: 650;
		letter-spacing: 0.05em;
		text-transform: uppercase;
		border-radius: 999px;
		padding: 2px 8px;
		background: color-mix(in srgb, var(--danger) 12%, transparent);
		color: var(--danger);
	}

	.delta {
		color: var(--ink-3);
		font-size: 11px;
		display: flex;
		gap: 5px;
	}

	.bar {
		display: flex;
		gap: 1px;
		height: 5px;
		width: 54px;
		border-radius: 3px;
		overflow: hidden;
		background: var(--hover);
	}

	.bar i {
		display: block;
		height: 100%;
	}

	.bar i.add {
		background: var(--ok);
	}

	.bar i.del {
		background: var(--danger);
	}

	.publish-btn {
		background: var(--accent);
		border: none;
		border-radius: var(--radius);
		color: var(--on-accent);
		cursor: pointer;
		font: inherit;
		font-size: 13px;
		font-weight: 600;
		padding: 11px;
	}

	.publish-btn:hover:not(:disabled) {
		background: var(--accent-ink);
	}

	.publish-btn:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}

	.note {
		color: var(--ink-3);
		font-size: 11.5px;
		text-align: center;
		margin: -6px 0 0;
	}

	.empty {
		color: var(--ink-3);
		font-size: 13px;
		text-align: center;
		padding: 18px;
		margin: 0;
	}

	.result {
		border-left: 3px solid var(--danger);
		display: grid;
		gap: 8px;
		padding-left: 10px;
		font-size: 12px;
	}

	.result.ok {
		border-color: var(--ok);
	}

	.result h3 {
		margin: 0;
		font-size: 13px;
	}

	.result details {
		background: var(--bg);
		border: 1px solid var(--line);
		border-radius: 8px;
		padding: 6px 8px;
	}

	.result summary {
		cursor: pointer;
		display: flex;
		justify-content: space-between;
		font-size: 12px;
	}

	.result summary em {
		font-style: normal;
		color: var(--danger);
	}

	.result.ok summary em {
		color: var(--ok);
	}

	.links {
		display: grid;
		gap: 4px;
		margin-top: 6px;
	}

	.links a {
		color: var(--accent-ink);
		font-size: 11px;
		word-break: break-all;
	}

	.output-tail {
		background: var(--paper);
		border-radius: 6px;
		color: var(--ink-2);
		font-family: var(--font-mono);
		font-size: 10.5px;
		margin: 6px 0 0;
		max-height: 160px;
		overflow: auto;
		padding: 6px 8px;
		white-space: pre-wrap;
		word-break: break-word;
	}

	.error {
		background: color-mix(in srgb, var(--danger) 10%, transparent);
		border-radius: var(--radius);
		color: var(--danger);
		font-size: 12px;
		margin: 0;
		padding: 8px 12px;
	}
</style>
