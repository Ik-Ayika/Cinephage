/** Why a request was not passed on to the other side. */
export type SeerrSyncSkipReason =
	/** Nobody here (or there) belongs to the person who asked. */
	| 'unmatched_user'
	| '4k'
	/** Seerr only knows whole seasons. */
	| 'single_episodes'
	| 'no_seasons'
	| 'blocked_media'
	/** The requester may not ask for anything on the other side. */
	| 'not_allowed'
	/** Another request covers it already. */
	| 'already_requested'
	/** Seerr said no: `detail` has its words. */
	| 'refused';

/**
 * How Seerr tells about new requests. in_use: its webhook goes somewhere else
 * already, and is left alone. off: no address of Cinephage is set.
 */
export type SeerrWebhookState = 'connected' | 'in_use' | 'off' | 'failed';

export interface SeerrSyncSkip {
	/** Which side the request was made on. */
	madeIn: 'seerr' | 'cinephage';
	title: string;
	reason: SeerrSyncSkipReason;
	detail?: string;
}

export interface SeerrSyncStatus {
	/** Null until the first check since the start of Cinephage. */
	lastCheckAt: string | null;
	lastSuccessAt: string | null;
	lastError: string | null;
	webhook: SeerrWebhookState;
	/** Requests the last check could not pass on. */
	skipped: SeerrSyncSkip[];
}

export interface SeerrSyncConfig {
	enabled: boolean;
	url: string;
	/** The key itself never leaves the server. */
	hasApiKey: boolean;
	/** Address of this Cinephage as Seerr reaches it. Empty: no webhook. */
	callbackUrl: string;
	/** Match people through their Jellyfin, Emby or Plex account. */
	autoSyncAccounts: boolean;
	/** Chosen by hand: Seerr user id -> account here. Empty: no access. */
	accounts: Record<string, string>;
}

export interface SeerrSyncOverview {
	config: SeerrSyncConfig;
	status: SeerrSyncStatus;
}

export interface SeerrSyncPeople {
	seerr: {
		id: number;
		name: string;
		/** The account found through the same Jellyfin, Emby or Plex user. */
		matchedUserId: string | null;
	}[];
	accounts: { id: string; name: string }[];
}
