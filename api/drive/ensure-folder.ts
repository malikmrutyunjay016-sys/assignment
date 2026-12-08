import {
  escapeDriveQuery,
  readJsonBody,
  SAFE_ID_REGEX,
  sendJson,
  verifyFirebaseCaller,
  type VercelRequest,
  type VercelResponse,
} from '../_adminAuth.js';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const caller = await verifyFirebaseCaller(req);
  if (!caller) {
    sendJson(res, 401, { error: 'Sign in with Google first.' });
    return;
  }

  const hdr = req.headers['x-drive-token'];
  const driveToken = typeof hdr === 'string' && hdr.trim() ? hdr.trim() : null;
  if (!driveToken) {
    sendJson(res, 401, { error: 'Google Drive authorization token missing.' });
    return;
  }

  const body = await readJsonBody(req);
  const folderName = typeof body.folderName === 'string' ? body.folderName.trim().slice(0, 120) : '';
  const parentId = typeof body.parentId === 'string' ? body.parentId.trim() : '';

  if (!folderName) {
    sendJson(res, 400, { error: 'Folder name is required.' });
    return;
  }
  if (parentId && !SAFE_ID_REGEX.test(parentId)) {
    sendJson(res, 400, { error: 'Invalid parent folder ID.' });
    return;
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
      sendJson(res, searchRes.status, { error: `Drive search failed: ${errText}` });
      return;
    }

    const searchJson = (await searchRes.json()) as { files?: Array<{ id: string; name: string; webViewLink?: string }> };
    if (searchJson.files && searchJson.files.length > 0) {
      const existingFolder = searchJson.files[0];
      sendJson(res, 200, {
        id: existingFolder.id,
        name: existingFolder.name,
        webViewLink: existingFolder.webViewLink || `https://drive.google.com/drive/folders/${existingFolder.id}`,
        created: false,
      });
      return;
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
      sendJson(res, createRes.status, { error: `Drive folder creation failed: ${errText}` });
      return;
    }

    const created = (await createRes.json()) as { id: string; name: string; webViewLink?: string };
    sendJson(res, 201, {
      id: created.id,
      name: created.name,
      webViewLink: created.webViewLink || `https://drive.google.com/drive/folders/${created.id}`,
      created: true,
    });
  } catch (err: unknown) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Drive error.' });
  }
}
