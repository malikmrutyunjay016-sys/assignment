import {
  SAFE_ID_REGEX,
  sendJson,
  verifyFirebaseCaller,
  type VercelRequest,
  type VercelResponse,
} from '../../_adminAuth.js';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'GET') {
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
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`,
      { headers: { Authorization: `Bearer ${driveToken}` } }
    );
    if (!driveRes.ok) {
      sendJson(res, driveRes.status, { error: 'Unable to retrieve file from Google Drive.' });
      return;
    }
    const arrayBuf = await driveRes.arrayBuffer();
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="submission.pdf"');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(Buffer.from(arrayBuf));
  } catch (err: unknown) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Drive retrieval failed.' });
  }
}
