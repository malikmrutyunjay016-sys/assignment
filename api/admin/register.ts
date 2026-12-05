import {
  getEnvAdminConfig,
  getEnvSetupKeyword,
  hashPassword,
  readJsonBody,
  readRegisteredAdmins,
  readStoredAdminAuth,
  safeCompareStrings,
  saveRegisteredAdmins,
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

  const expectedKeyword = getEnvSetupKeyword();
  if (!expectedKeyword) {
    sendJson(res, 503, {
      error: 'Admin registration keyword is not configured on this server. Set ADMIN_SETUP_KEYWORD in Vercel Environment Variables (or Settings → Secrets) and redeploy.',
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
    sendJson(res, 409, { error: 'That Admin ID is already reserved by environment variables. Choose another Admin ID.' });
    return;
  }

  const stored = readStoredAdminAuth();
  if (stored && safeCompareStrings(adminId.toLowerCase(), stored.adminId.toLowerCase())) {
    sendJson(res, 409, { error: 'That Admin ID already exists. Sign in or choose a different Admin ID.' });
    return;
  }

  const users = readRegisteredAdmins();
  if (users.some((u) => safeCompareStrings(adminId.toLowerCase(), u.adminId.toLowerCase()))) {
    sendJson(res, 409, { error: 'That Admin ID is already registered. Sign in or choose a different Admin ID.' });
    return;
  }

  const { salt, hash } = hashPassword(password);
  users.push({
    adminId,
    salt,
    hash,
    createdAt: new Date().toISOString(),
  });

  try {
    saveRegisteredAdmins(users);
  } catch {
    sendJson(res, 500, { error: 'Unable to save new admin credentials on server disk.' });
    return;
  }

  sendJson(res, 201, { token: signAdminToken(adminId), adminId });
}
