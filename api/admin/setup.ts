import {
  getEnvAdminConfig,
  hashPassword,
  readJsonBody,
  readStoredAdminAuth,
  sendJson,
  signAdminToken,
  writeStoredAdminAuth,
  type StoredAdminAuth,
  type VercelRequest,
  type VercelResponse,
} from '../_adminAuth';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  if (getEnvAdminConfig()) {
    sendJson(res, 409, { error: 'Admin credentials are managed via environment variables.' });
    return;
  }
  if (readStoredAdminAuth()) {
    sendJson(res, 409, { error: 'Admin credentials have already been claimed.' });
    return;
  }

  const body = await readJsonBody(req);
  const adminId = typeof body.adminId === 'string' ? body.adminId.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (!/^[a-zA-Z0-9_@.\-]{3,64}$/.test(adminId)) {
    sendJson(res, 400, { error: 'Admin ID must be 3-64 characters (letters, numbers, ., _, -, @).' });
    return;
  }
  if (password.length < 8 || password.length > 128) {
    sendJson(res, 400, { error: 'Admin password must be between 8 and 128 characters.' });
    return;
  }

  const { salt, hash } = hashPassword(password);
  const record: StoredAdminAuth = {
    adminId,
    salt,
    hash,
    createdAt: new Date().toISOString(),
  };

  try {
    writeStoredAdminAuth(record);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      sendJson(res, 409, { error: 'Admin credentials have already been initialized.' });
      return;
    }
    sendJson(res, 500, {
      error: 'Unable to save admin credentials. Set ADMIN_ID and ADMIN_PASSCODE in Vercel Environment Variables, or sign in with Google.',
    });
    return;
  }

  sendJson(res, 201, { token: signAdminToken(adminId), adminId });
}
