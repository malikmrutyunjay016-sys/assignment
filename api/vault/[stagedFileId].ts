import fs from 'node:fs';
import {
  BOOTSTRAPPED_ADMIN_EMAILS,
  confinePath,
  getAdminBearer,
  SAFE_ID_REGEX,
  safeCompareStrings,
  sanitizeFilename,
  sendJson,
  VAULT_DIR,
  verifyFirebaseCaller,
  type VaultMetadata,
  type VercelRequest,
  type VercelResponse,
} from '../../lib/adminAuth.js';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'DELETE') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const rawId = req.query?.stagedFileId;
  const stagedFileId = typeof rawId === 'string' ? rawId : Array.isArray(rawId) ? rawId[0] : '';
  if (!SAFE_ID_REGEX.test(stagedFileId)) {
    sendJson(res, 400, { error: 'Invalid file identifier.' });
    return;
  }

  const adminSession = getAdminBearer(req);
  const caller = await verifyFirebaseCaller(req);
  const vaultTokenHeader = req.headers['x-vault-token'];
  const vaultToken = typeof vaultTokenHeader === 'string' ? vaultTokenHeader.trim() : '';

  if (!adminSession && !caller && !vaultToken) {
    sendJson(res, 401, { error: 'Authorization required.' });
    return;
  }

  const pdfPath = confinePath(VAULT_DIR, `${stagedFileId}.pdf`);
  const metaPath = confinePath(VAULT_DIR, `${stagedFileId}.meta.json`);

  if (req.method === 'DELETE' && !fs.existsSync(metaPath)) {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (!fs.existsSync(pdfPath) || !fs.existsSync(metaPath)) {
    sendJson(res, 404, { error: 'Staged document not found.' });
    return;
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
    sendJson(res, 403, { error: 'Permission denied.' });
    return;
  }

  if (req.method === 'DELETE') {
    if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    sendJson(res, 200, { ok: true });
    return;
  }

  const pdfBytes = fs.readFileSync(pdfPath);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(meta.fileName)}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.end(pdfBytes);
}
