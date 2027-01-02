import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getSeerrSyncService } from '#lib/server/seerr-sync/SeerrSyncService.js';

/** Seerr fills the id in as text, and sends no request with a test. */
const webhookSchema = z.object({
	request: z.object({ requestId: z.coerce.number().int().positive() }).nullable()
});

/**
 * POST /api/seerr-sync/webhook
 * For Seerr, which has no session here: it sends the token it was given. The
 * request it names is looked at afterwards, not while Seerr waits.
 */
export const POST: RequestHandler = async (event) => {
	const service = getSeerrSyncService();
	if (!service.isSeerr(event.request.headers.get('authorization'))) {
		return Response.json({ success: false, error: 'Unauthorized' }, { status: 401 });
	}
	const { request } = await parseBody(event.request, webhookSchema);
	if (request) service.changedInSeerr(request.requestId);
	return Response.json({ success: true });
};
