import {
  getEnvAdminConfig,
  readStoredAdminAuth,
  sendJson,
  type VercelRequest,
  type VercelResponse,
} from '../_adminAuth';

export default function handler(req: VercelRequest, res: VercelResponse): void {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const envCfg = getEnvAdminConfig();
  if (envCfg) {
    sendJson(res, 200, {
      configured: true,
      envManaged: true,
      adminIdHint: null,
    });
    return;
  }

  const stored = readStoredAdminAuth();
  sendJson(res, 200, {
    configured: Boolean(stored),
    envManaged: false,
    adminIdHint: null,
  });
}
