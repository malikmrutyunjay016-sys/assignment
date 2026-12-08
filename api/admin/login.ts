import {
  getEnvAdminConfig,
  readJsonBody,
  safeCompareStrings,
  sendJson,
  signAdminToken,
  type VercelRequest,
  type VercelResponse,
} from '../_adminAuth.js';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }

    const body = await readJsonBody(req);
    const adminId = typeof body.adminId === 'string' ? body.adminId.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!adminId || !password) {
      sendJson(res, 400, { error: 'Admin ID and password are required.' });
      return;
    }

    const envCfg = getEnvAdminConfig();
    if (!envCfg) {
      sendJson(res, 404, {
        error:
          'Admin credentials are not configured on Vercel yet. Set ADMIN_ID and ADMIN_PASSCODE in Vercel Environment Variables and redeploy, use the Admin Setup Keyword, or sign in with Google.',
        code: 'ADMIN_NOT_CONFIGURED',
      });
      return;
    }

    const idMatch = safeCompareStrings(adminId.toLowerCase(), envCfg.adminId.toLowerCase());
    const passMatch =
      safeCompareStrings(password, envCfg.passcode) ||
      safeCompareStrings(password.trim(), envCfg.passcode) ||
      safeCompareStrings(password, envCfg.rawPasscode);

    if (idMatch && passMatch) {
      sendJson(res, 200, { token: signAdminToken(envCfg.adminId), adminId: envCfg.adminId });
      return;
    }

    sendJson(res, 401, { error: 'Invalid Admin ID or password.' });
  } catch (err: unknown) {
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Admin sign-in failed unexpectedly.',
    });
  }
}
