import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import multer from 'multer';
import { getServerDriveAccessToken, isServerDriveConfigured } from './lib/adminAuth.js';

dotenv.config();

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = process.cwd();

function resolveWritableDataDir(): string {
  const candidates = [
    path.resolve(ROOT_DIR, '.data'),
    path.resolve(os.tmpdir(), 'mathspcb-portal-data'),
  ];
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {
      // Try next candidate directory
    }
  }
  return path.resolve(os.tmpdir(), 'mathspcb-portal-data');
}

const DATA_DIR = resolveWritableDataDir();
const TMP_DIR = path.resolve(DATA_DIR, 'tmp');
const VAULT_DIR = path.resolve(DATA_DIR, 'vault');
const ADMIN_AUTH_FILE = path.resolve(DATA_DIR, 'admin-auth.json');
const ADMIN_USERS_FILE = path.resolve(DATA_DIR, 'admin-users.json');
const COMPRESS_SCRIPT = path.resolve(ROOT_DIR, 'scripts', 'compress_pdf.py');
const MAX_PDF_BYTES = 700_000;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB input upload cap before compression

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const BOOTSTRAPPED_ADMIN_EMAILS = new Set([
  'malikmrutyunjay016@gmail.com',
  'assignmentmathspcb@gmail.com',
]);

for (const dir of [DATA_DIR, TMP_DIR, VAULT_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// Stateless Firebase ID token verification using pure-ESM jose + Google public JWKS
const FIREBASE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);
const firebaseConfigPath = path.resolve(ROOT_DIR, 'firebase-applet-config.json');
let firebaseProjectId = (process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || '').trim();
if (!firebaseProjectId && fs.existsSync(firebaseConfigPath)) {
  try {
    const cfg = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf8'));
    if (cfg?.projectId && cfg.projectId !== 'remixed-project-id') {
      firebaseProjectId = String(cfg.projectId);
    }
  } catch {
    // Ignore parse error; verifyFirebaseCaller will reject tokens if projectId is unset
  }
}

interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  email_verified: true;
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function getEnvAdminConfig(): { adminId: string; passcode: string; rawPasscode: string } | null {
  const rawEnvPass = (process.env.ADMIN_PASSCODE || process.env.ADMIN_PASSWORD || '').trim();
  const passcode = stripMatchingQuotes(rawEnvPass);
  if (!passcode) return null;
  const rawEnvId = (process.env.ADMIN_ID || 'admin').trim();
  const adminId = stripMatchingQuotes(rawEnvId) || 'admin';
  return { adminId, passcode, rawPasscode: rawEnvPass };
}

function getEnvSetupKeyword(): string | null {
  const raw = (process.env.ADMIN_SETUP_KEYWORD || '').trim();
  const cleaned = stripMatchingQuotes(raw);
  return cleaned || null;
}

const SESSION_SECRET = (() => {
  if (process.env.SESSION_SECRET?.trim()) {
    return process.env.SESSION_SECRET.trim();
  }
  const envAdmin = getEnvAdminConfig();
  if (envAdmin) {
    return crypto
      .createHash('sha256')
      .update(`mathspcb-admin-session:${envAdmin.adminId.toLowerCase()}:${envAdmin.passcode}`)
      .digest('hex');
  }
  const setupKeyword = getEnvSetupKeyword();
  if (setupKeyword) {
    return crypto
      .createHash('sha256')
      .update(`mathspcb-admin-keyword-session:${setupKeyword}`)
      .digest('hex');
  }
  return crypto.randomBytes(32).toString('hex');
})();

interface StoredAdminAuth {
  adminId: string;
  salt: string;
  hash: string;
  createdAt: string;
}

interface AdminTokenPayload {
  sub: string;
  role: 'admin';
  iat: number;
  exp: number;
}

interface VaultMetadata {
  stagedFileId: string;
  vaultSecret?: string;
  ownerUid: string;
  ownerEmail: string;
  fileName: string;
  originalSizeBytes: number;
  compressedSizeBytes: number;
  wasCompressed: boolean;
  profile: string;
  createdAt: string;
}

function confinePath(baseDir: string, targetName: string): string {
  const resolved = path.resolve(baseDir, targetName);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid file path');
  }
  return resolved;
}

function signAdminToken(adminId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: AdminTokenPayload = {
    sub: adminId,
    role: 'admin',
    iat: now,
    exp: now + 8 * 60 * 60,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyAdminToken(token: string): AdminTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as AdminTokenPayload;
    if (payload.role !== 'admin' || typeof payload.sub !== 'string' || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function hashPassword(password: string, saltHex?: string): { salt: string; hash: string } {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash: derived };
}

function safeCompareStrings(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a).digest();
  const digestB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function readStoredAdminAuth(): StoredAdminAuth | null {
  if (!fs.existsSync(ADMIN_AUTH_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(ADMIN_AUTH_FILE, 'utf8')) as StoredAdminAuth;
  } catch {
    return null;
  }
}

function readRegisteredAdmins(): StoredAdminAuth[] {
  if (!fs.existsSync(ADMIN_USERS_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(ADMIN_USERS_FILE, 'utf8'));
    return Array.isArray(parsed) ? (parsed as StoredAdminAuth[]) : [];
  } catch {
    return [];
  }
}

function saveRegisteredAdmins(users: StoredAdminAuth[]): void {
  fs.mkdirSync(path.dirname(ADMIN_USERS_FILE), { recursive: true });
  fs.writeFileSync(ADMIN_USERS_FILE, JSON.stringify(users, null, 2), { mode: 0o600 });
}

async function verifyFirebaseCaller(req: Request): Promise<VerifiedFirebaseUser | null> {
  if (!firebaseProjectId) return null;
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, FIREBASE_JWKS, {
      algorithms: ['RS256'],
      issuer: `https://securetoken.google.com/${firebaseProjectId}`,
      audience: firebaseProjectId,
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const uid = typeof payload.sub === 'string' ? payload.sub.trim() : '';
    const email = typeof payload.email === 'string' ? payload.email.trim() : '';
    const emailVerified = payload.email_verified === true;
    const authTime = typeof payload.auth_time === 'number' ? payload.auth_time : 0;
    if (!uid || !email || !emailVerified || (authTime && authTime > nowSec + 300)) {
      return null;
    }
    return { uid, email, email_verified: true };
  } catch {
    return null;
  }
}

function getAdminBearer(req: Request): AdminTokenPayload | null {
  const header = req.headers['x-admin-authorization'] || req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return verifyAdminToken(header.slice(7).trim());
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._ -]/g, '_').trim();
  if (!base) return 'document.pdf';
  return base.toLowerCase().endsWith('.pdf') ? base.slice(0, 180) : `${base.slice(0, 175)}.pdf`;
}

function escapeDriveQuery(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
});

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '2mb' }));

  // Health endpoint
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // ============================================
  // ADMIN ID & PASSWORD AUTHENTICATION ROUTES
  // ============================================
  app.get('/api/admin/status', (_req: Request, res: Response) => {
    const envCfg = getEnvAdminConfig();
    const keywordRegistrationEnabled = Boolean(getEnvSetupKeyword());
    if (envCfg) {
      return res.json({
        configured: true,
        envManaged: true,
        keywordRegistrationEnabled,
        adminIdHint: null,
      });
    }
    const stored = readStoredAdminAuth();
    const registered = readRegisteredAdmins();
    return res.json({
      configured: Boolean(stored) || registered.length > 0,
      envManaged: false,
      keywordRegistrationEnabled,
      adminIdHint: null,
    });
  });

  // One-time first-run admin setup when ADMIN_PASSCODE is unset
  app.post('/api/admin/setup', (req: Request, res: Response) => {
    if (getEnvAdminConfig()) {
      return res.status(409).json({ error: 'Admin credentials are managed via environment secrets.' });
    }
    if (readStoredAdminAuth() || readRegisteredAdmins().length > 0) {
      return res.status(409).json({ error: 'Admin credentials have already been claimed.' });
    }

    const adminId = typeof req.body?.adminId === 'string' ? req.body.adminId.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!/^[a-zA-Z0-9_@.\-]{3,64}$/.test(adminId)) {
      return res.status(400).json({ error: 'Admin ID must be 3-64 characters (letters, numbers, ., _, -, @).' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'Admin password must be between 8 and 128 characters.' });
    }

    const { salt, hash } = hashPassword(password);
    const record: StoredAdminAuth = {
      adminId,
      salt,
      hash,
      createdAt: new Date().toISOString(),
    };

    try {
      fs.mkdirSync(path.dirname(ADMIN_AUTH_FILE), { recursive: true });
      fs.writeFileSync(ADMIN_AUTH_FILE, JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 });
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        return res.status(409).json({ error: 'Admin credentials have already been initialized.' });
      }
      return res.status(500).json({
        error: 'Unable to save admin credentials on server disk. Set ADMIN_ID and ADMIN_PASSCODE in deployment Secrets, or sign in with Google below.',
      });
    }

    const token = signAdminToken(adminId);
    return res.status(201).json({ token, adminId });
  });

  // Keyword-protected admin registration (requires ADMIN_SETUP_KEYWORD env var)
  app.post('/api/admin/register', (req: Request, res: Response) => {
    const expectedKeyword = getEnvSetupKeyword();
    if (!expectedKeyword) {
      return res.status(503).json({
        error: 'Admin registration keyword is not configured on this server. Set ADMIN_SETUP_KEYWORD in Settings → Secrets (or Vercel Environment Variables) and redeploy.',
      });
    }

    const keyword = typeof req.body?.keyword === 'string' ? req.body.keyword.trim() : '';
    const adminId = typeof req.body?.adminId === 'string' ? req.body.adminId.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!keyword || !safeCompareStrings(keyword.toLowerCase(), expectedKeyword.toLowerCase())) {
      return res.status(403).json({ error: 'Invalid admin setup keyword.' });
    }
    if (!/^[a-zA-Z0-9_@.\-]{3,64}$/.test(adminId)) {
      return res.status(400).json({ error: 'Admin ID must be 3-64 characters (letters, numbers, ., _, -, @).' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'Admin password must be between 8 and 128 characters.' });
    }

    const envCfg = getEnvAdminConfig();
    if (envCfg && safeCompareStrings(adminId.toLowerCase(), envCfg.adminId.toLowerCase())) {
      return res.status(409).json({ error: 'That Admin ID is already reserved by environment secrets. Choose another Admin ID.' });
    }

    const stored = readStoredAdminAuth();
    if (stored && safeCompareStrings(adminId.toLowerCase(), stored.adminId.toLowerCase())) {
      return res.status(409).json({ error: 'That Admin ID already exists. Sign in or choose a different Admin ID.' });
    }

    const users = readRegisteredAdmins();
    if (users.some((u) => safeCompareStrings(adminId.toLowerCase(), u.adminId.toLowerCase()))) {
      return res.status(409).json({ error: 'That Admin ID is already registered. Sign in or choose a different Admin ID.' });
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
      return res.status(500).json({ error: 'Unable to save new admin credentials on server disk.' });
    }

    return res.status(201).json({ token: signAdminToken(adminId), adminId });
  });

  app.post('/api/admin/login', (req: Request, res: Response) => {
    const adminId = typeof req.body?.adminId === 'string' ? req.body.adminId.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!adminId || !password) {
      return res.status(400).json({ error: 'Admin ID and password are required.' });
    }

    const envCfg = getEnvAdminConfig();
    if (envCfg) {
      const idMatch = safeCompareStrings(adminId.toLowerCase(), envCfg.adminId.toLowerCase());
      const passMatch =
        safeCompareStrings(password, envCfg.passcode) ||
        safeCompareStrings(password.trim(), envCfg.passcode) ||
        safeCompareStrings(password, envCfg.rawPasscode);
      if (idMatch && passMatch) {
        return res.json({ token: signAdminToken(envCfg.adminId), adminId: envCfg.adminId });
      }
    }

    const stored = readStoredAdminAuth();
    if (stored) {
      const idMatch = safeCompareStrings(adminId.toLowerCase(), stored.adminId.toLowerCase());
      const { hash } = hashPassword(password, stored.salt);
      const hashMatch = safeCompareStrings(hash, stored.hash);
      if (idMatch && hashMatch) {
        return res.json({ token: signAdminToken(stored.adminId), adminId: stored.adminId });
      }
    }

    const registered = readRegisteredAdmins();
    for (const account of registered) {
      const idMatch = safeCompareStrings(adminId.toLowerCase(), account.adminId.toLowerCase());
      const { hash } = hashPassword(password, account.salt);
      const hashMatch = safeCompareStrings(hash, account.hash);
      if (idMatch && hashMatch) {
        return res.json({ token: signAdminToken(account.adminId), adminId: account.adminId });
      }
    }

    if (!envCfg && !stored && registered.length === 0) {
      return res.status(404).json({
        error: 'Admin credentials are not configured on this published server yet. Create credentials below or sign in with Google.',
        code: 'ADMIN_NOT_CONFIGURED',
      });
    }

    return res.status(401).json({ error: 'Invalid Admin ID or password.' });
  });

  app.get('/api/admin/me', (req: Request, res: Response) => {
    const payload = getAdminBearer(req);
    if (!payload) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    return res.json({ authenticated: true, adminId: payload.sub });
  });

  app.post('/api/admin/google-login', async (req: Request, res: Response) => {
    const caller = await verifyFirebaseCaller(req);
    if (!caller || !caller.email) {
      return res.status(401).json({ error: 'Sign in with a verified Google account first.' });
    }
    const email = caller.email.trim().toLowerCase();
    if (!BOOTSTRAPPED_ADMIN_EMAILS.has(email)) {
      return res.status(403).json({
        error: `${email} is not an authorized administrator Google account.`,
      });
    }
    return res.json({ token: signAdminToken(email), adminId: email });
  });

  // ============================================
  // DEDICATED PDF COMPRESSION & STAGING VAULT
  // ============================================
  app.post('/api/pdfs/process', upload.single('file'), async (req: Request, res: Response) => {
    const caller = await verifyFirebaseCaller(req);

    const file = req.file;
    if (!file) {
      return res.status(400).json({ error: 'No PDF file was uploaded.' });
    }

    const originalName = sanitizeFilename(file.originalname || 'document.pdf');
    const isPdfMagic = file.buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'));
    if (!isPdfMagic) {
      return res.status(400).json({ error: 'Only valid PDF documents are accepted.' });
    }

    const stagedFileId = crypto.randomUUID().replace(/-/g, '');
    const tmpInput = confinePath(TMP_DIR, `${stagedFileId}_in.pdf`);
    const vaultOutput = confinePath(VAULT_DIR, `${stagedFileId}.pdf`);
    const vaultMetaPath = confinePath(VAULT_DIR, `${stagedFileId}.meta.json`);

    try {
      fs.writeFileSync(tmpInput, file.buffer);

      const { stdout } = await execFileAsync(
        'python3',
        [COMPRESS_SCRIPT, tmpInput, vaultOutput, String(MAX_PDF_BYTES)],
        { shell: false, timeout: 60_000, maxBuffer: 1024 * 1024 }
      );

      const result = JSON.parse(stdout.trim()) as {
        ok: boolean;
        originalBytes: number;
        compressedBytes: number;
        wasCompressed: boolean;
        profile: string;
        error?: string;
      };

      if (!result.ok || !fs.existsSync(vaultOutput)) {
        if (fs.existsSync(vaultOutput)) fs.unlinkSync(vaultOutput);
        return res.status(422).json({
          error: result.error || 'Could not compress PDF within the 700 KB limit.',
        });
      }

      const vaultSecret = crypto.randomBytes(24).toString('hex');
      const meta: VaultMetadata = {
        stagedFileId,
        vaultSecret,
        ownerUid: caller?.uid || 'student_portal',
        ownerEmail: (caller?.email || '').toLowerCase(),
        fileName: originalName,
        originalSizeBytes: result.originalBytes,
        compressedSizeBytes: result.compressedBytes,
        wasCompressed: result.wasCompressed,
        profile: result.profile,
        createdAt: new Date().toISOString(),
      };
      fs.writeFileSync(vaultMetaPath, JSON.stringify(meta, null, 2));

      const compressedBuffer = fs.readFileSync(vaultOutput);

      return res.json({
        stagedFileId,
        vaultToken: vaultSecret,
        fileName: originalName,
        originalSizeBytes: result.originalBytes,
        compressedSizeBytes: result.compressedBytes,
        wasCompressed: result.wasCompressed,
        profile: result.profile,
        pdfBase64: compressedBuffer.toString('base64'),
      });
    } catch (err: unknown) {
      if (fs.existsSync(vaultOutput)) fs.unlinkSync(vaultOutput);
      const execStdout = (err as { stdout?: string })?.stdout;
      if (typeof execStdout === 'string' && execStdout.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(execStdout.trim()) as { error?: string };
          if (parsed.error) {
            return res.status(422).json({ error: parsed.error });
          }
        } catch {
          // fall through to generic message
        }
      }
      const message = err instanceof Error ? err.message : 'PDF processing failed.';
      return res.status(500).json({ error: message });
    } finally {
      if (fs.existsSync(tmpInput)) {
        try {
          fs.unlinkSync(tmpInput);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  });

  // Securely retrieve a staged PDF (per-file vault token, Firebase owner, or admin authorization)
  app.get('/api/vault/:stagedFileId', async (req: Request, res: Response) => {
    const { stagedFileId } = req.params;
    if (!SAFE_ID_REGEX.test(stagedFileId)) {
      return res.status(400).json({ error: 'Invalid file identifier.' });
    }

    const adminSession = getAdminBearer(req);
    const caller = await verifyFirebaseCaller(req);
    const vaultTokenHeader = req.headers['x-vault-token'];
    const vaultToken = typeof vaultTokenHeader === 'string' ? vaultTokenHeader.trim() : '';

    if (!adminSession && !caller && !vaultToken) {
      return res.status(401).json({ error: 'Authorization required to retrieve document.' });
    }

    const pdfPath = confinePath(VAULT_DIR, `${stagedFileId}.pdf`);
    const metaPath = confinePath(VAULT_DIR, `${stagedFileId}.meta.json`);
    if (!fs.existsSync(pdfPath) || !fs.existsSync(metaPath)) {
      return res.status(404).json({ error: 'Staged document not found.' });
    }

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as VaultMetadata;
    const callerEmail = (caller?.email || '').toLowerCase();
    const hasValidVaultToken = Boolean(
      vaultToken && meta.vaultSecret && safeCompareStrings(vaultToken, meta.vaultSecret)
    );
    const isAllowed =
      Boolean(adminSession) ||
      hasValidVaultToken ||
      (caller && (meta.ownerUid === caller.uid || BOOTSTRAPPED_ADMIN_EMAILS.has(callerEmail)));

    if (!isAllowed) {
      return res.status(403).json({ error: 'You do not have permission to retrieve this document.' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(meta.fileName)}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return fs.createReadStream(pdfPath).pipe(res);
  });

  app.delete('/api/vault/:stagedFileId', async (req: Request, res: Response) => {
    const { stagedFileId } = req.params;
    if (!SAFE_ID_REGEX.test(stagedFileId)) {
      return res.status(400).json({ error: 'Invalid file identifier.' });
    }

    const adminSession = getAdminBearer(req);
    const caller = await verifyFirebaseCaller(req);
    const vaultTokenHeader = req.headers['x-vault-token'];
    const vaultToken = typeof vaultTokenHeader === 'string' ? vaultTokenHeader.trim() : '';

    if (!adminSession && !caller && !vaultToken) {
      return res.status(401).json({ error: 'Authorization required.' });
    }

    const pdfPath = confinePath(VAULT_DIR, `${stagedFileId}.pdf`);
    const metaPath = confinePath(VAULT_DIR, `${stagedFileId}.meta.json`);
    if (!fs.existsSync(metaPath)) {
      return res.json({ ok: true });
    }

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as VaultMetadata;
    const callerEmail = (caller?.email || '').toLowerCase();
    const hasValidVaultToken = Boolean(
      vaultToken && meta.vaultSecret && safeCompareStrings(vaultToken, meta.vaultSecret)
    );
    const isAllowed =
      Boolean(adminSession) ||
      hasValidVaultToken ||
      (caller && (meta.ownerUid === caller.uid || BOOTSTRAPPED_ADMIN_EMAILS.has(callerEmail)));

    if (!isAllowed) {
      return res.status(403).json({ error: 'Permission denied.' });
    }

    if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    return res.json({ ok: true });
  });

  // ============================================
  // GOOGLE DRIVE API PROXY ROUTES (Client Bearer Token)
  // ============================================
  function getDriveToken(req: Request): string | null {
    const hdr = req.headers['x-drive-token'];
    if (typeof hdr !== 'string' || !hdr.trim()) return null;
    return hdr.trim();
  }

  app.get('/api/drive/status', (_req: Request, res: Response) => {
    return res.json({ serverDriveConfigured: isServerDriveConfigured() });
  });

  app.post('/api/drive/ensure-folder', async (req: Request, res: Response) => {
    const caller = await verifyFirebaseCaller(req);
    const clientDriveToken = getDriveToken(req);

    let driveToken = caller && clientDriveToken ? clientDriveToken : '';
    if (!driveToken && isServerDriveConfigured()) {
      driveToken = (await getServerDriveAccessToken()) || '';
    }
    if (!driveToken) {
      return res.status(401).json({
        error:
          'Google Drive authorization required. Sign in with Google Drive or configure server-side Google Drive credentials to enable automatic uploads.',
        code: 'DRIVE_AUTH_REQUIRED',
      });
    }

    const folderName = typeof req.body?.folderName === 'string' ? req.body.folderName.trim().slice(0, 120) : '';
    const parentId = typeof req.body?.parentId === 'string' ? req.body.parentId.trim() : '';

    if (!folderName) {
      return res.status(400).json({ error: 'Folder name is required.' });
    }
    if (parentId && !SAFE_ID_REGEX.test(parentId)) {
      return res.status(400).json({ error: 'Invalid parent folder ID.' });
    }

    try {
      const parentClause = parentId ? ` and '${escapeDriveQuery(parentId)}' in parents` : ` and 'root' in parents`;
      const query = `name = '${escapeDriveQuery(folderName)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false${parentClause}`;
      const searchUrl = new URL('https://www.googleapis.com/drive/v3/files');
      searchUrl.searchParams.set('q', query);
      searchUrl.searchParams.set('fields', 'files(id,name,webViewLink)');
      searchUrl.searchParams.set('spaces', 'drive');

      const searchRes = await fetch(searchUrl.toString(), {
        headers: { Authorization: `Bearer ${driveToken}` },
      });

      if (!searchRes.ok) {
        const errText = await searchRes.text();
        return res.status(searchRes.status).json({ error: `Drive search failed: ${errText}` });
      }

      const searchJson = (await searchRes.json()) as { files?: Array<{ id: string; name: string; webViewLink?: string }> };
      if (searchJson.files && searchJson.files.length > 0) {
        const existingFolder = searchJson.files[0];
        return res.json({
          id: existingFolder.id,
          name: existingFolder.name,
          webViewLink: existingFolder.webViewLink || `https://drive.google.com/drive/folders/${existingFolder.id}`,
          created: false,
        });
      }

      const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${driveToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: folderName,
          mimeType: 'application/vnd.google-apps.folder',
          ...(parentId ? { parents: [parentId] } : {}),
        }),
      });

      if (!createRes.ok) {
        const errText = await createRes.text();
        return res.status(createRes.status).json({ error: `Drive folder creation failed: ${errText}` });
      }

      const created = (await createRes.json()) as { id: string; name: string; webViewLink?: string };
      return res.status(201).json({
        id: created.id,
        name: created.name,
        webViewLink: created.webViewLink || `https://drive.google.com/drive/folders/${created.id}`,
        created: true,
      });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Drive error.' });
    }
  });

  // Upload or update staged compressed PDF into Google Drive with restricted permissions
  app.post('/api/drive/upload-staged', async (req: Request, res: Response) => {
    const caller = await verifyFirebaseCaller(req);
    const adminSession = getAdminBearer(req);
    const clientDriveToken = getDriveToken(req);

    let driveToken = caller && clientDriveToken ? clientDriveToken : '';
    let usingServerToken = false;
    if (!driveToken && isServerDriveConfigured()) {
      const serverToken = await getServerDriveAccessToken();
      if (serverToken) {
        driveToken = serverToken;
        usingServerToken = true;
      }
    }
    if (!driveToken) {
      return res.status(401).json({
        error: 'Central Google Drive credentials are not configured on the server.',
        code: 'DRIVE_AUTH_REQUIRED',
      });
    }

    const stagedFileId = typeof req.body?.stagedFileId === 'string' ? req.body.stagedFileId.trim() : '';
    const folderId = typeof req.body?.folderId === 'string' ? req.body.folderId.trim() : '';
    const targetFileName = sanitizeFilename(typeof req.body?.targetFileName === 'string' ? req.body.targetFileName : 'submission.pdf');
    const studentEmail = typeof req.body?.studentEmail === 'string' ? req.body.studentEmail.trim().toLowerCase() : '';
    const rawExistingDriveFileId =
      typeof req.body?.existingDriveFileId === 'string' ? req.body.existingDriveFileId.trim() : '';
    // Only allow in-place overwrite of an existing Drive file when caller is an authenticated Firebase user or verified Admin
    const existingDriveFileId = usingServerToken && !caller && !adminSession ? '' : rawExistingDriveFileId;

    if (!SAFE_ID_REGEX.test(stagedFileId)) {
      return res.status(400).json({ error: 'Invalid staged file ID.' });
    }
    if (folderId && !SAFE_ID_REGEX.test(folderId)) {
      return res.status(400).json({ error: 'Invalid Drive folder ID.' });
    }
    if (existingDriveFileId && !SAFE_ID_REGEX.test(existingDriveFileId)) {
      return res.status(400).json({ error: 'Invalid existing Drive file ID.' });
    }

    const pdfPath = confinePath(VAULT_DIR, `${stagedFileId}.pdf`);
    const metaPath = confinePath(VAULT_DIR, `${stagedFileId}.meta.json`);
    const rawPdfBase64 = typeof req.body?.pdfBase64 === 'string' ? req.body.pdfBase64.trim() : '';
    const callerEmail = (caller?.email || '').toLowerCase();

    let pdfBytes: Buffer;
    if (fs.existsSync(pdfPath) && fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as VaultMetadata;
      const canUpload =
        Boolean(adminSession) ||
        (usingServerToken && meta.ownerUid === 'student_portal') ||
        (caller && meta.ownerUid === caller.uid) ||
        BOOTSTRAPPED_ADMIN_EMAILS.has(callerEmail);
      if (!canUpload) {
        return res.status(403).json({ error: 'Permission denied to upload this document.' });
      }
      pdfBytes = fs.readFileSync(pdfPath);
    } else if (rawPdfBase64) {
      pdfBytes = Buffer.from(rawPdfBase64, 'base64');
      const isPdfMagic = pdfBytes.length >= 5 && pdfBytes.subarray(0, 1024).includes(Buffer.from('%PDF-'));
      if (!isPdfMagic) {
        return res.status(400).json({ error: 'Uploaded staged file is not a valid PDF document.' });
      }
    } else {
      return res.status(404).json({
        error: 'Compressed PDF not found in staging vault. Please re-upload the PDF file and try again.',
      });
    }

    if (pdfBytes.length > 716_800) {
      return res.status(422).json({ error: 'File exceeds 700 KB limit.' });
    }

    try {
      // Resolve target parent folder ID to prevent duplicate filenames in the same folder
      let checkParentId = folderId;
      if (!checkParentId && existingDriveFileId) {
        const parentRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existingDriveFileId)}?fields=parents`,
          { headers: { Authorization: `Bearer ${driveToken}` } }
        );
        if (parentRes.status === 401) {
          return res.status(401).json({ error: 'Google Drive authorization expired.' });
        }
        if (parentRes.ok) {
          const parentJson = (await parentRes.json()) as { parents?: string[] };
          if (Array.isArray(parentJson.parents) && parentJson.parents[0]) {
            checkParentId = parentJson.parents[0];
          }
        }
      }

      const normalizedTargetName = targetFileName.trim().toLowerCase();
      const parentClause = checkParentId
        ? `'${escapeDriveQuery(checkParentId)}' in parents`
        : `'root' in parents`;
      let dupPageToken = '';
      let dupPages = 0;

      do {
        const dupUrl = new URL('https://www.googleapis.com/drive/v3/files');
        dupUrl.searchParams.set(
          'q',
          `${parentClause} and trashed = false and mimeType != 'application/vnd.google-apps.folder'`
        );
        dupUrl.searchParams.set('fields', 'nextPageToken,files(id,name)');
        dupUrl.searchParams.set('pageSize', '1000');
        dupUrl.searchParams.set('spaces', 'drive');
        if (dupPageToken) dupUrl.searchParams.set('pageToken', dupPageToken);

        const dupRes = await fetch(dupUrl.toString(), {
          headers: { Authorization: `Bearer ${driveToken}` },
        });
        if (dupRes.status === 401) {
          return res.status(401).json({ error: 'Google Drive authorization expired.' });
        }
        if (!dupRes.ok) {
          break;
        }
        const dupJson = (await dupRes.json()) as {
          files?: Array<{ id: string; name: string }>;
          nextPageToken?: string;
        };
        const conflict = (dupJson.files || []).find(
          (f) => f.id !== existingDriveFileId && (f.name || '').trim().toLowerCase() === normalizedTargetName
        );
        if (conflict) {
          return res.status(409).json({
            error: 'file already exist',
            code: 'FILE_ALREADY_EXISTS',
            existingFileId: conflict.id,
            existingFileName: conflict.name,
          });
        }
        dupPageToken = dupJson.nextPageToken || '';
        dupPages += 1;
      } while (dupPageToken && dupPages < 5);

      let fileResult: { id: string; name: string; webViewLink?: string };

      if (existingDriveFileId) {
        // Update existing Drive file content + metadata
        const updateMetaRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existingDriveFileId)}?fields=id,name,webViewLink`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${driveToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ name: targetFileName }),
          }
        );

        const updateMediaRes = await fetch(
          `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingDriveFileId)}?uploadType=media&fields=id,name,webViewLink`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${driveToken}`,
              'Content-Type': 'application/pdf',
            },
            body: new Uint8Array(pdfBytes),
          }
        );

        if (!updateMetaRes.ok || !updateMediaRes.ok) {
          const errText = await updateMediaRes.text();
          return res.status(updateMediaRes.status).json({ error: `Drive update failed: ${errText}` });
        }
        fileResult = (await updateMediaRes.json()) as { id: string; name: string; webViewLink?: string };
      } else {
        // Create new multipart upload into target Session-Semester folder
        const boundary = `mathspcb_${crypto.randomBytes(12).toString('hex')}`;
        const metadataJson = JSON.stringify({
          name: targetFileName,
          mimeType: 'application/pdf',
          ...(folderId ? { parents: [folderId] } : {}),
        });

        const preamble = Buffer.from(
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataJson}\r\n` +
            `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
          'utf8'
        );
        const epilogue = Buffer.from(`\r\n--${boundary}--`, 'utf8');
        const multipartBody = Buffer.concat([preamble, pdfBytes, epilogue]);

        const uploadRes = await fetch(
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${driveToken}`,
              'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body: multipartBody,
          }
        );

        if (!uploadRes.ok) {
          const errText = await uploadRes.text();
          return res.status(uploadRes.status).json({ error: `Drive upload failed: ${errText}` });
        }

        fileResult = (await uploadRes.json()) as { id: string; name: string; webViewLink?: string };
      }

      // Enforce secure restricted permissions: grant reader access ONLY to submitting student if different from Drive owner
      if (studentEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(studentEmail) && studentEmail !== callerEmail) {
        try {
          await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileResult.id)}/permissions?sendNotificationEmail=false`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${driveToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                role: 'reader',
                type: 'user',
                emailAddress: studentEmail,
              }),
            }
          );
        } catch {
          // Non-fatal if target email does not resolve to a Google account
        }
      }

      return res.json({
        driveFileId: fileResult.id,
        driveWebViewLink: fileResult.webViewLink || `https://drive.google.com/file/d/${fileResult.id}/view`,
      });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Drive upload failed.' });
    }
  });

  // Stream a Drive file securely using caller's verified OAuth token or Admin server Drive token
  app.get('/api/drive/download/:driveFileId', async (req: Request, res: Response) => {
    const caller = await verifyFirebaseCaller(req);
    const adminSession = getAdminBearer(req);
    if (!caller && !adminSession) return res.status(401).json({ error: 'Authentication required.' });

    const clientDriveToken = getDriveToken(req);
    let driveToken = caller && clientDriveToken ? clientDriveToken : '';
    if (!driveToken && (adminSession || (caller && BOOTSTRAPPED_ADMIN_EMAILS.has(caller.email.toLowerCase()))) && isServerDriveConfigured()) {
      driveToken = (await getServerDriveAccessToken()) || '';
    }
    if (!driveToken) return res.status(401).json({ error: 'Google Drive credentials are not active on this server.' });

    const { driveFileId } = req.params;
    if (!SAFE_ID_REGEX.test(driveFileId)) {
      return res.status(400).json({ error: 'Invalid Drive file ID.' });
    }

    try {
      const driveRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`,
        { headers: { Authorization: `Bearer ${driveToken}` } }
      );
      if (!driveRes.ok) {
        return res.status(driveRes.status).json({ error: 'Unable to retrieve file from Google Drive.' });
      }
      const arrayBuf = await driveRes.arrayBuffer();
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="submission.pdf"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.send(Buffer.from(arrayBuf));
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Drive retrieval failed.' });
    }
  });

  app.delete('/api/drive/file/:driveFileId', async (req: Request, res: Response) => {
    const caller = await verifyFirebaseCaller(req);
    const adminSession = getAdminBearer(req);
    if (!caller && !adminSession) return res.status(401).json({ error: 'Authentication required.' });

    const clientDriveToken = getDriveToken(req);
    let driveToken = caller && clientDriveToken ? clientDriveToken : '';
    if (!driveToken && (adminSession || (caller && BOOTSTRAPPED_ADMIN_EMAILS.has(caller.email.toLowerCase()))) && isServerDriveConfigured()) {
      driveToken = (await getServerDriveAccessToken()) || '';
    }
    if (!driveToken) return res.status(401).json({ error: 'Google Drive credentials are not active on this server.' });

    const { driveFileId } = req.params;
    if (!SAFE_ID_REGEX.test(driveFileId)) {
      return res.status(400).json({ error: 'Invalid Drive file ID.' });
    }

    try {
      const driveRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${driveToken}` },
        }
      );
      if (!driveRes.ok && driveRes.status !== 404) {
        return res.status(driveRes.status).json({ error: 'Failed to delete file in Google Drive.' });
      }
      return res.json({ ok: true });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Drive delete failed.' });
    }
  });

  app.post('/api/drive/sync-files', async (req: Request, res: Response) => {
    const caller = await verifyFirebaseCaller(req);
    const adminSession = getAdminBearer(req);
    if (!caller && !adminSession) return res.status(401).json({ error: 'Admin authentication required.' });

    const clientDriveToken = getDriveToken(req);
    let driveToken = caller && clientDriveToken ? clientDriveToken : '';
    if (!driveToken && (adminSession || (caller && BOOTSTRAPPED_ADMIN_EMAILS.has(caller.email.toLowerCase()))) && isServerDriveConfigured()) {
      driveToken = (await getServerDriveAccessToken()) || '';
    }
    if (!driveToken) return res.status(401).json({ error: 'Google Drive credentials are not active on this server.' });

    const verifyOnly = req.body?.verifyOnly === true;
    const requestedRootId = typeof req.body?.rootFolderId === 'string' ? req.body.rootFolderId.trim() : '';
    const requestedRootName =
      typeof req.body?.rootFolderName === 'string' && req.body.rootFolderName.trim()
        ? req.body.rootFolderName.trim().slice(0, 120)
        : 'Maths PCB Academic Repository';
    const extraFolderIds: string[] = Array.isArray(req.body?.folderIds)
      ? (req.body.folderIds as unknown[])
          .filter((id): id is string => typeof id === 'string' && SAFE_ID_REGEX.test(id.trim()))
          .map((id) => id.trim())
          .slice(0, 150)
      : [];
    const trackedDriveFileIds: string[] = Array.isArray(req.body?.trackedDriveFileIds)
      ? Array.from(
          new Set<string>(
            (req.body.trackedDriveFileIds as unknown[])
              .filter((id): id is string => typeof id === 'string' && SAFE_ID_REGEX.test(id.trim()))
              .map((id) => id.trim())
          )
        ).slice(0, 500)
      : [];

    if (requestedRootId && !SAFE_ID_REGEX.test(requestedRootId)) {
      return res.status(400).json({ error: 'Invalid root folder ID.' });
    }

    type DriveListItem = {
      id: string;
      name: string;
      mimeType: string;
      size?: string;
      parents?: string[];
      webViewLink?: string;
      createdTime?: string;
      modifiedTime?: string;
      owners?: Array<{ emailAddress?: string; displayName?: string }>;
    };

    const isNonTransientDrive403 = async (resp: globalThis.Response): Promise<boolean> => {
      try {
        const body = (await resp.json()) as {
          error?: { errors?: Array<{ reason?: string }> };
        };
        const reasons = (body.error?.errors || []).map((e) => (e.reason || '').toLowerCase());
        const transientOrScopeReasons = new Set([
          'ratelimitexceeded',
          'userratelimitexceeded',
          'dailylimitexceeded',
          'insufficientpermissions',
          'autherror',
          'accessnotconfigured',
        ]);
        if (reasons.some((r) => transientOrScopeReasons.has(r))) {
          return false;
        }
        return reasons.length > 0;
      } catch {
        return false;
      }
    };

    try {
      const scopeCheckPromise: Promise<boolean | undefined> = verifyOnly
        ? Promise.resolve(undefined)
        : (async () => {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 1500);
            try {
              const infoRes = await fetch('https://www.googleapis.com/oauth2/v3/tokeninfo', {
                headers: { Authorization: `Bearer ${driveToken}` },
                signal: controller.signal,
              });
              if (!infoRes.ok) return undefined;
              const info = (await infoRes.json()) as { scope?: string };
              const scopes = (info.scope || '').split(/\s+/).filter(Boolean);
              return (
                scopes.includes('https://www.googleapis.com/auth/drive.readonly') ||
                scopes.includes('https://www.googleapis.com/auth/drive')
              );
            } catch {
              return undefined;
            } finally {
              clearTimeout(timeoutId);
            }
          })();

      let rootFolder: { id: string; name: string; webViewLink: string } | null = null;

      if (!verifyOnly) {
        if (requestedRootId) {
          const metaRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(requestedRootId)}?supportsAllDrives=true&fields=id,name,webViewLink,trashed,explicitlyTrashed`,
            { headers: { Authorization: `Bearer ${driveToken}` } }
          );
          if (metaRes.ok) {
            const meta = (await metaRes.json()) as {
              id?: string;
              name?: string;
              webViewLink?: string;
              trashed?: boolean;
              explicitlyTrashed?: boolean;
            };
            if (meta.id && !meta.trashed && !meta.explicitlyTrashed) {
              rootFolder = {
                id: meta.id,
                name: meta.name || requestedRootName,
                webViewLink: meta.webViewLink || `https://drive.google.com/drive/folders/${meta.id}`,
              };
            }
          } else if (metaRes.status === 401) {
            return res.status(401).json({ error: 'Google Drive authorization expired.' });
          }
        }

        if (!rootFolder) {
          const searchUrl = new URL('https://www.googleapis.com/drive/v3/files');
          searchUrl.searchParams.set(
            'q',
            `name = '${escapeDriveQuery(requestedRootName)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
          );
          searchUrl.searchParams.set('fields', 'files(id,name,webViewLink)');
          searchUrl.searchParams.set('spaces', 'drive');
          searchUrl.searchParams.set('supportsAllDrives', 'true');
          searchUrl.searchParams.set('includeItemsFromAllDrives', 'true');
          searchUrl.searchParams.set('pageSize', '5');

          const searchRes = await fetch(searchUrl.toString(), {
            headers: { Authorization: `Bearer ${driveToken}` },
          });
          if (!searchRes.ok) {
            const errText = await searchRes.text();
            return res.status(searchRes.status).json({ error: `Drive folder lookup failed: ${errText}` });
          }
          const searchJson = (await searchRes.json()) as {
            files?: Array<{ id: string; name: string; webViewLink?: string }>;
          };
          if (searchJson.files && searchJson.files.length > 0) {
            const first = searchJson.files[0];
            rootFolder = {
              id: first.id,
              name: first.name,
              webViewLink: first.webViewLink || `https://drive.google.com/drive/folders/${first.id}`,
            };
          }
        }
      }

      const visitedFolders = new Set<string>();
      const seenFiles = new Map<
        string,
        {
          driveFileId: string;
          name: string;
          mimeType: string;
          sizeBytes: number;
          folderId: string;
          folderPath: string[];
          webViewLink: string;
          createdTime: string;
          modifiedTime: string;
          ownerEmail: string;
        }
      >();

      const MAX_FOLDERS = 250;
      const MAX_DEPTH = 8;
      const MAX_FILES = 600;
      const OR_BATCH_SIZE = 15;
      const PARALLEL_BATCHES = 4;

      const listDriveChildrenBatch = async (parentIds: string[]): Promise<DriveListItem[]> => {
        if (parentIds.length === 0) return [];
        const items: DriveListItem[] = [];
        let pageToken = '';
        let pages = 0;

        const parentsClause =
          parentIds.length === 1
            ? `'${escapeDriveQuery(parentIds[0])}' in parents`
            : `(${parentIds.map((id) => `'${escapeDriveQuery(id)}' in parents`).join(' or ')})`;

        do {
          const query = `${parentsClause} and trashed = false`;
          const url = new URL('https://www.googleapis.com/drive/v3/files');
          url.searchParams.set('q', query);
          url.searchParams.set(
            'fields',
            'nextPageToken,files(id,name,mimeType,size,parents,webViewLink,createdTime,modifiedTime,owners(emailAddress,displayName))'
          );
          url.searchParams.set('pageSize', '1000');
          url.searchParams.set('spaces', 'drive');
          url.searchParams.set('supportsAllDrives', 'true');
          url.searchParams.set('includeItemsFromAllDrives', 'true');
          if (pageToken) url.searchParams.set('pageToken', pageToken);

          const listRes = await fetch(url.toString(), {
            headers: { Authorization: `Bearer ${driveToken}` },
          });
          if (!listRes.ok) {
            const errText = await listRes.text();
            const err = new Error(`Drive list failed (${listRes.status}): ${errText}`) as Error & { status?: number };
            err.status = listRes.status;
            throw err;
          }
          const json = (await listRes.json()) as { files?: DriveListItem[]; nextPageToken?: string };
          if (Array.isArray(json.files)) {
            items.push(...json.files);
          }
          pageToken = json.nextPageToken || '';
          pages += 1;
        } while (pageToken && pages < 5);

        return items;
      };

      type FolderNode = { id: string; path: string[]; depth: number };
      let scanTruncated = false;

      const crawlFromSeeds = async (seeds: FolderNode[]): Promise<boolean> => {
        let currentLevel = seeds;

        while (currentLevel.length > 0) {
          const nodesToScan: FolderNode[] = [];
          for (const node of currentLevel) {
            if (visitedFolders.has(node.id)) continue;
            if (visitedFolders.size >= MAX_FOLDERS) {
              scanTruncated = true;
              break;
            }
            visitedFolders.add(node.id);
            nodesToScan.push(node);
          }
          if (nodesToScan.length === 0) break;

          const levelMap = new Map<string, FolderNode>(nodesToScan.map((n) => [n.id, n]));
          const chunks: FolderNode[][] = [];
          for (let i = 0; i < nodesToScan.length; i += OR_BATCH_SIZE) {
            chunks.push(nodesToScan.slice(i, i + OR_BATCH_SIZE));
          }

          const nextLevel: FolderNode[] = [];
          for (let i = 0; i < chunks.length; i += PARALLEL_BATCHES) {
            const wave = chunks.slice(i, i + PARALLEL_BATCHES);
            const waveResults = await Promise.all(
              wave.map(async (chunk) => {
                try {
                  const items = await listDriveChildrenBatch(chunk.map((n) => n.id));
                  return { unauthorized: false, items };
                } catch (err: unknown) {
                  if ((err as { status?: number })?.status === 401) {
                    return { unauthorized: true, items: [] as DriveListItem[] };
                  }
                  const fallbackItems: DriveListItem[] = [];
                  let saw401 = false;
                  await Promise.all(
                    chunk.map(async (node) => {
                      try {
                        const single = await listDriveChildrenBatch([node.id]);
                        fallbackItems.push(...single);
                      } catch (innerErr: unknown) {
                        if ((innerErr as { status?: number })?.status === 401) saw401 = true;
                      }
                    })
                  );
                  return { unauthorized: saw401, items: fallbackItems };
                }
              })
            );

            if (waveResults.some((r) => r.unauthorized)) {
              return false;
            }

            for (const resWave of waveResults) {
              for (const item of resWave.items) {
                const matchedParentId = (item.parents || []).find((pid) => levelMap.has(pid));
                const parentNode = matchedParentId ? levelMap.get(matchedParentId) : undefined;
                if (item.mimeType === 'application/vnd.google-apps.folder') {
                  if (parentNode && parentNode.depth < MAX_DEPTH && !visitedFolders.has(item.id)) {
                    nextLevel.push({
                      id: item.id,
                      path: [...parentNode.path, item.name],
                      depth: parentNode.depth + 1,
                    });
                  }
                } else if (seenFiles.size < MAX_FILES) {
                  if (!seenFiles.has(item.id)) {
                    seenFiles.set(item.id, {
                      driveFileId: item.id,
                      name: item.name || 'document',
                      mimeType: item.mimeType || 'application/octet-stream',
                      sizeBytes: Number(item.size) || 0,
                      folderId: (item.parents && item.parents[0]) || matchedParentId || '',
                      folderPath: parentNode ? parentNode.path : [],
                      webViewLink: item.webViewLink || `https://drive.google.com/file/d/${item.id}/view`,
                      createdTime: item.createdTime || '',
                      modifiedTime: item.modifiedTime || '',
                      ownerEmail: (item.owners?.[0]?.emailAddress || '').toLowerCase(),
                    });
                  }
                } else {
                  scanTruncated = true;
                }
              }
            }
          }

          if (seenFiles.size >= MAX_FILES) {
            if (nextLevel.length > 0) scanTruncated = true;
            break;
          }
          currentLevel = nextLevel;
        }

        return true;
      };

      if (!verifyOnly) {
        if (rootFolder) {
          const ok = await crawlFromSeeds([{ id: rootFolder.id, path: [], depth: 0 }]);
          if (!ok) {
            return res.status(401).json({ error: 'Google Drive authorization expired.' });
          }
        }
        const unvisitedExtras = extraFolderIds.filter((fId) => !visitedFolders.has(fId));
        if (unvisitedExtras.length > 0 && visitedFolders.size < MAX_FOLDERS && seenFiles.size < MAX_FILES) {
          const ok = await crawlFromSeeds(unvisitedExtras.map((id) => ({ id, path: [], depth: 0 })));
          if (!ok) {
            return res.status(401).json({ error: 'Google Drive authorization expired.' });
          }
        }
      }

      const repoFolderIds = new Set<string>(visitedFolders);
      if (rootFolder?.id) repoFolderIds.add(rootFolder.id);
      for (const fId of extraFolderIds) repoFolderIds.add(fId);

      // Verify tracked Drive file IDs not found in the scanned folders to confirm deletion/trash/removal
      const deletedDriveFileIds: string[] = [];
      const missingTrackedIds = trackedDriveFileIds.filter((id) => !seenFiles.has(id));
      const CONCURRENCY = 12;

      type FolderCheckState = { trashed: boolean; inRepo: boolean; reachedRootCleanly: boolean };
      const folderCheckCache = new Map<string, FolderCheckState>();

      const inspectFolderAncestors = async (parentId: string, depth = 0): Promise<FolderCheckState> => {
        if (!parentId || !SAFE_ID_REGEX.test(parentId)) {
          return { trashed: false, inRepo: false, reachedRootCleanly: true };
        }
        if (depth > 12) {
          return { trashed: false, inRepo: false, reachedRootCleanly: false };
        }
        const cached = folderCheckCache.get(parentId);
        if (cached) return cached;

        try {
          const pRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(parentId)}?supportsAllDrives=true&fields=id,trashed,explicitlyTrashed,parents`,
            { headers: { Authorization: `Bearer ${driveToken}` } }
          );
          if (pRes.status === 404) {
            const resState: FolderCheckState = { trashed: true, inRepo: false, reachedRootCleanly: true };
            folderCheckCache.set(parentId, resState);
            return resState;
          }
          if (!pRes.ok) {
            const resState: FolderCheckState = { trashed: false, inRepo: repoFolderIds.has(parentId), reachedRootCleanly: false };
            folderCheckCache.set(parentId, resState);
            return resState;
          }
          const pMeta = (await pRes.json()) as {
            trashed?: boolean;
            explicitlyTrashed?: boolean;
            parents?: string[];
          };
          if (pMeta.trashed || pMeta.explicitlyTrashed) {
            const resState: FolderCheckState = { trashed: true, inRepo: false, reachedRootCleanly: true };
            folderCheckCache.set(parentId, resState);
            return resState;
          }
          const selfInRepo = repoFolderIds.has(parentId);
          const nextParent = pMeta.parents?.[0];
          if (!nextParent) {
            const resState: FolderCheckState = { trashed: false, inRepo: selfInRepo, reachedRootCleanly: true };
            folderCheckCache.set(parentId, resState);
            return resState;
          }
          const upper = await inspectFolderAncestors(nextParent, depth + 1);
          const resState: FolderCheckState = {
            trashed: upper.trashed,
            inRepo: selfInRepo || upper.inRepo,
            reachedRootCleanly: upper.reachedRootCleanly,
          };
          folderCheckCache.set(parentId, resState);
          return resState;
        } catch {
          return { trashed: false, inRepo: repoFolderIds.has(parentId), reachedRootCleanly: false };
        }
      };

      for (let i = 0; i < missingTrackedIds.length; i += CONCURRENCY) {
        const batch = missingTrackedIds.slice(i, i + CONCURRENCY);
        const results = await Promise.all(
          batch.map(async (fileId) => {
            try {
              const checkRes = await fetch(
                `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,name,mimeType,size,parents,webViewLink,createdTime,modifiedTime,trashed,explicitlyTrashed,owners(emailAddress)`,
                { headers: { Authorization: `Bearer ${driveToken}` } }
              );
              if (checkRes.status === 401) {
                return { fileId, status: 'unauthorized' as const };
              }
              if (checkRes.status === 404) {
                return { fileId, status: 'deleted' as const };
              }
              if (checkRes.status === 403) {
                if (await isNonTransientDrive403(checkRes)) {
                  return { fileId, status: 'deleted' as const };
                }
                return { fileId, status: 'unknown' as const };
              }
              if (!checkRes.ok) {
                return { fileId, status: 'unknown' as const };
              }
              const meta = (await checkRes.json()) as DriveListItem & {
                trashed?: boolean;
                explicitlyTrashed?: boolean;
              };
              if (meta.trashed || meta.explicitlyTrashed) {
                return { fileId, status: 'deleted' as const };
              }
              const firstParent = meta.parents?.[0];
              if (!firstParent) {
                return { fileId, status: 'deleted' as const };
              }
              const ancestorState = await inspectFolderAncestors(firstParent);
              if (ancestorState.trashed) {
                return { fileId, status: 'deleted' as const };
              }
              if (!verifyOnly && !scanTruncated && repoFolderIds.size > 0 && ancestorState.reachedRootCleanly && !ancestorState.inRepo) {
                return { fileId, status: 'deleted' as const };
              }
              return { fileId, status: 'alive' as const, meta };
            } catch {
              return { fileId, status: 'unknown' as const };
            }
          })
        );

        if (results.some((r) => r.status === 'unauthorized')) {
          return res.status(401).json({ error: 'Google Drive authorization expired.' });
        }

        for (const r of results) {
          if (r.status === 'deleted') {
            deletedDriveFileIds.push(r.fileId);
          } else if (r.status === 'alive' && r.meta && !seenFiles.has(r.fileId)) {
            seenFiles.set(r.fileId, {
              driveFileId: r.meta.id || r.fileId,
              name: r.meta.name || 'document',
              mimeType: r.meta.mimeType || 'application/octet-stream',
              sizeBytes: Number(r.meta.size) || 0,
              folderId: (r.meta.parents && r.meta.parents[0]) || '',
              folderPath: [],
              webViewLink: r.meta.webViewLink || `https://drive.google.com/file/d/${r.fileId}/view`,
              createdTime: r.meta.createdTime || '',
              modifiedTime: r.meta.modifiedTime || '',
              ownerEmail: (r.meta.owners?.[0]?.emailAddress || '').toLowerCase(),
            });
          }
        }
      }

      const hasReadonlyScope = await scopeCheckPromise;

      return res.json({
        rootFolder,
        folderCount: visitedFolders.size,
        files: Array.from(seenFiles.values()),
        deletedDriveFileIds,
        hasReadonlyScope,
        syncedAt: new Date().toISOString(),
      });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Drive sync failed.' });
    }
  });

  // Multer and JSON parse error handler
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: `Upload error: ${err.message}` });
    }
    if (err instanceof SyntaxError && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON request payload.' });
    }
    return next(err);
  });

  // Vite dev middleware or production static assets
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(ROOT_DIR, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
