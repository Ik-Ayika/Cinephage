<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { AlertCircle, Check, RefreshCw, Users } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { FormCheckbox } from '#lib/components/ui/form/index.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { getSeerrPeople, saveSeerrSync, type SeerrSyncUpdate } from '#lib/api/seerr-sync.js';
	import type { SeerrSyncOverview, SeerrSyncPeople } from '#lib/shared/seerr-sync.js';
	import SeerrAccessModal from './SeerrAccessModal.svelte';

	interface Props {
		initial: SeerrSyncOverview;
		/** Suggested until Seerr has been set up. */
		defaultCallbackUrl: string;
	}

	let { initial, defaultCallbackUrl }: Props = $props();

	let { config, status } = $state(untrack(() => $state.snapshot(initial)));
	let url = $state(untrack(() => initial.config.url));
	let apiKey = $state('');
	let callbackUrl = $state(
		untrack(() => (initial.config.url ? initial.config.callbackUrl : defaultCallbackUrl))
	);
	let autoSync = $state(untrack(() => initial.config.autoSyncAccounts));
	let people = $state.raw<SeerrSyncPeople | null>(null);
	let peopleError = $state<string | null>(null);
	let saving = $state(false);
	let accessOpen = $state(false);

	const problem = $derived(status.lastError ?? peopleError);
	const unmatched = $derived(
		people?.seerr.filter(
			({ id, matchedUserId }) =>
				config.accounts[id] === undefined && !(config.autoSyncAccounts && matchedUserId)
		).length ?? 0
	);
	/** Nothing to configure while everybody is matched automatically. */
	const needsAccess = $derived(
		people !== null &&
			(!config.autoSyncAccounts || unmatched > 0 || Object.keys(config.accounts).length > 0)
	);

	onMount(() => {
		if (config.hasApiKey) void loadPeople();
	});

	async function loadPeople() {
		try {
			people = await getSeerrPeople();
			peopleError = null;
		} catch (error) {
			people = null;
			peopleError = error instanceof Error ? error.message : String(error);
		}
	}

	/** Changes only what is given: the rest stays as it was last saved. */
	async function save(changes: Partial<SeerrSyncUpdate>, done: string): Promise<boolean> {
		saving = true;
		try {
			const { enabled, autoSyncAccounts, accounts } = config;
			({ config, status } = await saveSeerrSync({
				enabled,
				url: config.url,
				apiKey: '',
				callbackUrl: config.callbackUrl,
				autoSyncAccounts,
				accounts,
				...changes
			}));
			toasts.success(done);
			return true;
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : m.common_failedToSave());
			return false;
		} finally {
			saving = false;
		}
	}

	async function saveConnection(changes: Partial<SeerrSyncUpdate>, done: string) {
		if (!(await save({ url, apiKey, callbackUrl, ...changes }, done))) return;
		apiKey = '';
		if (config.hasApiKey) await loadPeople();
	}

	async function toggleEnabled(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		if (input.checked) await saveConnection({ enabled: true }, m.seerrSync_enabled());
		else await save({ enabled: false }, m.seerrSync_disabled());
		input.checked = config.enabled;
	}

	async function toggleAutoSync(autoSyncAccounts: boolean) {
		await save({ autoSyncAccounts }, m.seerrSync_saved());
		autoSync = config.autoSyncAccounts;
	}

	async function saveAccess(accounts: Record<string, string>) {
		if (await save({ accounts }, m.seerrSync_saved())) accessOpen = false;
	}
</script>

<SettingsSection
	title={m.seerrSync_title()}
	titleBadge={m.common_wip()}
	description={m.seerrSync_description()}
>
	{#snippet actions()}
		<input
			type="checkbox"
			class="toggle toggle-primary"
			checked={config.enabled}
			disabled={saving}
			onchange={toggleEnabled}
			aria-label={m.seerrSync_title()}
		/>
	{/snippet}

	<div class="settings-item">
		<p class="text-sm text-base-content/70">{m.seerrSync_hint()}</p>

		{#if !config.enabled}
			<div class="mt-3 flex items-center gap-2 text-sm text-warning">
				<AlertCircle class="h-4 w-4 shrink-0" />
				<span>{m.seerrSync_disabledHint()}</span>
			</div>
		{/if}

		<div class="mt-4">
			<label class="label" for="seerr-url">
				<span class="label-text">{m.seerrSync_url()}</span>
			</label>
			<input
				id="seerr-url"
				type="url"
				class="input-bordered input w-full font-mono"
				placeholder="http://seerr:5055"
				bind:value={url}
			/>
		</div>

		<div class="mt-4">
			<label class="label" for="seerr-api-key">
				<span class="label-text">{m.settings_system_apiKeyLabel()}</span>
			</label>
			<input
				id="seerr-api-key"
				type="password"
				class="input-bordered input w-full font-mono"
				autocomplete="off"
				placeholder={config.hasApiKey ? '\u2022'.repeat(32) : undefined}
				aria-describedby="seerr-api-key-help"
				bind:value={apiKey}
			/>
			<p id="seerr-api-key-help" class="mt-2 text-sm text-base-content/70">
				{config.hasApiKey ? m.seerrSync_apiKeyStored() : m.seerrSync_apiKeyHelp()}
			</p>
		</div>

		<div class="mt-4">
			<label class="label" for="seerr-callback-url">
				<span class="label-text">{m.seerrSync_callbackUrl()}</span>
			</label>
			<input
				id="seerr-callback-url"
				type="url"
				class="input-bordered input w-full font-mono"
				placeholder="http://cinephage:3000"
				aria-describedby="seerr-callback-url-help"
				bind:value={callbackUrl}
			/>
			<p id="seerr-callback-url-help" class="mt-2 text-sm text-base-content/70">
				{m.seerrSync_callbackUrlHelp()}
			</p>
		</div>

		<div class="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
			<FormCheckbox
				label={m.seerrSync_autoSync()}
				description={m.seerrSync_autoSyncHelp()}
				disabled={saving}
				bind:checked={autoSync}
				onchange={toggleAutoSync}
			/>
			{#if needsAccess}
				<button
					class="btn shrink-0 gap-2 btn-sm"
					onclick={() => (accessOpen = true)}
					disabled={saving}
				>
					<Users class="h-4 w-4" />
					{m.seerrSync_configureAccess()}
				</button>
			{/if}
		</div>
		{#if unmatched > 0}
			<div class="mt-2 flex items-center gap-2 text-sm text-warning">
				<AlertCircle class="h-4 w-4 shrink-0" />
				<span>{m.seerrSync_unmatched({ count: unmatched })}</span>
			</div>
		{/if}

		{#if problem}
			<div class="mt-4 flex items-center gap-2 text-sm text-error" role="alert">
				<AlertCircle class="h-4 w-4 shrink-0" />
				<span>{problem}</span>
			</div>
		{/if}

		<div class="mt-4 flex justify-end">
			<button
				class="btn w-full gap-2 btn-primary btn-sm sm:w-auto"
				onclick={() => saveConnection({}, m.seerrSync_saved())}
				disabled={saving}
			>
				{#if saving}
					<RefreshCw class="h-4 w-4 animate-spin" />
					{m.common_saving()}
				{:else}
					<Check class="h-4 w-4" />
					{m.action_save()}
				{/if}
			</button>
		</div>
	</div>
</SettingsSection>

{#if accessOpen && people}
	<SeerrAccessModal
		{people}
		accounts={config.accounts}
		autoSync={config.autoSyncAccounts}
		{saving}
		onSave={saveAccess}
		onClose={() => (accessOpen = false)}
	/>
{/if}
