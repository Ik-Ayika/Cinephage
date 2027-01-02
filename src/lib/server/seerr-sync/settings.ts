/** Owns the `seerr_sync` settings key. The API key and the token are encrypted. */

import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ValidationError } from '#lib/errors/index.js';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { decryptSettingValue, encryptSettingValue } from '#lib/server/settings/secretSettings.js';

const SETTINGS_KEY = 'seerr_sync';

const httpUrl = z
	.string()
	.trim()
	.refine((value) => value === '' || /^https?:$/.test(URL.parse(value)?.protocol ?? ''), {
		message: 'Must be an http or https address'
	})
	.transform((value) => value.replace(/\/+$/, ''));

const storedSchema = z.object({
	enabled: z.boolean().default(false),
	url: z.string().default(''),
	apiKey: z.string().default(''),
	callbackUrl: z.string().default(''),
	autoSyncAccounts: z.boolean().default(true),
	accounts: z.record(z.string(), z.string()).default({}),
	/** What Seerr has to send along with its webhook. */
	webhookToken: z.string().default(''),
	/** Older requests are history, which the import takes over. */
	since: z.string().nullable().default(null)
});

export type SeerrSyncSettings = z.infer<typeof storedSchema>;

export const seerrSyncUpdateSchema = z.strictObject({
	enabled: z.boolean(),
	url: httpUrl,
	/** Left out or empty: the stored one stays. */
	apiKey: z.string().trim().max(500).optional(),
	callbackUrl: httpUrl,
	autoSyncAccounts: z.boolean(),
	accounts: z.record(z.string().regex(/^\d+$/), z.string())
});

export async function getSeerrSyncSettings(): Promise<SeerrSyncSettings> {
	const row = await db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, SETTINGS_KEY))
		.get();
	try {
		return storedSchema.parse(JSON.parse(decryptSettingValue(SETTINGS_KEY, row?.value) ?? '{}'));
	} catch {
		// A row that cannot be read must not send anything anywhere.
		return storedSchema.parse({});
	}
}

/** The key to use for this address: a stored one is never sent to a new host. */
function apiKeyFor(
	stored: SeerrSyncSettings,
	{ url, apiKey }: Pick<z.infer<typeof seerrSyncUpdateSchema>, 'url' | 'apiKey'>
): string {
	if (apiKey) return apiKey;
	if (stored.apiKey && URL.parse(stored.url)?.origin !== URL.parse(url)?.origin) {
		throw new ValidationError('Enter the API key again for the new address');
	}
	return stored.apiKey;
}

export async function saveSeerrSyncSettings(
	update: z.infer<typeof seerrSyncUpdateSchema>
): Promise<SeerrSyncSettings> {
	const stored = await getSeerrSyncSettings();
	const apiKey = apiKeyFor(stored, update);
	if (update.enabled && (!update.url || !apiKey)) {
		throw new ValidationError('The address and the API key of Seerr are needed');
	}
	// Seerr stores its times without the fraction of the second.
	const thisSecond = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
	const next: SeerrSyncSettings = {
		...update,
		apiKey,
		webhookToken: stored.webhookToken || randomBytes(32).toString('hex'),
		since: update.enabled && !stored.enabled ? thisSecond : stored.since
	};
	const value = encryptSettingValue(SETTINGS_KEY, JSON.stringify(next));
	await db
		.insert(settings)
		.values({ key: SETTINGS_KEY, value })
		.onConflictDoUpdate({ target: settings.key, set: { value } });
	return next;
}
