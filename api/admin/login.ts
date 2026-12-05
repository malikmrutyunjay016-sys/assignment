import {
  getEnvAdminConfig,
  hashPassword,
  readJsonBody,
  readRegisteredAdmins,
  readStoredAdminAuth,
  safeCompareStrings,
  sendJson,
  signAdminToken,
  type VercelRequest,
  type VercelResponse,
} from '../_adminAuth';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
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
  if (envCfg) {
    const idMatch = safeCompareStrings(adminId.toLowerCase(), envCfg.adminId.toLowerCase());
    const passMatch =
      safeCompareStrings(password, envCfg.passcode) ||
      safeCompareStrings(password.trim(), envCfg.passcode) ||
      safeCompareStrings(password, envCfg.rawPasscode);
    if (idMatch && passMatch) {
      sendJson(res, 200, { token: signAdminToken(envCfg.adminId), adminId: envCfg.adminId });
      return;
    }
  }

  const stored = readStoredAdminAuth();
  if (stored) {
    const idMatch = safeCompareStrings(adminId.toLowerCase(), stored.adminId.toLowerCase());
    const { hash } = hashPassword(password, stored.salt);
    const hashMatch = safeCompareStrings(hash, stored.hash);
    if (idMatch && hashMatch) {
      sendJson(res, 200, { token: signAdminToken(stored.adminId), adminId: stored.adminId });
      return;
    }
  }

  const registered = readRegisteredAdmins();
  for (const account of registered) {
    const idMatch = safeCompareStrings(adminId.toLowerCase(), account.adminId.toLowerCase());
    const { hash } = hashPassword(password, account.salt);
    const hashMatch = safeCompareStrings(hash, account.hash);
    if (idMatch && hashMatch) {
      sendJson(res, 200, { token: signAdminToken(account.adminId), adminId: account.adminId });
      return;
    }
  }

  if (!envCfg && !stored && registered.length === 0) {
    sendJson(res, 404, {
      error: 'Admin credentials are not configured on Vercel yet. Set ADMIN_ID and ADMIN_PASSCODE in Vercel Environment Variables, create credentials below, or sign in with Google.',
      code: 'ADMIN_NOT_CONFIGURED',
    });
    return;
  }

  sendJson(res, 401, { error: 'Invalid Admin ID or password.' });
}
