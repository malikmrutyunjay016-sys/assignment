import {
  getEnvAdminConfig,
  getEnvSetupKeyword,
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

    const expectedKeyword = getEnvSetupKeyword();
    if (!expectedKeyword) {
      sendJson(res, 503, {
        error:
          'Admin setup keyword is not configured on this server. Set ADMIN_SETUP_KEYWORD in Vercel Environment Variables and redeploy, or sign in with Google.',
      });
      return;
    }

    const body = await readJsonBody(req);
    const keyword = typeof body.keyword === 'string' ? body.keyword.trim() : '';
    const adminId = typeof body.adminId === 'string' ? body.adminId.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!keyword || !safeCompareStrings(keyword.toLowerCase(), expectedKeyword.toLowerCase())) {
      sendJson(res, 403, { error: 'Invalid admin setup keyword.' });
      return;
    }
    if (!/^[a-zA-Z0-9_@.\-]{3,64}$/.test(adminId)) {
      sendJson(res, 400, { error: 'Admin ID must be 3-64 characters (letters, numbers, ., _, -, @).' });
      return;
    }
    if (password.length < 8 || password.length > 128) {
      sendJson(res, 400, { error: 'Admin password must be between 8 and 128 characters.' });
      return;
    }

    const envCfg = getEnvAdminConfig();
    if (envCfg && safeCompareStrings(adminId.toLowerCase(), envCfg.adminId.toLowerCase())) {
      sendJson(res, 409, {
        error:
          'That Admin ID is already managed by Vercel Environment Variables. Sign in on the Sign In tab or choose a different Admin ID.',
      });
      return;
    }

    // Stateless serverless session: do not write credentials to Vercel's read-only/ephemeral filesystem.
    sendJson(res, 201, {
      token: signAdminToken(adminId),
      adminId,
      persisted: false,
      notice:
        'Signed in for this session using the Admin Setup Keyword. Because Vercel serverless functions do not use local disk storage, set ADMIN_ID and ADMIN_PASSCODE in Vercel Environment Variables (or use Google Admin Sign-In) for permanent logins.',
    });
  } catch (err: unknown) {
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Admin registration failed unexpectedly.',
    });
  }
}
