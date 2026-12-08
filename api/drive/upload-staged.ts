import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  BOOTSTRAPPED_ADMIN_EMAILS,
  confinePath,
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

  const driveToken = getDriveToken(req);
  if (!driveToken) {
    sendJson(res, 401, { error: 'Google Drive authorization token missing.' });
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
  const callerEmail = (caller.email || '').toLowerCase();
  const canUpload = meta.ownerUid === caller.uid || BOOTSTRAPPED_ADMIN_EMAILS.has(callerEmail);
  if (!canUpload) {
    sendJson(res, 403, { error: 'Permission denied to upload this document.' });
    return;
  }

  const pdfBytes = fs.readFileSync(pdfPath);
  if (pdfBytes.length > 716_800) {
    sendJson(res, 422, { error: 'File exceeds 700 KB limit.' });
    return;
  }

  try {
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
  } catch (err: unknown) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Drive upload failed.' });
  }
}
