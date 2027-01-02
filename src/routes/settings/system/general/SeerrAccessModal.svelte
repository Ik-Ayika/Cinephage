<script lang="ts">
	import { untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { CheckCircle, ChevronDown, ChevronUp, XCircle } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { ModalFooter, ModalHeader, ModalWrapper } from '#lib/components/ui/modal/index.js';
	import type { SeerrSyncPeople } from '#lib/shared/seerr-sync.js';

	interface Props {
		people: SeerrSyncPeople;
		/** Seerr user id -> account here, or empty for no access. */
		accounts: Record<string, string>;
		autoSync: boolean;
		saving: boolean;
		onSave: (accounts: Record<string, string>) => void;
		onClose: () => void;
	}

	let { people, accounts, autoSync, saving, onSave, onClose }: Props = $props();

	type Person = SeerrSyncPeople['seerr'][number];
	type Column = 'status' | 'name';

	const AUTOMATIC = 'automatic';
	const NO_ACCESS = '';

	let draft = $state(untrack(() => ({ ...accounts })));
	let sort = $state<{ column: Column; direction: 'asc' | 'desc' }>({
		column: 'name',
		direction: 'asc'
	});
	let bulkChoice = $state(NO_ACCESS);
	const selectedIds = new SvelteSet<number>();

	const accountName = (id: string | null) => people.accounts.find((a) => a.id === id)?.name;

	/** What the select shows: an account, no access, or the automatic match. */
	function choiceOf({ id }: Person): string {
		const chosen = draft[id];
		if (chosen === NO_ACCESS || (chosen && accountName(chosen))) return chosen;
		return autoSync ? AUTOMATIC : NO_ACCESS;
	}

	const hasAccess = (person: Person) => {
		const choice = choiceOf(person);
		return choice === AUTOMATIC ? person.matchedUserId !== null : choice !== NO_ACCESS;
	};

	const rows = $derived(
		people.seerr.toSorted((a, b) => {
			const byName = a.name.localeCompare(b.name);
			const order =
				sort.column === 'status' ? Number(hasAccess(a)) - Number(hasAccess(b)) || byName : byName;
			return sort.direction === 'asc' ? order : -order;
		})
	);
	const allSelected = $derived(rows.length > 0 && selectedIds.size === rows.length);
	const someSelected = $derived(selectedIds.size > 0 && !allSelected);

	function updateSort(column: Column) {
		const flip = sort.column === column && sort.direction === 'asc';
		sort = { column, direction: flip ? 'desc' : 'asc' };
	}

	function select(id: number, selected: boolean) {
		if (selected) selectedIds.add(id);
		else selectedIds.delete(id);
	}

	function selectAll(selected: boolean) {
		for (const { id } of people.seerr) select(id, selected);
	}

	function choose(id: number, choice: string) {
		if (choice === AUTOMATIC) delete draft[id];
		else draft[id] = choice;
	}

	function applyToSelected() {
		for (const id of selectedIds) choose(id, bulkChoice);
		selectedIds.clear();
	}
</script>

{#snippet options(automatic: string)}
	{#if autoSync}<option value={AUTOMATIC}>{automatic}</option>{/if}
	<option value={NO_ACCESS}>{m.seerrSync_noAccess()}</option>
	{#each people.accounts as account (account.id)}
		<option value={account.id}>{account.name}</option>
	{/each}
{/snippet}

{#snippet checkbox(person: Person)}
	<input
		type="checkbox"
		class="checkbox checkbox-sm checkbox-primary"
		checked={selectedIds.has(person.id)}
		onchange={(e) => select(person.id, e.currentTarget.checked)}
		aria-label={person.name}
	/>
{/snippet}

{#snippet status(person: Person)}
	{#if hasAccess(person)}
		<span class="badge gap-1 badge-success">
			<CheckCircle class="h-3 w-3" />
			<span class="text-xs">{m.seerrSync_synced()}</span>
		</span>
	{:else}
		<span class="badge gap-1 badge-ghost">
			<XCircle class="h-3 w-3" />
			<span class="text-xs">{m.seerrSync_noAccess()}</span>
		</span>
	{/if}
{/snippet}

{#snippet account(person: Person)}
	{const match = $derived(accountName(person.matchedUserId))}
	<select
		class="select-bordered select w-full select-sm"
		value={choiceOf(person)}
		onchange={(e) => choose(person.id, e.currentTarget.value)}
		aria-label="{m.seerrSync_account()}: {person.name}"
	>
		{@render options(match ? m.seerrSync_automatic({ name: match }) : m.seerrSync_automaticNone())}
	</select>
{/snippet}

{#snippet sortable(column: Column, label: string)}
	<button class="flex items-center gap-1 hover:text-primary" onclick={() => updateSort(column)}>
		{label}
		{#if sort.column === column}
			{#if sort.direction === 'asc'}
				<ChevronUp class="h-3 w-3" />
			{:else}
				<ChevronDown class="h-3 w-3" />
			{/if}
		{/if}
	</button>
{/snippet}

<ModalWrapper open {onClose} maxWidth="3xl" labelledBy="seerr-access-title" flexContent>
	<ModalHeader id="seerr-access-title" title={m.seerrSync_configureAccess()} {onClose} />
	<p class="mb-4 text-sm text-base-content/70">{m.seerrSync_accessDescription()}</p>

	{#if selectedIds.size > 0}
		<div class="mb-4 rounded-lg bg-base-200 p-3">
			<div class="mb-2 text-sm font-medium">{m.common_selected({ count: selectedIds.size })}</div>
			<div class="flex gap-2">
				<select
					class="select-bordered select min-w-0 flex-1 select-sm sm:max-w-64"
					bind:value={bulkChoice}
					aria-label={m.seerrSync_account()}
				>
					{@render options(m.seerrSync_automaticAny())}
				</select>
				<button class="btn btn-sm" onclick={applyToSelected}>{m.action_apply()}</button>
			</div>
		</div>
	{/if}

	<div class="min-h-0 flex-1 overflow-y-auto">
		<div class="space-y-3 sm:hidden">
			<div class="rounded-lg border border-base-300/80 bg-base-100 px-3 py-2 shadow-sm">
				<label class="flex items-center gap-2 text-xs font-medium">
					<input
						type="checkbox"
						class="checkbox checkbox-sm checkbox-primary"
						checked={allSelected}
						indeterminate={someSelected}
						onchange={(e) => selectAll(e.currentTarget.checked)}
					/>
					{m.action_selectAll()}
				</label>
			</div>
			{#each rows as person (person.id)}
				<div
					class="rounded-xl border bg-base-100 p-3 transition-all duration-150 {selectedIds.has(
						person.id
					)
						? 'border-primary/50 ring-1 ring-primary/30'
						: 'border-base-300/80'}"
				>
					<div class="mb-2 flex items-center justify-between gap-2">
						<div class="flex min-w-0 items-center gap-2.5">
							{@render checkbox(person)}
							<span class="truncate text-sm font-bold">{person.name}</span>
						</div>
						{@render status(person)}
					</div>
					{@render account(person)}
				</div>
			{/each}
		</div>

		<div class="hidden sm:block">
			<table class="table table-sm">
				<thead>
					<tr>
						<th class="w-10">
							<input
								type="checkbox"
								class="checkbox checkbox-sm checkbox-primary"
								checked={allSelected}
								indeterminate={someSelected}
								onchange={(e) => selectAll(e.currentTarget.checked)}
								aria-label={m.action_selectAll()}
							/>
						</th>
						<th>{@render sortable('status', m.common_status())}</th>
						<th>{@render sortable('name', m.common_name())}</th>
						<th>{m.seerrSync_account()}</th>
					</tr>
				</thead>
				<tbody>
					{#each rows as person (person.id)}
						<tr class="hover">
							<td class="w-10">{@render checkbox(person)}</td>
							<td class="whitespace-nowrap">{@render status(person)}</td>
							<td><div class="max-w-48 truncate font-bold">{person.name}</div></td>
							<td class="w-1/2">{@render account(person)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	</div>

	<ModalFooter onCancel={onClose} onSave={() => onSave($state.snapshot(draft))} {saving} />
</ModalWrapper>
