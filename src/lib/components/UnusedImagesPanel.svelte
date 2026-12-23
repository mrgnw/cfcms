<script lang="ts">
	import { deserialize } from '$app/forms';
	import { resolve } from '$app/paths';

	type UnusedImage = { name: string; bytes: number; createdAt: string; ageDays: number };
	type Outcome = { deleted: number; kept: number; failed: string[] };

	let busy = $state(false);
	let error = $state<string | null>(null);
	let images = $state.raw<UnusedImage[] | null>(null);
	let outcome = $state.raw<Outcome | null>(null);

	const totalBytes = $derived((images ?? []).reduce((sum, image) => sum + image.bytes, 0));

	const size = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

	async function post(action: string, fd: FormData) {
		const res = await fetch(`?/${action}`, { method: 'POST', body: fd }).catch(() => null);
		if (!res) throw new Error('Network error');
		const result = deserialize(await res.text());
		if (result.type === 'failure') throw new Error(String(result.data?.message ?? `HTTP ${res.status}`));
		if (result.type !== 'success') throw new Error(`HTTP ${res.status}`);
		return result.data as Record<string, unknown>;
	}

	async function run<T>(work: () => Promise<T>) {
		busy = true;
		error = null;
		try {
			return await work();
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		} finally {
			busy = false;
		}
	}

	async function find() {
		outcome = null;
		const data = await run(() => post('findUnusedImages', new FormData()));
		if (data) images = (data.unusedImages as { images: UnusedImage[] }).images;
	}

	async function remove() {
		if (!images) return;
		const fd = new FormData();
		for (const image of images) fd.append('name', image.name);
		const data = await run(() => post('deleteUnusedImages', fd));
		if (!data) return;
		outcome = data.removedImages as Outcome;
		images = null;
	}
</script>

<section>
	<h3>Clean up unused images</h3>
	<p class="hint">
		Finds images that no post, draft or saved version uses and that were added over 30 days ago. Nothing is removed
		until you confirm the list. Image storage must be set up, because removing an image also removes its stored
		copies.
	</p>

	{#if error}
		<p class="error">{error}</p>
	{/if}

	{#if outcome}
		<p class="status" role="status">
			Removed {outcome.deleted} {outcome.deleted === 1 ? 'image' : 'images'}.
			{#if outcome.kept > 0}
				{outcome.kept} {outcome.kept === 1 ? 'is' : 'are'} in use again and {outcome.kept === 1 ? 'was' : 'were'} kept.
			{/if}
			{#if outcome.failed.length > 0}
				{outcome.failed.length} could not be removed and {outcome.failed.length === 1 ? 'was' : 'were'} left in
				place; try again later: {outcome.failed.join(', ')}
			{/if}
		</p>
	{/if}

	{#if images}
		<p class="status" role="status">
			{images.length}
			{images.length === 1 ? 'unused image' : 'unused images'}, {size(totalBytes)} in total.
		</p>
		<div class="rows">
			{#each images as image (image.name)}
				<div class="drow">
					<img src={resolve('/img/[name]', { name: image.name })} alt="" loading="lazy" width="40" height="40" />
					<span class="what">
						<strong>{image.name}</strong>
						<small>added {image.createdAt.slice(0, 10)} · {image.ageDays} days ago · {size(image.bytes)}</small>
					</span>
				</div>
			{:else}
				<p class="empty">Nothing to clean up.</p>
			{/each}
		</div>
		<span class="actions">
			{#if images.length > 0}
				<button type="button" class="danger" disabled={busy} onclick={remove}>
					Remove {images.length} {images.length === 1 ? 'image' : 'images'}
				</button>
			{/if}
			<button type="button" disabled={busy} onclick={() => (images = null)}>Cancel</button>
		</span>
	{:else}
		<span class="actions">
			<button type="button" disabled={busy} onclick={find}>Find unused images</button>
		</span>
	{/if}
</section>

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	h3 {
		font-size: 14px;
		font-weight: 600;
		margin: 0;
	}

	.hint {
		color: var(--ink-3);
		font-size: 12.5px;
		margin: 0;
	}

	.rows {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.drow {
		display: flex;
		align-items: center;
		gap: 10px;
		background: var(--bg);
		border: 1px solid var(--line);
		border-radius: 10px;
		padding: 8px 12px;
	}

	.drow img {
		border-radius: 6px;
		flex-shrink: 0;
		object-fit: cover;
	}

	.what {
		display: grid;
		gap: 3px;
		font-size: 13px;
		min-width: 0;
	}

	.what small {
		color: var(--ink-3);
		font-size: 11px;
	}

	.actions {
		display: flex;
		gap: 6px;
	}

	button {
		border: 1px solid var(--line);
		background: var(--paper);
		border-radius: 999px;
		font: inherit;
		font-size: 11px;
		padding: 4px 10px;
		color: var(--ink-2);
		cursor: pointer;
	}

	button.danger {
		color: var(--danger);
	}

	button:hover:not(:disabled) {
		background: var(--hover);
	}

	button:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.empty {
		color: var(--ink-3);
		font-size: 13px;
		margin: 0;
		padding: 6px 0;
	}

	.status {
		color: var(--ink-2);
		font-size: 12px;
		margin: 0;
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
