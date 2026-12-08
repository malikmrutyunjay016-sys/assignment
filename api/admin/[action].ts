import {
  BOOTSTRAPPED_ADMIN_EMAILS,
  getAdminBearer,
  getEnvAdminConfig,
  getEnvSetupKeyword,
  readJsonBody,
  safeCompareStrings,
  sendJson,
  signAdminToken,
  verifyFirebaseCallerDetailed,
  type VercelRequest,
  type VercelResponse,
} from '../../lib/adminAuth.js';

function resolveAction(req: VercelRequest): string {
  const rawQueryAction = req.query?.action;
  if (typeof rawQueryAction === 'string' && rawQueryAction.trim()) {
    return rawQueryAction.trim().toLowerCase();
  }
  if (Array.isArray(rawQueryAction) && rawQueryAction[0]) {
    return rawQueryAction[0].trim().toLowerCase();
  }
  if (typeof req.url === 'string') {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const match = pathname.match(/^\/api\/admin\/([^/?#]+)/i);
    if (match && match[1]) {
      return decodeURIComponent(match[1]).toLowerCase();
    }
  }
  return '';
}

async function handleStatus(req: VercelRequest, res: VercelResponse): Promise<void> {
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
}

async function handleLogin(req: VercelRequest, res: VercelResponse): Promise<void> {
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
}

async function handleGoogleLogin(req: VercelRequest, res: VercelResponse): Promise<void> {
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
}

async function handleRegister(req: VercelRequest, res: VercelResponse): Promise<void> {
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

  sendJson(res, 201, {
    token: signAdminToken(adminId),
    adminId,
    persisted: false,
    notice:
      'Signed in for this session using the Admin Setup Keyword. Because Vercel serverless functions do not use local disk storage, set ADMIN_ID and ADMIN_PASSCODE in Vercel Environment Variables (or use Google Admin Sign-In) for permanent logins.',
  });
}

async function handleSetup(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }
  if (getEnvAdminConfig()) {
    sendJson(res, 409, { error: 'Admin credentials are already configured via Vercel Environment Variables.' });
    return;
  }
  sendJson(res, 400, {
    error:
      'First-run file setup is disabled on Vercel serverless deployments because local disk storage is read-only. Set ADMIN_ID and ADMIN_PASSCODE in Vercel Environment Variables and redeploy, use "Create Admin ID" with ADMIN_SETUP_KEYWORD, or sign in with Google.',
    code: 'SERVERLESS_ENV_REQUIRED',
  });
}

async function handleMe(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }
  const payload = getAdminBearer(req);
  if (!payload) {
    sendJson(res, 401, { error: 'Unauthorized admin session.' });
    return;
  }
  sendJson(res, 200, { authenticated: true, adminId: payload.sub });
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const action = resolveAction(req);
    switch (action) {
      case 'status':
        await handleStatus(req, res);
        return;
      case 'login':
        await handleLogin(req, res);
        return;
      case 'google-login':
        await handleGoogleLogin(req, res);
        return;
      case 'register':
        await handleRegister(req, res);
        return;
      case 'setup':
        await handleSetup(req, res);
        return;
      case 'me':
        await handleMe(req, res);
        return;
      default:
        sendJson(res, 404, { error: 'Unknown admin API endpoint.' });
    }
  } catch (err: unknown) {
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Admin authentication request failed unexpectedly.',
    });
  }
}
