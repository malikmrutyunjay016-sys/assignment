import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  BOOTSTRAPPED_ADMIN_EMAILS,
  confinePath,
  escapeDriveQuery,
  getDriveToken,
  readJsonBody,
  SAFE_ID_REGEX,
  sanitizeFilename,
  sendJson,
  VAULT_DIR,
  verifyFirebaseCaller,
  type VaultMetadata,
  type VercelRequest,
  type VercelResponse,
} from '../lib/adminAuth.js';

function resolveDriveSegments(req: VercelRequest): string[] {
  const rawQueryPath = req.query?.path;
  if (typeof rawQueryPath === 'string' && rawQueryPath.trim()) {
    return rawQueryPath
      .split('/')
      .map((s) => decodeURIComponent(s).trim())
      .filter(Boolean);
  }
  if (Array.isArray(rawQueryPath) && rawQueryPath.length > 0) {
    return rawQueryPath
      .flatMap((part) => part.split('/'))
      .map((s) => decodeURIComponent(s).trim())
      .filter(Boolean);
  }
  if (typeof req.url === 'string') {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const match = pathname.match(/^\/api\/drive\/(.+)$/i);
    if (match && match[1]) {
      return match[1]
        .split('/')
        .map((s) => decodeURIComponent(s).trim())
        .filter(Boolean);
    }
  }
  return [];
}

async function handleEnsureFolder(req: VercelRequest, res: VercelResponse, driveToken: string): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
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
}

async function handleUploadStaged(
  req: VercelRequest,
  res: VercelResponse,
  driveToken: string,
  callerUid: string,
  callerEmail: string
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const body = await readJsonBody(req);
  const stagedFileId = typeof body.stagedFileId === 'string' ? body.stagedFileId.trim() : '';
  const folderId = typeof body.folderId === 'string' ? body.folderId.trim() : '';
  const targetFileName = sanitizeFilename(
    typeof body.targetFileName === 'string' ? body.targetFileName : 'submission.pdf'
  );
  const studentEmail = typeof body.studentEmail === 'string' ? body.studentEmail.trim().toLowerCase() : '';
  const existingDriveFileId =
    typeof body.existingDriveFileId === 'string' ? body.existingDriveFileId.trim() : '';

  if (!SAFE_ID_REGEX.test(stagedFileId)) {
    sendJson(res, 400, { error: 'Invalid staged file ID.' });
    return;
  }
  if (folderId && !SAFE_ID_REGEX.test(folderId)) {
    sendJson(res, 400, { error: 'Invalid Drive folder ID.' });
    return;
  }
  if (existingDriveFileId && !SAFE_ID_REGEX.test(existingDriveFileId)) {
    sendJson(res, 400, { error: 'Invalid existing Drive file ID.' });
    return;
  }

  const pdfPath = confinePath(VAULT_DIR, `${stagedFileId}.pdf`);
  const metaPath = confinePath(VAULT_DIR, `${stagedFileId}.meta.json`);
  if (!fs.existsSync(pdfPath) || !fs.existsSync(metaPath)) {
    sendJson(res, 404, { error: 'Compressed PDF not found in staging vault.' });
    return;
  }

  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as VaultMetadata;
  const canUpload = meta.ownerUid === callerUid || BOOTSTRAPPED_ADMIN_EMAILS.has(callerEmail);
  if (!canUpload) {
    sendJson(res, 403, { error: 'Permission denied to upload this document.' });
    return;
  }

  const pdfBytes = fs.readFileSync(pdfPath);
  if (pdfBytes.length > 716_800) {
    sendJson(res, 422, { error: 'File exceeds 700 KB limit.' });
    return;
  }

  let fileResult: { id: string; name: string; webViewLink?: string };

  if (existingDriveFileId) {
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
        body: pdfBytes,
      }
    );

    if (!updateMetaRes.ok || !updateMediaRes.ok) {
      const errText = await updateMediaRes.text();
      sendJson(res, updateMediaRes.status, { error: `Drive update failed: ${errText}` });
      return;
    }
    fileResult = (await updateMediaRes.json()) as { id: string; name: string; webViewLink?: string };
  } else {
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
      sendJson(res, uploadRes.status, { error: `Drive upload failed: ${errText}` });
      return;
    }

    fileResult = (await uploadRes.json()) as { id: string; name: string; webViewLink?: string };
  }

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

  sendJson(res, 200, {
    driveFileId: fileResult.id,
    driveWebViewLink: fileResult.webViewLink || `https://drive.google.com/file/d/${fileResult.id}/view`,
  });
}

async function handleDownload(
  req: VercelRequest,
  res: VercelResponse,
  driveToken: string,
  driveFileId: string
): Promise<void> {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }
  if (!SAFE_ID_REGEX.test(driveFileId)) {
    sendJson(res, 400, { error: 'Invalid Drive file ID.' });
    return;
  }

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
  res.setHeader('Cache-Control', 'no-store');
  res.end(Buffer.from(arrayBuf));
}

async function handleDeleteFile(
  req: VercelRequest,
  res: VercelResponse,
  driveToken: string,
  driveFileId: string
): Promise<void> {
  if (req.method !== 'DELETE') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }
  if (!SAFE_ID_REGEX.test(driveFileId)) {
    sendJson(res, 400, { error: 'Invalid Drive file ID.' });
    return;
  }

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
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const caller = await verifyFirebaseCaller(req);
    if (!caller) {
      sendJson(res, 401, { error: 'Sign in with Google first.' });
      return;
    }

    const driveToken = getDriveToken(req);
    if (!driveToken) {
      sendJson(res, 401, { error: 'Google Drive authorization token missing.' });
      return;
    }

    const segments = resolveDriveSegments(req);
    const [action, param] = segments;

    if (action === 'ensure-folder') {
      await handleEnsureFolder(req, res, driveToken);
      return;
    }
    if (action === 'upload-staged') {
      await handleUploadStaged(req, res, driveToken, caller.uid, (caller.email || '').toLowerCase());
      return;
    }
    if (action === 'download' && param) {
      await handleDownload(req, res, driveToken, param);
      return;
    }
    if (action === 'file' && param) {
      await handleDeleteFile(req, res, driveToken, param);
      return;
    }

    sendJson(res, 404, { error: 'Unknown Google Drive API endpoint.' });
  } catch (err: unknown) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Google Drive request failed.' });
  }
}
