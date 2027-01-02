/** The part of Seerr's API that the request sync uses. */

import { z } from 'zod';
import { ExternalServiceError } from '#lib/errors/index.js';
import { fetchFromConfiguredOrigin } from '#lib/server/http/ssrf-protection.js';

const PAGE_SIZE = 100;
/** Ends a listing that never gets short. */
const MAX_PAGES = 50;
const TIMEOUT_MS = 15_000;

/** Seerr's MediaRequestStatus. */
export const SEERR_STATUS = {
	pending: 1,
	approved: 2,
	declined: 3,
	failed: 4,
	completed: 5
} as const;

/**
 * Notifications that say a request changed: pending, approved, available,
 * failed, declined, approved automatically.
 */
const WEBHOOK_TYPES = 2 + 4 + 8 + 16 + 64 + 128;
const WEBHOOK_PAYLOAD = JSON.stringify({ '{{request}}': { requestId: '{{request_id}}' } });

const requestSchema = z.object({
	id: z.number().int(),
	status: z.number().int(),
	type: z.string(),
	is4k: z.boolean().default(false),
	createdAt: z.string(),
	updatedAt: z.string(),
	media: z.object({ tmdbId: z.number().int() }),
	requestedBy: z.object({ id: z.number().int() }),
	seasons: z.array(z.object({ seasonNumber: z.number().int() })).default([])
});

export type SeerrApiRequest = z.infer<typeof requestSchema>;

const userSchema = z.object({
	id: z.number().int(),
	displayName: z.string().nullish(),
	jellyfinUserId: z.string().nullish(),
	plexId: z.number().nullish()
});

export type SeerrApiUser = z.infer<typeof userSchema>;

/** Other fields are kept, so that nothing is lost when it is written back. */
const webhookSchema = z.looseObject({
	enabled: z.boolean(),
	types: z.number().optional(),
	options: z.looseObject({
		webhookUrl: z.string().default(''),
		authHeader: z.string().nullish()
	})
});

const mediaSchema = z.object({
	mediaInfo: z
		.object({
			requests: z
				.array(z.object({ id: z.number().int(), status: z.number().int(), is4k: z.boolean() }))
				.default([])
		})
		.nullish()
});

/** Seerr answered, and the answer was no. */
export class SeerrRefusal extends ExternalServiceError {
	constructor(
		readonly status: number,
		message: string
	) {
		super('Seerr', message);
	}
}

export class SeerrClient {
	constructor(
		private readonly baseUrl: string,
		private readonly apiKey: string
	) {}

	private async call(
		method: string,
		path: string,
		{ body, asUser }: { body?: unknown; asUser?: number } = {}
	): Promise<unknown> {
		let response: Response;
		try {
			response = await fetchFromConfiguredOrigin(
				`${this.baseUrl}/api/v1${path}`,
				{
					method,
					headers: {
						Accept: 'application/json',
						'X-API-Key': this.apiKey,
						...(asUser !== undefined && { 'X-API-User': String(asUser) }),
						...(body !== undefined && { 'Content-Type': 'application/json' })
					},
					body: body === undefined ? undefined : JSON.stringify(body),
					trustedPrivateOrigin: URL.parse(this.baseUrl)?.origin
				},
				TIMEOUT_MS
			);
		} catch (error) {
			throw new ExternalServiceError(
				'Seerr',
				`could not be reached: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		if (response.status === 204) return null;
		const answer = (await response.json().catch(() => null)) as {
			message?: unknown;
			error?: unknown;
		} | null;
		// 202 is what Seerr sends when it did not take a request.
		if (!response.ok || response.status === 202) {
			const said = [answer?.message, answer?.error].find((text) => typeof text === 'string');
			throw new SeerrRefusal(response.status, said ?? `answered with HTTP ${response.status}`);
		}
		if (answer === null) throw new ExternalServiceError('Seerr', 'sent something else than JSON');
		return answer;
	}

	private parse<T>(schema: z.ZodType<T>, value: unknown): T {
		const parsed = schema.safeParse(value);
		if (!parsed.success) throw new ExternalServiceError('Seerr', 'sent an unexpected answer');
		return parsed.data;
	}

	/** Pages through a listing until it ends, or until `enough` says so. */
	private async list<T>(
		path: string,
		schema: z.ZodType<T>,
		enough: (item: T) => boolean = () => false
	): Promise<T[]> {
		const all: T[] = [];
		const page = z.object({ results: z.array(schema) });
		for (let index = 0; index < MAX_PAGES; index++) {
			const separator = path.includes('?') ? '&' : '?';
			const { results } = this.parse(
				page,
				await this.call('GET', `${path}${separator}take=${PAGE_SIZE}&skip=${index * PAGE_SIZE}`)
			);
			for (const item of results) {
				if (enough(item)) return all;
				all.push(item);
			}
			if (results.length < PAGE_SIZE) break;
		}
		return all;
	}

	/** Fails unless the key is one of an administrator. */
	async checkAccess(): Promise<void> {
		await this.call('GET', '/settings/notifications/webhook');
	}

	users(): Promise<SeerrApiUser[]> {
		return this.list('/user', userSchema);
	}

	/** Every request that changed after this moment. */
	changedSince(since: string): Promise<SeerrApiRequest[]> {
		const from = Date.parse(since);
		return this.list(
			'/request?sort=modified',
			requestSchema,
			({ updatedAt }) => Date.parse(updatedAt) < from
		);
	}

	pendingRequests(): Promise<SeerrApiRequest[]> {
		return this.list('/request?filter=pending', requestSchema);
	}

	/** Null when the request is gone. */
	async request(id: number): Promise<SeerrApiRequest | null> {
		const read = async () => {
			try {
				return this.parse(requestSchema, await this.call('GET', `/request/${id}`));
			} catch (error) {
				if (error instanceof SeerrRefusal && error.status === 404) return null;
				throw error;
			}
		};
		const found = await read();
		if (found) return found;
		// Seerr says 404 for a database it cannot read as well.
		await this.call('GET', '/request/count');
		return read();
	}

	/** Asks as this person, so that Seerr's own rules for them apply. */
	async createRequest(
		asUser: number,
		wanted: { mediaType: 'movie' | 'series'; tmdbId: number; seasons: number[] }
	): Promise<SeerrApiRequest> {
		const series = wanted.mediaType === 'series';
		return this.parse(
			requestSchema,
			await this.call('POST', '/request', {
				asUser,
				body: {
					mediaType: series ? 'tv' : 'movie',
					mediaId: wanted.tmdbId,
					...(series && { seasons: wanted.seasons })
				}
			})
		);
	}

	/** Open requests for one title, 4K left out. */
	async openRequestIds(mediaType: 'movie' | 'series', tmdbId: number): Promise<number[]> {
		const path = mediaType === 'movie' ? 'movie' : 'tv';
		const { mediaInfo } = this.parse(mediaSchema, await this.call('GET', `/${path}/${tmdbId}`));
		return (mediaInfo?.requests ?? [])
			.filter(
				({ status, is4k }) =>
					!is4k && (status === SEERR_STATUS.pending || status === SEERR_STATUS.approved)
			)
			.map(({ id }) => id);
	}

	async decide(id: number, decision: 'approve' | 'decline'): Promise<void> {
		await this.call('POST', `/request/${id}/${decision}`);
	}

	async deleteRequest(id: number): Promise<void> {
		await this.call('DELETE', `/request/${id}`);
	}

	/**
	 * Points Seerr's webhook here. It has only one, so a webhook that goes
	 * somewhere else is left alone, and the answer is false.
	 */
	async connectWebhook(webhookUrl: string, token: string): Promise<boolean> {
		const current = this.parse(
			webhookSchema,
			await this.call('GET', '/settings/notifications/webhook')
		);
		const { options } = current;
		const ours = options.authHeader === token;
		if (options.webhookUrl && !ours) return false;
		if (
			ours &&
			current.enabled &&
			options.webhookUrl === webhookUrl &&
			current.types === WEBHOOK_TYPES
		) {
			return true;
		}
		await this.call('POST', '/settings/notifications/webhook', {
			body: {
				...current,
				enabled: true,
				types: WEBHOOK_TYPES,
				options: {
					...options,
					webhookUrl,
					authHeader: token,
					jsonPayload: WEBHOOK_PAYLOAD,
					supportVariables: false
				}
			}
		});
		return true;
	}

	/** Takes the webhook out again, if it is the one set up above. */
	async disconnectWebhook(token: string): Promise<void> {
		const current = this.parse(
			webhookSchema,
			await this.call('GET', '/settings/notifications/webhook')
		);
		if (!token || current.options.authHeader !== token) return;
		await this.call('POST', '/settings/notifications/webhook', {
			body: {
				...current,
				enabled: false,
				options: { ...current.options, webhookUrl: '', authHeader: '' }
			}
		});
	}
}
