import {
  getAdminBearer,
  sendJson,
  type VercelRequest,
  type VercelResponse,
} from '../_adminAuth.js';

export default function handler(req: VercelRequest, res: VercelResponse): void {
  try {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }

    const payload = getAdminBearer(req);
    if (!payload) {
      sendJson(res, 401, { error: 'Unauthorized admin session.' });
      return;
    }

    sendJson(res, 200, { authenticated: true, adminId: payload.sub });
  } catch (err: unknown) {
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Unable to verify admin session.',
    });
  }
}
