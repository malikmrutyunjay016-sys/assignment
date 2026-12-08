import {
  getEnvAdminConfig,
  getEnvSetupKeyword,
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

    const envCfg = getEnvAdminConfig();
    const keywordRegistrationEnabled = Boolean(getEnvSetupKeyword());

    sendJson(res, 200, {
      configured: Boolean(envCfg),
      envManaged: Boolean(envCfg),
      keywordRegistrationEnabled,
      adminIdHint: null,
    });
  } catch (err: unknown) {
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Unable to check admin status.',
    });
  }
}
