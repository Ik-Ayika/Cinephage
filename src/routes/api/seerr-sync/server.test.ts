import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callHandlerRaw } from '../../../test/api-helper.js';

const service = vi.hoisted(() => ({
	overview: vi.fn(),
	people: vi.fn(),
	settingsChanged: vi.fn(),
	isSeerr: vi.fn(),
	changedInSeerr: vi.fn()
}));
const store = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn() }));
vi.mock('#lib/server/seerr-sync/SeerrSyncService.js', () => ({
	getSeerrSyncService: () => service
}));
vi.mock('#lib/server/seerr-sync/settings.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/seerr-sync/settings.js')>()),
	getSeerrSyncSettings: store.get,
	saveSeerrSyncSettings: store.save
}));

const { GET, PUT } = await import('./+server.js');
const { GET: PEOPLE } = await import('./people/+server.js');
const { POST: WEBHOOK } = await import('./webhook/+server.js');

async function call(
	handler: unknown,
	method: 'GET' | 'POST' | 'PUT',
	body: unknown,
	auth: 'admin' | 'user' | false = 'admin'
) {
	const { status, response } = await callHandlerRaw(handler as never, method, body, { auth });
	return { status, data: await response.json() };
}

const update = {
	enabled: true,
	url: 'http://seerr:5055/',
	apiKey: 'key',
	callbackUrl: '',
	autoSyncAccounts: false,
	accounts: { '7': 'neo', '8': '' }
};

beforeEach(() => {
	vi.resetAllMocks();
	service.overview.mockResolvedValue({ config: {}, status: {} });
});

describe('/api/seerr-sync', () => {
	it('is for admins only', async () => {
		const routes = [
			[GET, 'GET'],
			[PUT, 'PUT'],
			[PEOPLE, 'GET']
		] as const;
		for (const [handler, method] of routes) {
			expect((await call(handler, method, update, 'user')).status).toBe(403);
			expect((await call(handler, method, update, false)).status).toBe(401);
		}
		expect(store.save).not.toHaveBeenCalled();
	});

	it('saves the settings and tries them', async () => {
		store.get.mockResolvedValue('before');
		store.save.mockResolvedValue('after');
		expect((await call(PUT, 'PUT', update)).status).toBe(200);
		expect(store.save).toHaveBeenCalledWith({ ...update, url: 'http://seerr:5055' });
		expect(service.settingsChanged).toHaveBeenCalledWith('before', 'after');
	});

	it('rejects a body it does not understand', async () => {
		for (const wrong of [{ url: 'file:///etc' }, { accounts: { neo: '7' } }, { other: 1 }]) {
			expect((await call(PUT, 'PUT', { ...update, ...wrong })).status).toBe(400);
		}
		expect(store.save).not.toHaveBeenCalled();
	});
});

describe('the webhook', () => {
	const report = { request: { requestId: '12' } };

	it('takes nothing from anybody but Seerr', async () => {
		service.isSeerr.mockReturnValue(false);
		expect((await call(WEBHOOK, 'POST', report, false)).status).toBe(401);
		expect(service.changedInSeerr).not.toHaveBeenCalled();
	});

	it('looks at the request it names, and accepts a test without one', async () => {
		service.isSeerr.mockReturnValue(true);
		expect((await call(WEBHOOK, 'POST', report, false)).status).toBe(200);
		expect(service.changedInSeerr).toHaveBeenCalledExactlyOnceWith(12);
		expect((await call(WEBHOOK, 'POST', { request: null }, false)).status).toBe(200);
		expect(service.changedInSeerr).toHaveBeenCalledOnce();
	});
});
