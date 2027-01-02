import { apiGet, apiPut } from './client.js';
import type { SeerrSyncOverview, SeerrSyncPeople } from '#lib/shared/seerr-sync.js';

const BASE = '/api/seerr-sync';

export interface SeerrSyncUpdate {
	enabled: boolean;
	url: string;
	/** Empty: the stored one stays. */
	apiKey: string;
	callbackUrl: string;
	autoSyncAccounts: boolean;
	accounts: Record<string, string>;
}

export const saveSeerrSync = (update: SeerrSyncUpdate) => apiPut<SeerrSyncOverview>(BASE, update);

export const getSeerrPeople = () => apiGet<SeerrSyncPeople>(`${BASE}/people`);
