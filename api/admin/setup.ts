import {
  getEnvAdminConfig,
  sendJson,
  type VercelRequest,
  type VercelResponse,
} from '../_adminAuth.js';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }

    if (getEnvAdminConfig()) {
      sendJson(res, 409, { error: 'Admin credentials are already configured via Vercel Environment Variables.' });
      return;
    }

    // Never write credentials to local disk on Vercel serverless deployments.
    sendJson(res, 400, {
      error:
        'First-run file setup is disabled on Vercel serverless deployments because local disk storage is read-only. Set ADMIN_ID and ADMIN_PASSCODE in Vercel Environment Variables and redeploy, use "Create Admin ID" with ADMIN_SETUP_KEYWORD, or sign in with Google.',
      code: 'SERVERLESS_ENV_REQUIRED',
    });
  } catch (err: unknown) {
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Admin setup failed unexpectedly.',
    });
  }
}
