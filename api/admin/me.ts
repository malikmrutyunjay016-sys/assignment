import {
  getAdminBearer,
  sendJson,
  type VercelRequest,
  type VercelResponse,
} from '../_adminAuth';

export default function handler(req: VercelRequest, res: VercelResponse): void {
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
}
