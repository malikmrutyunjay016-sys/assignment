import {
  getEnvAdminConfig,
  getEnvSetupKeyword,
  readRegisteredAdmins,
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
  const keywordRegistrationEnabled = Boolean(getEnvSetupKeyword());
  if (envCfg) {
    sendJson(res, 200, {
      configured: true,
      envManaged: true,
      keywordRegistrationEnabled,
      adminIdHint: null,
    });
    return;
  }

  const stored = readStoredAdminAuth();
  const registered = readRegisteredAdmins();
  sendJson(res, 200, {
    configured: Boolean(stored) || registered.length > 0,
    envManaged: false,
    keywordRegistrationEnabled,
    adminIdHint: null,
  });
}
