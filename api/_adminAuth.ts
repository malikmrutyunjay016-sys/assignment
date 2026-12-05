import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';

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

const ADMIN_AUTH_FILE = path.resolve(os.tmpdir(), 'mathspcb-portal-data', 'admin-auth.json');
const ADMIN_USERS_FILE = path.resolve(os.tmpdir(), 'mathspcb-portal-data', 'admin-users.json');

export interface StoredAdminAuth {
  adminId: string;
  salt: string;
  hash: string;
  createdAt: string;
}

export interface AdminTokenPayload {
  sub: string;
  role: 'admin';
  iat: number;
  exp: number;
}

function resolveFirebaseProjectId(): string {
  if (process.env.FIREBASE_PROJECT_ID?.trim()) {
    return process.env.FIREBASE_PROJECT_ID.trim();
  }
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (cfg?.projectId && cfg.projectId !== 'remixed-project-id') {
        return String(cfg.projectId);
      }
    } catch {
      // Ignore parse error
    }
  }
  return '';
}

const firebaseProjectId = resolveFirebaseProjectId();
const adminApp = firebaseProjectId
  ? getApps().length
    ? getApp()
    : initializeApp({ projectId: firebaseProjectId })
  : null;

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
  return FALLBACK_SESSION_SECRET;
}

export function sendJson(res: VercelResponse, statusCode: number, payload: unknown): void {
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

export function readStoredAdminAuth(): StoredAdminAuth | null {
  if (!fs.existsSync(ADMIN_AUTH_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(ADMIN_AUTH_FILE, 'utf8')) as StoredAdminAuth;
  } catch {
    return null;
  }
}

export function writeStoredAdminAuth(record: StoredAdminAuth): void {
  fs.mkdirSync(path.dirname(ADMIN_AUTH_FILE), { recursive: true });
  fs.writeFileSync(ADMIN_AUTH_FILE, JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 });
}

export function readRegisteredAdmins(): StoredAdminAuth[] {
  if (!fs.existsSync(ADMIN_USERS_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(ADMIN_USERS_FILE, 'utf8'));
    return Array.isArray(parsed) ? (parsed as StoredAdminAuth[]) : [];
  } catch {
    return [];
  }
}

export function saveRegisteredAdmins(users: StoredAdminAuth[]): void {
  fs.mkdirSync(path.dirname(ADMIN_USERS_FILE), { recursive: true });
  fs.writeFileSync(ADMIN_USERS_FILE, JSON.stringify(users, null, 2), { mode: 0o600 });
}

export async function verifyFirebaseCaller(req: VercelRequest): Promise<DecodedIdToken | null> {
  if (!adminApp) return null;
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const decoded = await getAuth(adminApp).verifyIdToken(token);
    if (!decoded.email_verified || !decoded.email) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function getAdminBearer(req: VercelRequest): AdminTokenPayload | null {
  const header = req.headers['x-admin-authorization'] || req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return verifyAdminToken(header.slice(7).trim());
}

export function escapeDriveQuery(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}
