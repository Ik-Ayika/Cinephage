import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import { createTestUser } from '../../../test/fixtures/auth.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));
const addMovie = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/library/add/add-movie.js', () => ({ addMovieToLibrary: addMovie }));
vi.mock('#lib/server/library/default-root-folder.js', () => ({
	resolveDefaultRootFolderId: vi.fn().mockResolvedValue('root')
}));
vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: { isConfigured: async () => false, fetch: vi.fn() }
}));

const {
	movies,
	requests,
	seerrRequestLinks,
	settings,
	user,
	mediaBrowserServers,
	userMediaServerLinks
} = await import('#lib/server/db/schema.js');
const { getRequestService } = await import('#lib/server/requests/RequestService.js');
const { requestStreamEvents } = await import('#lib/server/requests/RequestStreamEvents.js');
const { SeerrSyncService } = await import('./SeerrSyncService.js');
const { getSeerrSyncSettings, saveSeerrSyncSettings } = await import('./settings.js');

const db = testDb.db;
const JELLYFIN_ID = '0a1b2c3d-0000-4000-8000-000000000001';
const PENDING = 1;
const APPROVED = 2;
const DECLINED = 3;

interface FakeRequest {
	id: number;
	status: number;
	type: 'movie' | 'tv';
	is4k: boolean;
	createdAt: string;
	updatedAt: string;
	media: { tmdbId: number };
	requestedBy: { id: number };
	seasons: { seasonNumber: number }[];
}

/** As much of Seerr as the sync talks to, over HTTP. */
class FakeSeerr {
	requests: FakeRequest[] = [];
	calls: string[] = [];
	/** Answers the next request made there with this. */
	refuse: { status: number; message: string } | null = null;
	webhook = { enabled: false, embedPoster: true, types: 0, options: {} as Record<string, unknown> };
	url = '';
	private server!: Server;

	async listen(): Promise<void> {
		this.server = createServer((req, res) => {
			let body = '';
			req.on('data', (chunk) => (body += chunk));
			req.on('end', () => {
				const { status, answer } = this.answer(
					req.method!,
					new URL(req.url!, 'http://seerr'),
					req.headers,
					body ? JSON.parse(body) : null
				);
				res.writeHead(status, { 'Content-Type': 'application/json' });
				res.end(status === 204 ? undefined : JSON.stringify(answer));
			});
		});
		await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
	}

	close(): Promise<unknown> {
		return new Promise((resolve) => this.server.close(resolve));
	}

	add(values: Partial<FakeRequest> = {}): FakeRequest {
		const now = new Date(Date.now() + 1000).toISOString();
		const request: FakeRequest = {
			id: this.requests.length + 1,
			status: PENDING,
			type: 'movie',
			is4k: false,
			createdAt: now,
			updatedAt: now,
			media: { tmdbId: 603 },
			requestedBy: { id: 7 },
			seasons: [],
			...values
		};
		this.requests.push(request);
		return request;
	}

	private answer(
		method: string,
		{ pathname, searchParams }: URL,
		headers: Record<string, unknown>,
		body: Record<string, unknown> | null
	): { status: number; answer?: unknown } {
		const path = pathname.replace('/api/v1', '');
		if (method !== 'GET') this.calls.push(`${method} ${path}`);
		if (headers['x-api-key'] !== 'the-key') return { status: 403, answer: { error: 'No access' } };
		const list = (results: unknown[]) => ({ status: 200, answer: { results } });

		if (path === '/settings/notifications/webhook') {
			if (method === 'POST') this.webhook = body as unknown as typeof this.webhook;
			return { status: 200, answer: this.webhook };
		}
		if (path === '/user') {
			return list([
				{ id: 1, displayName: 'Admin' },
				{ id: 7, displayName: 'Neo', jellyfinUserId: JELLYFIN_ID.replaceAll('-', '') }
			]);
		}
		if (path === '/request/count') return { status: 200, answer: {} };
		if (path === '/request' && method === 'GET') {
			const only = searchParams.get('filter') === 'pending';
			return list(this.requests.filter(({ status }) => !only || status === PENDING));
		}
		if (path === '/request') {
			if (this.refuse) return { status: this.refuse.status, answer: this.refuse };
			const made = this.add({
				type: body!.mediaType as 'movie' | 'tv',
				media: { tmdbId: body!.mediaId as number },
				requestedBy: { id: Number(headers['x-api-user']) },
				seasons: ((body!.seasons as number[]) ?? []).map((seasonNumber) => ({ seasonNumber }))
			});
			return { status: 201, answer: made };
		}
		const title = /^\/(movie|tv)\/(\d+)$/.exec(path);
		if (title) {
			const found = this.requests.filter(({ media }) => media.tmdbId === Number(title[2]));
			return { status: 200, answer: { mediaInfo: { requests: found } } };
		}
		const [, id, decision] = /^\/request\/(\d+)(?:\/(approve|decline))?$/.exec(path) ?? [];
		const request = this.requests.find((entry) => entry.id === Number(id));
		if (!request) return { status: 404, answer: { message: 'Request not found.' } };
		if (method === 'DELETE') {
			this.requests = this.requests.filter((entry) => entry !== request);
			return { status: 204 };
		}
		if (decision) request.status = decision === 'approve' ? APPROVED : DECLINED;
		return { status: 200, answer: request };
	}
}

let seerr: FakeSeerr;
let service: InstanceType<typeof SeerrSyncService>;
let neo: string;

async function switchOn(changes: Partial<Parameters<typeof saveSeerrSyncSettings>[0]> = {}) {
	const previous = await getSeerrSyncSettings();
	const next = await saveSeerrSyncSettings({
		enabled: true,
		url: seerr.url,
		apiKey: 'the-key',
		callbackUrl: '',
		autoSyncAccounts: true,
		accounts: {},
		...changes
	});
	await service.settingsChanged(previous, next);
}

async function requestHere(values: Partial<typeof requests.$inferInsert> = {}) {
	const createdAt = new Date(Date.now() + 1000).toISOString();
	const [row] = await db
		.insert(requests)
		.values({
			mediaType: 'movie',
			tmdbId: 603,
			title: 'The Matrix',
			requestedBy: neo,
			createdAt,
			...values
		})
		.returning();
	return row;
}

const all = () => db.select().from(requests);
const only = async () => {
	const rows = await all();
	expect(rows).toHaveLength(1);
	return rows[0];
};
const skipped = async () => (await service.overview()).status.skipped;
/** Lets the sync react to an event; the check is queued behind it. */
const settled = () => service.check();

function addToLibrary(monitored = true) {
	return db
		.insert(movies)
		.values({ tmdbId: 603, title: 'The Matrix', path: 'The Matrix (1999)', monitored })
		.returning();
}

beforeEach(async () => {
	clearTestDb(testDb);
	for (const table of [requests, settings, userMediaServerLinks, mediaBrowserServers, user]) {
		db.delete(table).run();
	}
	addMovie.mockReset().mockImplementation(async () => {
		const [movie] = await addToLibrary();
		return { movieId: movie.id };
	});
	const person = createTestUser({ role: 'user', name: 'Neo', email: 'neo@example.com' });
	neo = person.id;
	db.insert(user)
		.values(person as never)
		.run();
	const [server] = await db
		.insert(mediaBrowserServers)
		.values({
			name: 'Jellyfin',
			serverType: 'jellyfin',
			host: 'http://jellyfin',
			apiKey: 'x'
		} as never)
		.returning();
	await db.insert(userMediaServerLinks).values({
		userId: neo,
		serverId: server.id,
		serverUserId: JELLYFIN_ID,
		serverUsername: 'neo'
	} as never);

	seerr = new FakeSeerr();
	await seerr.listen();
	service = new SeerrSyncService();
	await service.start();
});

afterEach(async () => {
	service.stop();
	vi.useRealTimers();
	await seerr.close();
});
afterAll(() => destroyTestDb(testDb));

describe('requests made in Seerr', () => {
	it('appear here for the same Jellyfin user, once, and are not sent back', async () => {
		await switchOn();
		seerr.add();
		await service.check();
		await service.check();

		expect(await only()).toMatchObject({
			status: 'pending',
			mediaType: 'movie',
			tmdbId: 603,
			requestedBy: neo
		});
		expect(seerr.requests).toHaveLength(1);
		expect(seerr.calls).toEqual([]);
	});

	it('are left out from before the sync was switched on', async () => {
		seerr.add({ createdAt: '2020-01-01T00:00:00.000Z' });
		await switchOn();
		expect(await all()).toEqual([]);
	});

	it('count when made in the second it was switched on, which Seerr rounds down', async () => {
		await switchOn();
		const now = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
		seerr.add({ createdAt: now, updatedAt: now });
		await service.check();
		await only();
	});

	it('do not come back after they were removed here', async () => {
		await switchOn();
		seerr.add();
		await service.check();
		await db.delete(requests);
		await service.check();
		expect(await all()).toEqual([]);
	});

	it('are looked at as soon as Seerr reports them', async () => {
		await switchOn();
		const { id } = seerr.add();
		service.changedInSeerr(id);
		await vi.waitFor(only);
	});

	it('take over an approval without a second search when the title is in the library', async () => {
		await switchOn();
		const remote = seerr.add();
		await service.check();
		const [movie] = await addToLibrary();
		remote.status = APPROVED;
		await service.check();

		expect(await only()).toMatchObject({ status: 'approved', movieId: movie.id, decidedBy: null });
		expect(addMovie).not.toHaveBeenCalled();
	});

	it('wait for Seerr to add an approved title, then add it here', async () => {
		await switchOn();
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		seerr.add({ status: APPROVED });
		await service.check();
		expect((await only()).status).toBe('pending');
		for (const wait of [3_000, 7_000, 20_000]) {
			expect(addMovie).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(wait);
			await settled();
		}
		expect(addMovie).toHaveBeenCalledTimes(1);
		expect((await only()).status).toBe('approved');
	});

	it('take over a refusal and a deletion, but only while they are open here', async () => {
		await switchOn();
		const first = seerr.add();
		seerr.add({ media: { tmdbId: 604 } });
		const third = seerr.add({ media: { tmdbId: 605 } });
		await service.check();
		await db.update(requests).set({ status: 'approved' }).where(eq(requests.tmdbId, 605));

		first.status = DECLINED;
		third.status = DECLINED;
		seerr.requests.splice(1, 1);
		await service.check();

		const rows = await all();
		expect(Object.fromEntries(rows.map(({ tmdbId, status }) => [tmdbId, status]))).toEqual({
			603: 'declined',
			604: 'cancelled',
			605: 'approved'
		});
	});

	it('name the reason when they are not taken over', async () => {
		await switchOn();
		seerr.add({ requestedBy: { id: 1 } });
		seerr.add({ is4k: true });
		seerr.add({ type: 'tv', media: { tmdbId: 1399 }, seasons: [{ seasonNumber: 0 }] });
		await service.check();
		expect(await all()).toEqual([]);
		expect((await skipped()).map(({ reason }) => reason).sort()).toEqual([
			'4k',
			'no_seasons',
			'unmatched_user'
		]);

		await switchOn({ accounts: { '1': neo } });
		expect((await only()).requestedBy).toBe(neo);
	});

	it('follow the automatic match only where that is wanted', async () => {
		seerr.add();
		await switchOn({ accounts: { '7': '' } });
		seerr.add();
		await service.check();
		expect((await skipped())[0].reason).toBe('unmatched_user');

		await switchOn({ autoSyncAccounts: false });
		expect(await all()).toEqual([]);
		expect((await skipped())[0].reason).toBe('unmatched_user');

		await switchOn({ autoSyncAccounts: false, accounts: { '7': neo } });
		expect((await only()).requestedBy).toBe(neo);
	});

	it('are no longer named once they are gone', async () => {
		await switchOn();
		seerr.add({ is4k: true });
		await service.check();
		expect(await skipped()).toHaveLength(1);
		seerr.requests.length = 0;
		// Time has to pass, or the same millisecond counts as seen in this check.
		await new Promise((resolve) => setTimeout(resolve, 5));
		await service.check();
		expect(await skipped()).toEqual([]);
	});

	it('of a banned person are not taken over', async () => {
		await db.update(user).set({ banned: 1 });
		await switchOn();
		seerr.add();
		await service.check();
		expect(await all()).toEqual([]);
		expect((await skipped())[0].reason).toBe('not_allowed');
	});

	it('only ask for the seasons that nobody asked for yet', async () => {
		await switchOn();
		const show = { mediaType: 'series', tmdbId: 1399, title: 'Show' };
		await requestHere({ ...show, seasons: [1], status: 'failed' });
		seerr.add({
			type: 'tv',
			media: { tmdbId: 1399 },
			seasons: [1, 2].map((seasonNumber) => ({ seasonNumber }))
		});
		await service.check();
		expect((await all()).map(({ seasons }) => seasons)).toEqual([[1], [2]]);
	});
});

describe('requests made here', () => {
	it('are made in Seerr as the same person, once', async () => {
		await switchOn();
		const { id } = await requestHere();
		requestStreamEvents.emitRefresh({ requesterId: neo, requestId: id, timestamp: '' });
		await settled();
		await service.check();
		expect(seerr.requests).toMatchObject([
			{ type: 'movie', media: { tmdbId: 603 }, requestedBy: { id: 7 }, status: PENDING }
		]);
		expect(await only()).toMatchObject({ id, status: 'pending' });
	});

	it('pass on an approval', async () => {
		await switchOn();
		const { id } = await requestHere();
		await service.check();
		await getRequestService().approve(id, { id: neo, role: 'admin' });
		await settled();
		expect(seerr.requests[0].status).toBe(APPROVED);
	});

	it('are approved in Seerr as well when they were approved from the start', async () => {
		await switchOn();
		const [movie] = await addToLibrary();
		await requestHere({ status: 'approved', movieId: movie.id });
		await service.check();
		expect(seerr.requests[0].status).toBe(APPROVED);
	});

	it('pass on a refusal and a cancellation', async () => {
		await switchOn();
		const first = await requestHere();
		const second = await requestHere({ tmdbId: 604 });
		await service.check();
		await getRequestService().decline(first.id, { id: neo, role: 'admin' }, 'No');
		await getRequestService().cancel(second.id, { id: neo, role: 'user' });
		await settled();
		expect(seerr.requests).toMatchObject([{ media: { tmdbId: 603 }, status: DECLINED }]);
	});

	it('are joined with the same request in Seerr', async () => {
		await switchOn();
		const { id } = await requestHere();
		seerr.add();
		await service.check();
		expect(await db.select().from(seerrRequestLinks)).toMatchObject([
			{ requestId: id, seerrRequestId: 1 }
		]);
		expect(seerr.requests).toHaveLength(1);
	});

	it('are not asked for again at once after Seerr refused', async () => {
		await switchOn();
		await requestHere();
		seerr.refuse = { status: 403, message: 'Movie Quota exceeded.' };
		await service.check();
		await service.check();
		expect(seerr.calls).toEqual(['POST /request']);
		expect(await skipped()).toMatchObject([
			{ madeIn: 'cinephage', reason: 'refused', detail: expect.stringContaining('Quota') }
		]);
	});

	it('for single episodes stay here', async () => {
		await switchOn();
		await requestHere({
			mediaType: 'series',
			seasons: [],
			episodes: [{ seasonNumber: 1, episodeNumber: 2 }]
		});
		await service.check();
		expect(seerr.requests).toEqual([]);
		expect((await skipped())[0].reason).toBe('single_episodes');
	});
});

describe('the connection', () => {
	it('sets up the webhook, tells its token, and removes it when switched off', async () => {
		await switchOn({ callbackUrl: 'http://cinephage:3000/media' });
		const { webhookToken } = await getSeerrSyncSettings();
		expect(seerr.webhook).toMatchObject({
			enabled: true,
			embedPoster: true,
			options: {
				webhookUrl: 'http://cinephage:3000/media/api/seerr-sync/webhook',
				authHeader: webhookToken
			}
		});
		expect((await service.overview()).status.webhook).toBe('connected');
		expect(service.isSeerr(webhookToken)).toBe(true);
		expect(service.isSeerr('x'.repeat(webhookToken.length))).toBe(false);
		expect(service.isSeerr(null)).toBe(false);

		await switchOn({ enabled: false, callbackUrl: 'http://cinephage:3000/media' });
		expect(seerr.webhook).toMatchObject({ enabled: false, options: { webhookUrl: '' } });
		expect(service.isSeerr(webhookToken)).toBe(false);
		expect(service.isSeerr('')).toBe(false);
	});

	it('leaves a webhook alone that goes somewhere else', async () => {
		const options = { webhookUrl: 'http://elsewhere', authHeader: '', jsonPayload: '{}' };
		seerr.webhook = { enabled: true, embedPoster: false, types: 8, options };
		await switchOn({ callbackUrl: 'http://cinephage:3000' });
		expect(seerr.webhook.options).toEqual(options);
		expect((await service.overview()).status).toMatchObject({ webhook: 'in_use', lastError: null });
	});

	it('does nothing while it is off', async () => {
		seerr.add();
		await requestHere();
		await switchOn({ enabled: false });
		await service.check();
		expect(seerr.calls).toEqual([]);
		expect(await all()).toHaveLength(1);
	});

	it('tells what went wrong, and never shows the key', async () => {
		await switchOn({ apiKey: 'wrong' });
		const overview = await service.overview();
		expect(overview.status.lastError).toContain('No access');
		expect(JSON.stringify(overview)).not.toContain('wrong');
		const [row] = await db.select().from(settings).where(eq(settings.key, 'seerr_sync'));
		expect(row.value).not.toContain('wrong');
	});

	it('does not send a stored key to a new address', async () => {
		await switchOn();
		const update = { enabled: true, callbackUrl: '', autoSyncAccounts: true, accounts: {} };
		await expect(
			saveSeerrSyncSettings({ ...update, url: 'http://elsewhere:5055' })
		).rejects.toThrow('again');
		expect((await saveSeerrSyncSettings({ ...update, url: seerr.url })).apiKey).toBe('the-key');
	});
});
