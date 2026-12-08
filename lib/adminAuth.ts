import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT } from 'jose';

export interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  email_verified: true;
}

export interface VercelRequest extends IncomingMessage {
  body?: unknown;
  query?: Record<string, string | string[] | undefined>;
}

export interface VercelResponse extends ServerResponse {
  status?: (code: number) => VercelResponse;
  json?: (body: unknown) => void;
}

export const BOOTSTRAPPED_ADMIN_EMAILS = new Set([
  'malikmrutyunjay016@gmail.com',
  'assignmentmathspcb@gmail.com',
]);

export const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
export const MAX_PDF_BYTES = 700_000;
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export const DATA_DIR = path.resolve(os.tmpdir(), 'mathspcb-portal-data');
export const VAULT_DIR = path.resolve(DATA_DIR, 'vault');

export interface VaultMetadata {
  stagedFileId: string;
  vaultSecret: string;
  ownerUid: string;
  ownerEmail: string;
  fileName: string;
  originalSizeBytes: number;
  compressedSizeBytes: number;
  wasCompressed: boolean;
  profile: string;
  createdAt: string;
}

export interface AdminTokenPayload {
  sub: string;
  role: 'admin';
  iat: number;
  exp: number;
}

export interface FirebaseAuthVerificationResult {
  decoded: VerifiedFirebaseUser | null;
  error?: string;
}

export function confinePath(baseDir: string, fileName: string): string {
  const safeBase = path.resolve(baseDir);
  const resolved = path.resolve(safeBase, fileName);
  if (!resolved.startsWith(safeBase + path.sep)) {
    throw new Error('Invalid file path');
  }
  return resolved;
}

export function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._\-\s]/g, '_').trim();
  const safe = base || 'document.pdf';
  return safe.toLowerCase().endsWith('.pdf') ? safe : `${safe}.pdf`;
}

export function getDriveToken(req: VercelRequest): string | null {
  const hdr = req.headers['x-drive-token'];
  if (typeof hdr !== 'string' || !hdr.trim()) return null;
  return hdr.trim();
}

const DEFAULT_FIREBASE_PROJECT_ID = 'gen-lang-client-0743522657';
const FIREBASE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);

function resolveFirebaseProjectId(): string {
  const envProject = (process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || '').trim();
  if (envProject && envProject !== 'remixed-project-id') {
    return envProject;
  }

  const candidatePaths: string[] = [path.resolve(process.cwd(), 'firebase-applet-config.json')];
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    candidatePaths.push(path.resolve(currentDir, '..', 'firebase-applet-config.json'));
  } catch {
    // Ignore import.meta.url resolution errors in non-file runtimes
  }

  for (const configPath of candidatePaths) {
    try {
      if (fs.existsSync(configPath)) {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { projectId?: unknown };
        if (typeof cfg?.projectId === 'string' && cfg.projectId.trim() && cfg.projectId !== 'remixed-project-id') {
          return cfg.projectId.trim();
        }
      }
    } catch {
      // Try next candidate path
    }
  }

  return DEFAULT_FIREBASE_PROJECT_ID;
}

let cachedFirebaseProjectId: string | undefined;

function getFirebaseProjectId(): string {
  if (cachedFirebaseProjectId === undefined) {
    cachedFirebaseProjectId = resolveFirebaseProjectId();
  }
  return cachedFirebaseProjectId;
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

export function getEnvAdminConfig(): { adminId: string; passcode: string; rawPasscode: string } | null {
  const rawEnvPass = (process.env.ADMIN_PASSCODE || process.env.ADMIN_PASSWORD || '').trim();
  const passcode = stripMatchingQuotes(rawEnvPass);
  if (!passcode) return null;
  const rawEnvId = (process.env.ADMIN_ID || 'admin').trim();
  const adminId = stripMatchingQuotes(rawEnvId) || 'admin';
  return { adminId, passcode, rawPasscode: rawEnvPass };
}

export function getEnvSetupKeyword(): string | null {
  const raw = (process.env.ADMIN_SETUP_KEYWORD || '').trim();
  const cleaned = stripMatchingQuotes(raw);
  return cleaned || null;
}

const FALLBACK_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

function getSessionSecret(): string {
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
  return FALLBACK_SESSION_SECRET;
}

export function sendJson(res: VercelResponse, statusCode: number, payload: unknown): void {
  if (res.writableEnded) return;
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

export async function readJsonBody(req: VercelRequest): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body as Record<string, unknown>;
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      const parsed = JSON.parse(req.body);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function safeCompareStrings(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a).digest();
  const digestB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export function hashPassword(password: string, saltHex?: string): { salt: string; hash: string } {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash: derived };
}

export function signAdminToken(adminId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: AdminTokenPayload = {
    sub: adminId,
    role: 'admin',
    iat: now,
    exp: now + 8 * 60 * 60,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyAdminToken(token: string): AdminTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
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

export async function verifyFirebaseCallerDetailed(
  req: VercelRequest
): Promise<FirebaseAuthVerificationResult> {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return { decoded: null, error: 'Missing Authorization Bearer token.' };
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return { decoded: null, error: 'Empty Authorization Bearer token.' };
  }
  const projectId = getFirebaseProjectId();
  if (!projectId) {
    return {
      decoded: null,
      error: 'Firebase project ID is not configured on this server.',
    };
  }
  try {
    const { payload } = await jwtVerify(token, FIREBASE_JWKS, {
      algorithms: ['RS256'],
      issuer: `https://securetoken.google.com/${projectId}`,
      audience: projectId,
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const uid = typeof payload.sub === 'string' ? payload.sub.trim() : '';
    const email = typeof payload.email === 'string' ? payload.email.trim() : '';
    const emailVerified = payload.email_verified === true;
    const authTime = typeof payload.auth_time === 'number' ? payload.auth_time : 0;

    if (!uid) {
      return { decoded: null, error: 'Invalid Firebase user identifier in token.' };
    }
    if (authTime && authTime > nowSec + 300) {
      return { decoded: null, error: 'Firebase token auth_time is invalid.' };
    }
    if (!emailVerified || !email) {
      return { decoded: null, error: 'Google account email must be verified.' };
    }
    return {
      decoded: {
        uid,
        email,
        email_verified: true,
      },
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Invalid or expired Firebase ID token.';
    return { decoded: null, error: message };
  }
}

export async function verifyFirebaseCaller(req: VercelRequest): Promise<VerifiedFirebaseUser | null> {
  const { decoded } = await verifyFirebaseCallerDetailed(req);
  return decoded;
}

export function getAdminBearer(req: VercelRequest): AdminTokenPayload | null {
  const header = req.headers['x-admin-authorization'] || req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return verifyAdminToken(header.slice(7).trim());
}

export function escapeDriveQuery(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// ============================================
// SERVER-SIDE CENTRAL GOOGLE DRIVE CREDENTIALS
// ============================================
interface ParsedServiceAccount {
  clientEmail: string;
  privateKey: string;
}

let cachedServerDriveToken: string | null = null;
let cachedServerDriveTokenExpiresAt = 0;

function getServerDriveOAuthConfig(): {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
} | null {
  const clientId = stripMatchingQuotes((process.env.GOOGLE_DRIVE_CLIENT_ID || '').trim());
  const clientSecret = stripMatchingQuotes((process.env.GOOGLE_DRIVE_CLIENT_SECRET || '').trim());
  const refreshToken = stripMatchingQuotes((process.env.GOOGLE_DRIVE_REFRESH_TOKEN || '').trim());
  if (!clientId || !clientSecret || !refreshToken) return null;
  return { clientId, clientSecret, refreshToken };
}

function getServerServiceAccountConfig(): ParsedServiceAccount | null {
  const rawJson = (process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as { client_email?: string; private_key?: string };
      const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
      const privateKey =
        typeof parsed.private_key === 'string' ? parsed.private_key.replace(/\\n/g, '\n').trim() : '';
      if (clientEmail && privateKey) {
        return { clientEmail, privateKey };
      }
    } catch {
      // ignore malformed JSON
    }
  }
  const clientEmail = stripMatchingQuotes((process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim());
  const rawKey = stripMatchingQuotes((process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY || '').trim());
  const privateKey = rawKey.replace(/\\n/g, '\n').trim();
  if (clientEmail && privateKey) {
    return { clientEmail, privateKey };
  }
  return null;
}

export function isServerDriveConfigured(): boolean {
  return Boolean(getServerDriveOAuthConfig() || getServerServiceAccountConfig());
}

export async function getServerDriveAccessToken(): Promise<string | null> {
  if (cachedServerDriveToken && Date.now() < cachedServerDriveTokenExpiresAt - 60_000) {
    return cachedServerDriveToken;
  }

  const oauthCfg = getServerDriveOAuthConfig();
  if (oauthCfg) {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: oauthCfg.clientId,
      client_secret: oauthCfg.clientSecret,
      refresh_token: oauthCfg.refreshToken,
    });
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      return null;
    }
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) return null;
    cachedServerDriveToken = json.access_token;
    cachedServerDriveTokenExpiresAt = Date.now() + (Number(json.expires_in) || 3500) * 1000;
    return cachedServerDriveToken;
  }

  const saCfg = getServerServiceAccountConfig();
  if (saCfg) {
    const key = await importPKCS8(saCfg.privateKey, 'RS256');
    const nowSec = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({
      scope: 'https://www.googleapis.com/auth/drive',
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(saCfg.clientEmail)
      .setSubject(saCfg.clientEmail)
      .setAudience('https://oauth2.googleapis.com/token')
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 3600)
      .sign(key);

    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      return null;
    }
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) return null;
    cachedServerDriveToken = json.access_token;
    cachedServerDriveTokenExpiresAt = Date.now() + (Number(json.expires_in) || 3500) * 1000;
    return cachedServerDriveToken;
  }

  return null;
}

