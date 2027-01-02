import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getSeerrSyncService } from '#lib/server/seerr-sync/SeerrSyncService.js';

/**
 * GET /api/seerr-sync/people
 * Seerr's users with the account each one was matched to, and all accounts.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ success: true, ...(await getSeerrSyncService().people()) });
};
