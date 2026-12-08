import {
  BOOTSTRAPPED_ADMIN_EMAILS,
  sendJson,
  signAdminToken,
  verifyFirebaseCallerDetailed,
  type VercelRequest,
  type VercelResponse,
} from '../_adminAuth.js';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }

    const { decoded: caller, error } = await verifyFirebaseCallerDetailed(req);
    if (!caller || !caller.email) {
      sendJson(res, 401, {
        error: error || 'Sign in with a verified Google account first.',
      });
      return;
    }

    const email = caller.email.trim().toLowerCase();
    if (!BOOTSTRAPPED_ADMIN_EMAILS.has(email)) {
      sendJson(res, 403, {
        error: `${email} is not an authorized administrator Google account.`,
      });
      return;
    }

    sendJson(res, 200, { token: signAdminToken(email), adminId: email });
  } catch (err: unknown) {
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Google admin sign-in failed unexpectedly.',
    });
  }
}
