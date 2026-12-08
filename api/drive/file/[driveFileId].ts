import {
  SAFE_ID_REGEX,
  sendJson,
  verifyFirebaseCaller,
  type VercelRequest,
  type VercelResponse,
} from '../../_adminAuth.js';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'DELETE') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const caller = await verifyFirebaseCaller(req);
  if (!caller) {
    sendJson(res, 401, { error: 'Sign in required.' });
    return;
  }

  const hdr = req.headers['x-drive-token'];
  const driveToken = typeof hdr === 'string' && hdr.trim() ? hdr.trim() : null;
  if (!driveToken) {
    sendJson(res, 401, { error: 'Drive token required.' });
    return;
  }

  const rawId = req.query?.driveFileId;
  const driveFileId = typeof rawId === 'string' ? rawId : Array.isArray(rawId) ? rawId[0] : '';
  if (!SAFE_ID_REGEX.test(driveFileId)) {
    sendJson(res, 400, { error: 'Invalid Drive file ID.' });
    return;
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
      sendJson(res, driveRes.status, { error: 'Failed to delete file in Google Drive.' });
      return;
    }
    sendJson(res, 200, { ok: true });
  } catch (err: unknown) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Drive delete failed.' });
  }
}
