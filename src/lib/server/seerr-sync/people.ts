/** Who in Seerr is who here. */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { mediaBrowserServers, user, userMediaServerLinks } from '#lib/server/db/schema.js';
import type { SeerrApiUser } from './seerr-client.js';
import type { SeerrSyncSettings } from './settings.js';

export interface Account {
	id: string;
	name: string;
	role: 'admin' | 'user';
	banned: boolean;
}

export interface People {
	accounts: Account[];
	/** Found through the same Jellyfin, Emby or Plex user. */
	matched: Map<number, Account>;
	/** The same, with the choices made by hand on top. */
	bySeerrId: Map<number, Account>;
}

/** Seerr leaves the dashes out of a Jellyfin id, the server may not. */
const mediaServerKey = (id: string) => `media-server:${id.replaceAll('-', '').toLowerCase()}`;
const plexKey = (id: string) => `plex:${id}`;

export async function matchPeople(
	seerrUsers: SeerrApiUser[],
	{ autoSyncAccounts, accounts: chosen }: Pick<SeerrSyncSettings, 'autoSyncAccounts' | 'accounts'>
): Promise<People> {
	const accounts: Account[] = (
		await db
			.select({
				id: user.id,
				name: user.name,
				email: user.email,
				role: user.role,
				banned: user.banned
			})
			.from(user)
			.orderBy(user.name)
	).map((row) => ({
		id: row.id,
		name: row.name || row.email,
		role: row.role === 'admin' ? 'admin' : 'user',
		banned: Boolean(row.banned)
	}));
	const byId = new Map(accounts.map((account) => [account.id, account]));

	/** Null for a user of a media server that several accounts are linked to. */
	const linked = new Map<string, Account | null>();
	const links = await db
		.select({
			userId: userMediaServerLinks.userId,
			serverUserId: userMediaServerLinks.serverUserId,
			serverType: mediaBrowserServers.serverType
		})
		.from(userMediaServerLinks)
		.innerJoin(mediaBrowserServers, eq(mediaBrowserServers.id, userMediaServerLinks.serverId));
	for (const { userId, serverUserId, serverType } of links) {
		const account = byId.get(userId);
		if (!account) continue;
		const key = serverType === 'plex' ? plexKey(serverUserId) : mediaServerKey(serverUserId);
		const known = linked.get(key);
		linked.set(key, known === undefined || known === account ? account : null);
	}

	const matched = new Map<number, Account>();
	const bySeerrId = new Map<number, Account>();
	for (const { id, jellyfinUserId, plexId } of seerrUsers) {
		const found =
			(jellyfinUserId && linked.get(mediaServerKey(jellyfinUserId))) ||
			(plexId && linked.get(plexKey(String(plexId)))) ||
			null;
		if (found) matched.set(id, found);
		// An empty choice keeps somebody out, however well they match.
		const automatic = autoSyncAccounts && chosen[id] !== '' ? found : null;
		const account = byId.get(chosen[id] ?? '') ?? automatic;
		if (account) bySeerrId.set(id, account);
	}
	return { accounts, matched, bySeerrId };
}

/** Seerr's user for an account. The oldest one, should there be several. */
export function seerrUserOf({ bySeerrId }: People, accountId: string): number | null {
	const ids = [...bySeerrId].filter(([, { id }]) => id === accountId).map(([id]) => id);
	return ids.length > 0 ? Math.min(...ids) : null;
}
