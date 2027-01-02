/**
 * Keeps the open requests of Cinephage and of a running Seerr the same: one made
 * on either side appears on the other, and the first decision counts for both.
 *
 * Changes travel at once: those made here through the request events, those made
 * in Seerr through its webhook. The webhook only names a request, whose state is
 * then read from Seerr. A check every few minutes picks up what neither told.
 *
 * Whether a title is available is not passed on, as each side sees that itself.
 */

import { timingSafeEqual } from 'node:crypto';
import { and, eq, gte, inArray, isNull } from 'drizzle-orm';
import { createChildLogger } from '#lib/logging/index.js';
import { blockedMediaService } from '#lib/server/blocked-media/service.js';
import { db } from '#lib/server/db/index.js';
import { movies, requests, seerrRequestLinks, series } from '#lib/server/db/schema.js';
import { getRequestNotificationService } from '#lib/server/requests/RequestNotificationService.js';
import { getRequestService } from '#lib/server/requests/RequestService.js';
import { getRequestSettingsService } from '#lib/server/requests/RequestSettingsService.js';
import {
	requestStreamEvents,
	type RequestRefreshPayload
} from '#lib/server/requests/RequestStreamEvents.js';
import { ACTIVE_REQUEST_STATUSES, RequestError } from '#lib/server/requests/types.js';
import { getUserRequestSettingsService } from '#lib/server/requests/UserRequestSettingsService.js';
import {
	lookUpTitles,
	placeholderTitle,
	titleKey,
	type FoundTitle
} from '#lib/server/seerr-import/tmdb-titles.js';
import type {
	SeerrSyncOverview,
	SeerrSyncPeople,
	SeerrSyncSkip,
	SeerrSyncSkipReason,
	SeerrWebhookState
} from '#lib/shared/seerr-sync.js';
import { matchPeople, seerrUserOf, type Account, type People } from './people.js';
import {
	SEERR_STATUS,
	SeerrClient,
	SeerrRefusal,
	type SeerrApiRequest,
	type SeerrApiUser
} from './seerr-client.js';
import { getSeerrSyncSettings, type SeerrSyncSettings } from './settings.js';

const logger = createChildLogger({ module: 'SeerrSync', logDomain: 'system' });

const CHECK_MS = 5 * 60_000;
/** Without a webhook the check is all there is. */
const CHECK_WITHOUT_WEBHOOK_MS = 60_000;
const FIRST_CHECK_MS = 15_000;
/** Read again at each check, in case the two clocks differ. */
const OVERLAP_MS = 10 * 60_000;
/** Before asking again for a request Seerr refused, for example over a quota. */
const REFUSED_FOR_MS = 60 * 60_000;
/**
 * Seerr adds an approved title through the Radarr/Sonarr API, shortly before or
 * after it reports the approval. Adding it here as well would search twice.
 */
const LIBRARY_WAITS_MS = [3_000, 7_000, 20_000];
/** Seerr users are asked for again after this. */
const USERS_FOR_MS = 5 * 60_000;
const MAX_SKIPS = 100;

type RequestRow = typeof requests.$inferSelect;
type TitleRef = { mediaType: 'movie' | 'series'; tmdbId: number };

interface Connection {
	settings: SeerrSyncSettings;
	client: SeerrClient;
	/** Changes in Seerr up to here have been read. */
	readUpTo: string;
	users: { list: SeerrApiUser[]; readAt: number } | null;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const wholeSeasons = (remote: SeerrApiRequest) =>
	[...new Set(remote.seasons.map(({ seasonNumber }) => seasonNumber))]
		// Season 0 (specials) has no place in a request.
		.filter((season) => season > 0)
		.sort((a, b) => a - b);

async function libraryTitle({ mediaType, tmdbId }: TitleRef): Promise<FoundTitle | undefined> {
	const table = mediaType === 'movie' ? movies : series;
	const [row] = await db
		.select({ title: table.title, posterPath: table.posterPath, year: table.year })
		.from(table)
		.where(eq(table.tmdbId, tmdbId))
		.limit(1);
	return row;
}

async function titleOf(ref: TitleRef): Promise<FoundTitle> {
	return (
		(await libraryTitle(ref)) ??
		(await lookUpTitles([ref])).get(titleKey(ref.mediaType, ref.tmdbId)) ?? {
			title: placeholderTitle(ref.tmdbId),
			posterPath: null,
			year: null
		}
	);
}

async function mayRequest(account: Account): Promise<boolean> {
	if (account.banned) return false;
	if (!(await getRequestSettingsService().getRequestSettings()).requestsEnabled) return false;
	if (account.role === 'admin') return true;
	return !(await getUserRequestSettingsService().getUserRequestSettings(account.id))
		.requestsDisabled;
}

export class SeerrSyncService {
	private connection: Connection | null = null;
	/** One thing at a time, so that nothing is created twice. */
	private queue: Promise<unknown> = Promise.resolve();
	private readonly waiting = new Set<string>();
	private nextCheck: NodeJS.Timeout | null = null;
	/** Seerr request id -> the wait for its title to reach the library. */
	private readonly libraryWaits = new Map<number, NodeJS.Timeout>();
	private readonly skips = new Map<string, SeerrSyncSkip & { at: number }>();
	private started = false;
	private lastCheckAt: string | null = null;
	private lastSuccessAt: string | null = null;
	private lastError: string | null = null;
	private webhook: SeerrWebhookState = 'off';

	async start(): Promise<void> {
		if (this.started) return;
		this.started = true;
		requestStreamEvents.on('requests:refresh', this.onLocalChange);
		this.connect(await getSeerrSyncSettings());
		this.scheduleCheck(FIRST_CHECK_MS);
	}

	stop(): void {
		requestStreamEvents.off('requests:refresh', this.onLocalChange);
		this.connect(null);
		this.started = false;
	}

	/** Takes changed settings over, and returns once they have been tried. */
	async settingsChanged(previous: SeerrSyncSettings, next: SeerrSyncSettings): Promise<void> {
		this.connect(next);
		const moved = previous.url !== next.url;
		if (previous.enabled && (moved || !next.enabled || !next.callbackUrl)) {
			try {
				await new SeerrClient(previous.url, previous.apiKey).disconnectWebhook(
					previous.webhookToken
				);
			} catch (error) {
				logger.warn({ error: messageOf(error) }, '[SeerrSync] Could not remove the webhook');
			}
		}
		await this.check();
	}

	async overview(): Promise<SeerrSyncOverview> {
		const settings = await getSeerrSyncSettings();
		return {
			config: {
				enabled: settings.enabled,
				url: settings.url,
				hasApiKey: settings.apiKey !== '',
				callbackUrl: settings.callbackUrl,
				autoSyncAccounts: settings.autoSyncAccounts,
				accounts: settings.accounts
			},
			status: {
				lastCheckAt: this.lastCheckAt,
				lastSuccessAt: this.lastSuccessAt,
				lastError: this.lastError,
				webhook: this.webhook,
				skipped: [...this.skips.values()].reverse().map(({ at: _, ...skip }) => skip)
			}
		};
	}

	async people(): Promise<SeerrSyncPeople> {
		const settings = await getSeerrSyncSettings();
		if (!settings.url || !settings.apiKey) return { seerr: [], accounts: [] };
		const users = await new SeerrClient(settings.url, settings.apiKey).users();
		const { accounts, matched } = await matchPeople(users, {
			autoSyncAccounts: true,
			accounts: {}
		});
		return {
			seerr: users.map(({ id, displayName }) => ({
				id,
				name: displayName || `#${id}`,
				matchedUserId: matched.get(id)?.id ?? null
			})),
			accounts: accounts.map(({ id, name }) => ({ id, name }))
		};
	}

	/** Whether this is the token Seerr was given to send with its webhook. */
	isSeerr(token: string | null): boolean {
		const expected = Buffer.from(this.connection?.settings.webhookToken ?? '');
		const given = Buffer.from(token ?? '');
		return (
			expected.length > 0 && expected.length === given.length && timingSafeEqual(expected, given)
		);
	}

	/** Reads this request from Seerr, once it is its turn. */
	changedInSeerr(seerrId: number, waited = 0): void {
		void this.enqueue(`seerr:${seerrId}`, async (connection) => {
			await this.takeOver(connection, seerrId, await connection.client.request(seerrId), waited);
		});
	}

	/** Compares both sides now. Never fails: the status tells how it went. */
	check(): Promise<void> {
		return this.enqueue('check', async (connection) => {
			const startedAt = Date.now();
			try {
				await this.compare(connection);
				if (this.connection !== connection) return;
				this.lastError = null;
				this.lastSuccessAt = new Date().toISOString();
				this.forgetSkips(startedAt);
			} catch (error) {
				if (this.connection !== connection) return;
				this.lastError = messageOf(error);
				logger.warn({ error: this.lastError }, '[SeerrSync] Check failed');
			}
			this.lastCheckAt = new Date().toISOString();
			this.scheduleCheck(this.webhook === 'connected' ? CHECK_MS : CHECK_WITHOUT_WEBHOOK_MS);
		});
	}

	private connect(settings: SeerrSyncSettings | null): void {
		if (this.nextCheck) clearTimeout(this.nextCheck);
		this.nextCheck = null;
		for (const timer of this.libraryWaits.values()) clearTimeout(timer);
		this.libraryWaits.clear();
		this.skips.clear();
		this.lastCheckAt = null;
		this.lastSuccessAt = null;
		this.lastError = null;
		this.webhook = 'off';
		this.connection =
			settings?.enabled && settings.since
				? {
						settings,
						client: new SeerrClient(settings.url, settings.apiKey),
						readUpTo: settings.since,
						users: null
					}
				: null;
	}

	private scheduleCheck(delay: number): void {
		if (this.nextCheck) clearTimeout(this.nextCheck);
		this.nextCheck = this.connection ? setTimeout(() => void this.check(), delay) : null;
		this.nextCheck?.unref();
	}

	/** Runs after everything before it; once, if the same is waiting already. */
	private enqueue(key: string, task: (connection: Connection) => Promise<void>): Promise<void> {
		if (!this.connection) return Promise.resolve();
		if (this.waiting.has(key)) return this.queue.then(() => undefined);
		this.waiting.add(key);
		const run = this.queue.then(async () => {
			this.waiting.delete(key);
			// Switched off, or pointed elsewhere, while this was waiting.
			if (this.connection) await task(this.connection);
		});
		this.queue = run.catch((error: unknown) => {
			logger.warn({ key, error: messageOf(error) }, '[SeerrSync] Left for the next check');
		});
		return this.queue as Promise<void>;
	}

	private readonly onLocalChange = ({ requestId }: RequestRefreshPayload): void => {
		if (!requestId) return;
		void this.enqueue(`here:${requestId}`, async (connection) => {
			const [row] = await db.select().from(requests).where(eq(requests.id, requestId)).limit(1);
			// Removed here: only a decided request can be, so Seerr knows already.
			if (row) await this.passOn(connection, row);
		});
	};

	private async compare(connection: Connection): Promise<void> {
		const { client, settings } = connection;
		const startedAt = Date.now();
		connection.users = null;
		await this.connectWebhook(connection);

		const inSeerr = new Map(
			[
				...(await client.changedSince(connection.readUpTo)),
				...(await client.pendingRequests())
			].map((remote) => [remote.id, remote])
		);
		let failed: unknown = null;
		/** One request that cannot be handled must not hold up the others. */
		const each = async (what: string, act: () => Promise<void>) => {
			if (this.connection !== connection) return;
			try {
				await act();
			} catch (error) {
				failed ??= error;
				logger.warn({ what, error: messageOf(error) }, '[SeerrSync] Could not sync a request');
			}
		};
		for (const [id, remote] of inSeerr) {
			await each(`seerr:${id}`, () => this.takeOver(connection, id, remote));
		}

		const unlinked = await db
			.select({ request: requests })
			.from(requests)
			.leftJoin(seerrRequestLinks, eq(seerrRequestLinks.requestId, requests.id))
			.where(
				and(
					isNull(seerrRequestLinks.requestId),
					gte(requests.createdAt, settings.since!),
					inArray(requests.status, ['pending', 'approved'])
				)
			);
		for (const { request } of unlinked) {
			await each(`here:${request.id}`, () => this.passOn(connection, request));
		}

		// Pending here but not seen in Seerr: decided or deleted there.
		const open = await db
			.select({ id: seerrRequestLinks.seerrRequestId })
			.from(seerrRequestLinks)
			.innerJoin(requests, eq(requests.id, seerrRequestLinks.requestId))
			.where(eq(requests.status, 'pending'));
		for (const { id } of open.filter((link) => !inSeerr.has(link.id))) {
			await each(`seerr:${id}`, async () =>
				this.takeOver(connection, id, await client.request(id))
			);
		}
		if (failed) throw failed;
		connection.readUpTo = new Date(startedAt - OVERLAP_MS).toISOString();
	}

	private async connectWebhook({ client, settings }: Connection): Promise<void> {
		if (!settings.callbackUrl) {
			this.webhook = 'off';
			// The listing is the test then, but it is open to more than an admin.
			await client.checkAccess();
			return;
		}
		this.webhook = 'failed';
		const connected = await client.connectWebhook(
			`${settings.callbackUrl}/api/seerr-sync/webhook`,
			settings.webhookToken
		);
		this.webhook = connected ? 'connected' : 'in_use';
	}

	private async peopleOf(connection: Connection, seerrId?: number): Promise<People> {
		const { users } = connection;
		if (
			!users ||
			Date.now() - users.readAt > USERS_FOR_MS ||
			(seerrId !== undefined && !users.list.some(({ id }) => id === seerrId))
		) {
			connection.users = { list: await connection.client.users(), readAt: Date.now() };
		}
		return matchPeople(connection.users!.list, connection.settings);
	}

	private link(requestId: string, seerrRequestId: number): void {
		db.insert(seerrRequestLinks).values({ requestId, seerrRequestId }).run();
		this.skips.delete(`here:${requestId}`);
		this.skips.delete(`seerr:${seerrRequestId}`);
	}

	private async isLinked(requestId: string): Promise<boolean> {
		return (await this.seerrIdOf(requestId)) !== null;
	}

	private async seerrIdOf(requestId: string): Promise<number | null> {
		const [link] = await db
			.select({ id: seerrRequestLinks.seerrRequestId })
			.from(seerrRequestLinks)
			.where(eq(seerrRequestLinks.requestId, requestId))
			.limit(1);
		return link?.id ?? null;
	}

	private skip(key: string, skip: SeerrSyncSkip): void {
		if (!this.skips.has(key)) {
			logger.info({ key, reason: skip.reason, detail: skip.detail }, '[SeerrSync] Not passed on');
		}
		this.skips.delete(key);
		this.skips.set(key, { ...skip, at: Date.now() });
		if (this.skips.size > MAX_SKIPS) this.skips.delete(this.skips.keys().next().value!);
	}

	/** What a whole check did not come across again is settled or gone. */
	private forgetSkips(checkedSince: number): void {
		for (const [key, { reason, at }] of this.skips) {
			// A refused one is left alone for a while, so it is not seen again yet.
			if (at < checkedSince - (reason === 'refused' ? REFUSED_FOR_MS : 0)) this.skips.delete(key);
		}
	}

	// ---------------------------------------------------------------------------
	// Cinephage -> Seerr
	// ---------------------------------------------------------------------------

	private async passOn(connection: Connection, row: RequestRow): Promise<void> {
		if (row.mediaType === 'music' || row.tmdbId === null) return;
		const seerrId = await this.seerrIdOf(row.id);
		if (seerrId === null) return this.requestInSeerr(connection, row, row.tmdbId);
		// Whether Seerr has news for a pending one is Seerr's to tell.
		if (this.decisionOf(row)) {
			await this.decideInSeerr(connection, row, await connection.client.request(seerrId));
		}
	}

	private decisionOf(row: RequestRow): 'approve' | 'decline' | 'delete' | null {
		switch (row.status) {
			case 'approved':
				// Not before the title is in the library: Seerr would add it, too.
				return row.movieId || row.seriesId ? 'approve' : null;
			case 'fulfilled':
				return 'approve';
			case 'declined':
			case 'expired':
				return 'decline';
			case 'cancelled':
				return 'delete';
			default:
				return null;
		}
	}

	private async decideInSeerr(
		{ client }: Connection,
		row: RequestRow,
		remote: SeerrApiRequest | null
	): Promise<void> {
		const decision = this.decisionOf(row);
		if (!decision || remote?.status !== SEERR_STATUS.pending) return;
		try {
			if (decision === 'delete') await client.deleteRequest(remote.id);
			else await client.decide(remote.id, decision);
		} catch (error) {
			// Decided or deleted there in this moment: that one was first.
			if (error instanceof SeerrRefusal && [404, 409].includes(error.status)) return;
			throw error;
		}
	}

	private async requestInSeerr(
		connection: Connection,
		row: RequestRow,
		tmdbId: number
	): Promise<void> {
		const { client, settings } = connection;
		if (row.createdAt < settings.since!) return;
		if (row.status !== 'pending' && this.decisionOf(row) !== 'approve') return;

		const key = `here:${row.id}`;
		const skip = (reason: SeerrSyncSkipReason, detail?: string) =>
			this.skip(key, { madeIn: 'cinephage', title: row.title, reason, detail });
		const refused = this.skips.get(key);
		if (refused?.reason === 'refused' && Date.now() - refused.at < REFUSED_FOR_MS) return;

		const mediaType = row.mediaType === 'movie' ? 'movie' : 'series';
		const seasons = row.seasons ?? [];
		if (row.episodes?.length) return skip('single_episodes');
		if (mediaType === 'series' && seasons.length === 0) return skip('no_seasons');
		const seerrUser = seerrUserOf(await this.peopleOf(connection), row.requestedBy);
		if (seerrUser === null) return skip('unmatched_user');

		let remote: SeerrApiRequest | null;
		try {
			remote = await client.createRequest(seerrUser, { mediaType, tmdbId, seasons });
		} catch (error) {
			if (!(error instanceof SeerrRefusal)) throw error;
			// 409: requested there already; 202: no season is left to request.
			if (error.status !== 409 && error.status !== 202) return skip('refused', error.message);
			remote = await this.sameRequestInSeerr(client, { mediaType, tmdbId }, seasons);
			if (!remote) return skip('already_requested');
		}
		this.link(row.id, remote.id);
		// Either side may have decided it while creating it.
		await this.settle(connection, remote, row.id);
	}

	private async sameRequestInSeerr(
		client: SeerrClient,
		{ mediaType, tmdbId }: TitleRef,
		seasons: number[]
	): Promise<SeerrApiRequest | null> {
		for (const id of await client.openRequestIds(mediaType, tmdbId)) {
			const [taken] = await db
				.select()
				.from(seerrRequestLinks)
				.where(eq(seerrRequestLinks.seerrRequestId, id))
				.limit(1);
			if (taken) continue;
			const remote = await client.request(id);
			if (!remote) continue;
			const there = wholeSeasons(remote);
			if (seasons.every((season) => there.includes(season))) return remote;
		}
		return null;
	}

	// ---------------------------------------------------------------------------
	// Seerr -> Cinephage
	// ---------------------------------------------------------------------------

	private async takeOver(
		connection: Connection,
		seerrId: number,
		remote: SeerrApiRequest | null,
		waited = 0
	): Promise<void> {
		const [link] = await db
			.select({ requestId: seerrRequestLinks.requestId })
			.from(seerrRequestLinks)
			.where(eq(seerrRequestLinks.seerrRequestId, seerrId))
			.limit(1);
		if (!link) {
			if (remote) await this.requestHere(connection, remote);
			return;
		}
		if (remote) return this.settle(connection, remote, link.requestId, waited);

		const [row] = await db.select().from(requests).where(eq(requests.id, link.requestId)).limit(1);
		if (row?.status !== 'pending') return;
		await this.unlessDecided(() =>
			getRequestService().cancel(row.id, { id: row.requestedBy, role: 'user' })
		);
	}

	/** Brings a decision made on one side to the other, where it is still open. */
	private async settle(
		connection: Connection,
		remote: SeerrApiRequest,
		requestId: string,
		waited = 0
	): Promise<void> {
		const [row] = await db.select().from(requests).where(eq(requests.id, requestId)).limit(1);
		if (!row) return;
		if (remote.status === SEERR_STATUS.pending) return this.decideInSeerr(connection, row, remote);
		if (row.status !== 'pending') return;

		const service = getRequestService();
		if (remote.status === SEERR_STATUS.declined) {
			await this.unlessDecided(() => service.decline(row.id, null, 'Declined in Seerr'));
			return;
		}
		if (await service.approveInLibrary(row.id)) return this.stopWaiting(remote.id);
		if (remote.status === SEERR_STATUS.approved && waited < LIBRARY_WAITS_MS.length) {
			this.waitForLibrary(remote.id, waited);
			return;
		}
		// This Seerr adds nothing here, or could not: then it is added now.
		this.stopWaiting(remote.id);
		await this.unlessDecided(() => service.approveFromSync(row.id));
	}

	private waitForLibrary(seerrId: number, waited: number): void {
		if (this.libraryWaits.has(seerrId)) return;
		const timer = setTimeout(() => {
			this.libraryWaits.delete(seerrId);
			this.changedInSeerr(seerrId, waited + 1);
		}, LIBRARY_WAITS_MS[waited]);
		timer.unref();
		this.libraryWaits.set(seerrId, timer);
	}

	private stopWaiting(seerrId: number): void {
		clearTimeout(this.libraryWaits.get(seerrId));
		this.libraryWaits.delete(seerrId);
	}

	/** Somebody deciding here in the same moment was first, which is fine. */
	private async unlessDecided(act: () => Promise<unknown>): Promise<void> {
		try {
			await act();
		} catch (error) {
			if (!(error instanceof RequestError && error.code === 'invalid_status')) throw error;
		}
	}

	private async requestHere(connection: Connection, remote: SeerrApiRequest): Promise<void> {
		const { pending, approved, failed } = SEERR_STATUS;
		if (Date.parse(remote.createdAt) < Date.parse(connection.settings.since!)) return;
		if (![pending, approved, failed].some((status) => status === remote.status)) return;

		const mediaType = remote.type === 'movie' ? 'movie' : 'series';
		const { tmdbId } = remote.media;
		const ref = { mediaType, tmdbId } as const;
		const skip = async (reason: SeerrSyncSkipReason) =>
			this.skip(`seerr:${remote.id}`, {
				madeIn: 'seerr',
				title: (await titleOf(ref)).title,
				reason
			});

		if (remote.is4k) return skip('4k');
		const wanted = mediaType === 'series' ? wholeSeasons(remote) : [];
		if (mediaType === 'series' && wanted.length === 0) return skip('no_seasons');
		const account = (await this.peopleOf(connection, remote.requestedBy.id)).bySeerrId.get(
			remote.requestedBy.id
		);
		if (!account) return skip('unmatched_user');
		if (!(await mayRequest(account))) return skip('not_allowed');
		if (await blockedMediaService.isBlocked(tmdbId, mediaType === 'movie' ? 'movie' : 'tv')) {
			return skip('blocked_media');
		}

		const active = await db
			.select()
			.from(requests)
			.where(
				and(
					eq(requests.mediaType, mediaType),
					eq(requests.tmdbId, tmdbId),
					inArray(requests.status, [...ACTIVE_REQUEST_STATUSES])
				)
			);
		const covered = new Set(active.flatMap((row) => row.seasons ?? []));
		const seasons = wanted.filter((season) => !covered.has(season));
		if (mediaType === 'movie' ? active.length > 0 : seasons.length === 0) {
			// Asked for on both sides: these two belong together.
			for (const row of active) {
				if (!wanted.every((season) => row.seasons?.includes(season))) continue;
				if (await this.isLinked(row.id)) continue;
				this.link(row.id, remote.id);
				return this.settle(connection, remote, row.id);
			}
			return skip('already_requested');
		}

		const title = await titleOf(ref);
		const { maxResolution } = await getRequestService().getQualityLimits(account);
		const created = db.transaction((tx) => {
			const row = tx
				.insert(requests)
				.values({
					...ref,
					...title,
					status: 'pending',
					seasons: mediaType === 'series' ? seasons : null,
					episodes: mediaType === 'series' ? [] : null,
					requestedBy: account.id,
					maxResolution,
					// Seerr has its own quotas, and requests there do not expire.
					ignoreQuota: true,
					expiresAt: null
				})
				.returning()
				.get();
			// With the request, or the check would send it back to Seerr.
			tx.insert(seerrRequestLinks).values({ requestId: row.id, seerrRequestId: remote.id }).run();
			return row;
		});
		this.skips.delete(`seerr:${remote.id}`);
		requestStreamEvents.emitRefresh({
			requesterId: account.id,
			requestId: created.id,
			timestamp: created.createdAt
		});
		if (remote.status !== pending) return this.settle(connection, remote, created.id);
		await getRequestNotificationService().notifyAdmins(
			'request_pending',
			{ title: created.title, mediaType, tmdbId, posterPath: created.posterPath },
			created.id
		);
	}
}

let instance: SeerrSyncService | null = null;

export function getSeerrSyncService(): SeerrSyncService {
	return (instance ??= new SeerrSyncService());
}
