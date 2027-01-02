import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getSeerrSyncService } from '#lib/server/seerr-sync/SeerrSyncService.js';
import {
	getSeerrSyncSettings,
	saveSeerrSyncSettings,
	seerrSyncUpdateSchema
} from '#lib/server/seerr-sync/settings.js';

/**
 * GET /api/seerr-sync
 * The settings of the Seerr sync, without the API key, and how it is doing.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ success: true, ...(await getSeerrSyncService().overview()) });
};

/**
 * PUT /api/seerr-sync
 * Saves the settings and compares both sides once. The answer has the outcome:
 * settings that do not work are saved as well.
 */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const update = await parseBody(event.request, seerrSyncUpdateSchema);
	const previous = await getSeerrSyncSettings();
	const next = await saveSeerrSyncSettings(update);
	const service = getSeerrSyncService();
	await service.settingsChanged(previous, next);
	return Response.json({ success: true, ...(await service.overview()) });
};
