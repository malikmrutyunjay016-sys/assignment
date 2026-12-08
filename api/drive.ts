import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  BOOTSTRAPPED_ADMIN_EMAILS,
  confinePath,
  escapeDriveQuery,
  getAdminBearer,
  getDriveToken,
  getServerDriveAccessToken,
  isServerDriveConfigured,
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
  callerEmail: string,
  usingServerToken: boolean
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
  const rawExistingDriveFileId =
    typeof body.existingDriveFileId === 'string' ? body.existingDriveFileId.trim() : '';
  // Only allow in-place overwrite of an existing Drive file when caller is an authenticated Firebase user
  const existingDriveFileId = usingServerToken && !callerUid ? '' : rawExistingDriveFileId;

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
  const rawPdfBase64 = typeof body.pdfBase64 === 'string' ? body.pdfBase64.trim() : '';

  let pdfBytes: Buffer;
  if (fs.existsSync(pdfPath) && fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as VaultMetadata;
    const canUpload =
      (usingServerToken && meta.ownerUid === 'student_portal') ||
      (callerUid && meta.ownerUid === callerUid) ||
      BOOTSTRAPPED_ADMIN_EMAILS.has(callerEmail);
    if (!canUpload) {
      sendJson(res, 403, { error: 'Permission denied to upload this document.' });
      return;
    }
    pdfBytes = fs.readFileSync(pdfPath);
  } else if (rawPdfBase64) {
    // Stateless serverless fallback: Vercel functions do not share /tmp across endpoints or cold starts
    pdfBytes = Buffer.from(rawPdfBase64, 'base64');
    const isPdfMagic = pdfBytes.length >= 5 && pdfBytes.subarray(0, 1024).includes(Buffer.from('%PDF-'));
    if (!isPdfMagic) {
      sendJson(res, 400, { error: 'Uploaded staged file is not a valid PDF document.' });
      return;
    }
  } else {
    sendJson(res, 404, {
      error: 'Compressed PDF not found in staging vault. Please re-upload the PDF file and try again.',
    });
    return;
  }

  if (pdfBytes.length > 716_800) {
    sendJson(res, 422, { error: 'File exceeds 700 KB limit.' });
    return;
  }

  // Resolve target parent folder ID to prevent duplicate filenames in the same folder
  let checkParentId = folderId;
  if (!checkParentId && existingDriveFileId) {
    const parentRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existingDriveFileId)}?fields=parents`,
      { headers: { Authorization: `Bearer ${driveToken}` } }
    );
    if (parentRes.status === 401) {
      sendJson(res, 401, { error: 'Google Drive authorization expired.' });
      return;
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
      sendJson(res, 401, { error: 'Google Drive authorization expired.' });
      return;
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
      sendJson(res, 409, {
        error: 'file already exist',
        code: 'FILE_ALREADY_EXISTS',
        existingFileId: conflict.id,
        existingFileName: conflict.name,
      });
      return;
    }
    dupPageToken = dupJson.nextPageToken || '';
    dupPages += 1;
  } while (dupPageToken && dupPages < 5);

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
        body: new Uint8Array(pdfBytes),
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

interface DriveListItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  parents?: string[];
  webViewLink?: string;
  createdTime?: string;
  modifiedTime?: string;
  owners?: Array<{ emailAddress?: string; displayName?: string }>;
}

interface SyncedDriveFileItem {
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

async function checkDriveReadonlyScope(driveToken: string): Promise<boolean | undefined> {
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
}

async function listDriveChildrenBatch(
  driveToken: string,
  parentIds: string[]
): Promise<DriveListItem[]> {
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
}

async function isNonTransientDrive403(res: Response): Promise<boolean> {
  try {
    const body = (await res.json()) as {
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
}

async function handleSyncFiles(req: VercelRequest, res: VercelResponse, driveToken: string): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const body = await readJsonBody(req);
  const verifyOnly = body.verifyOnly === true;
  const requestedRootId = typeof body.rootFolderId === 'string' ? body.rootFolderId.trim() : '';
  const requestedRootName =
    typeof body.rootFolderName === 'string' && body.rootFolderName.trim()
      ? body.rootFolderName.trim().slice(0, 120)
      : 'Maths PCB Academic Repository';
  const extraFolderIds = Array.isArray(body.folderIds)
    ? body.folderIds
        .filter((id): id is string => typeof id === 'string' && SAFE_ID_REGEX.test(id.trim()))
        .map((id) => id.trim())
        .slice(0, 150)
    : [];
  const trackedDriveFileIds = Array.isArray(body.trackedDriveFileIds)
    ? Array.from(
        new Set(
          body.trackedDriveFileIds
            .filter((id): id is string => typeof id === 'string' && SAFE_ID_REGEX.test(id.trim()))
            .map((id) => id.trim())
        )
      ).slice(0, 500)
    : [];

  if (requestedRootId && !SAFE_ID_REGEX.test(requestedRootId)) {
    sendJson(res, 400, { error: 'Invalid root folder ID.' });
    return;
  }

  const scopeCheckPromise = verifyOnly ? Promise.resolve(undefined) : checkDriveReadonlyScope(driveToken);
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
        sendJson(res, 401, { error: 'Google Drive authorization expired.' });
        return;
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
        sendJson(res, searchRes.status, { error: `Drive folder lookup failed: ${errText}` });
        return;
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
  const seenFiles = new Map<string, SyncedDriveFileItem>();

  const MAX_FOLDERS = 250;
  const MAX_DEPTH = 8;
  const MAX_FILES = 600;
  const OR_BATCH_SIZE = 15;
  const PARALLEL_BATCHES = 4;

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
              const items = await listDriveChildrenBatch(
                driveToken,
                chunk.map((n) => n.id)
              );
              return { unauthorized: false, items };
            } catch (err: unknown) {
              const status = (err as { status?: number })?.status;
              if (status === 401) {
                return { unauthorized: true, items: [] as DriveListItem[] };
              }
              // Fall back to concurrent single-folder listings if an OR batch fails
              const fallbackItems: DriveListItem[] = [];
              let saw401 = false;
              await Promise.all(
                chunk.map(async (node) => {
                  try {
                    const single = await listDriveChildrenBatch(driveToken, [node.id]);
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
    // 1. Scan root folder tree first so nested extraFolderIds are discovered with full folderPath in minimal batched calls
    if (rootFolder) {
      const ok = await crawlFromSeeds([{ id: rootFolder.id, path: [], depth: 0 }]);
      if (!ok) {
        sendJson(res, 401, { error: 'Google Drive authorization expired.' });
        return;
      }
    }
    // 2. Scan only extraFolderIds that were NOT already reached under rootFolder
    const unvisitedExtras = extraFolderIds.filter((fId) => !visitedFolders.has(fId));
    if (unvisitedExtras.length > 0 && visitedFolders.size < MAX_FOLDERS && seenFiles.size < MAX_FILES) {
      const ok = await crawlFromSeeds(unvisitedExtras.map((id) => ({ id, path: [], depth: 0 })));
      if (!ok) {
        sendJson(res, 401, { error: 'Google Drive authorization expired.' });
        return;
      }
    }
  }

  const repoFolderIds = new Set<string>(visitedFolders);
  if (rootFolder?.id) repoFolderIds.add(rootFolder.id);
  for (const fId of extraFolderIds) repoFolderIds.add(fId);

  // Verify any tracked Firestore Drive file IDs not seen in the scanned folders:
  // confirm whether the file, any ancestor folder, or its location in the repository was deleted/trashed/removed.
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
      sendJson(res, 401, { error: 'Google Drive authorization expired.' });
      return;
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

  sendJson(res, 200, {
    rootFolder,
    folderCount: visitedFolders.size,
    files: Array.from(seenFiles.values()),
    deletedDriveFileIds,
    hasReadonlyScope,
    syncedAt: new Date().toISOString(),
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const segments = resolveDriveSegments(req);
    const [action, param] = segments;

    if (action === 'status') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed.' });
        return;
      }
      sendJson(res, 200, { serverDriveConfigured: isServerDriveConfigured() });
      return;
    }

    const caller = await verifyFirebaseCaller(req);
    const adminSession = getAdminBearer(req);
    const clientDriveToken = getDriveToken(req);

    // For additive upload endpoints, allow central server Drive credentials when client Drive token is absent
    if (action === 'ensure-folder' || action === 'upload-staged') {
      let effectiveDriveToken = caller && clientDriveToken ? clientDriveToken : '';
      let usingServerToken = false;

      if (!effectiveDriveToken && isServerDriveConfigured()) {
        const serverToken = await getServerDriveAccessToken();
        if (serverToken) {
          effectiveDriveToken = serverToken;
          usingServerToken = true;
        }
      }

      if (!effectiveDriveToken) {
        sendJson(res, 401, {
          error:
            'Google Drive is not configured on this server yet. Set server-side Google Drive credentials in deployment environment variables.',
          code: 'DRIVE_AUTH_REQUIRED',
        });
        return;
      }

      if (action === 'ensure-folder') {
        await handleEnsureFolder(req, res, effectiveDriveToken);
        return;
      }

      await handleUploadStaged(
        req,
        res,
        effectiveDriveToken,
        caller?.uid || (adminSession ? `admin:${adminSession.sub}` : ''),
        (caller?.email || (adminSession ? adminSession.sub : '')).toLowerCase(),
        usingServerToken
      );
      return;
    }

    // Privileged Drive endpoints (sync, download, delete): allow verified Firebase caller + client Drive token,
    // OR verified Admin session + server-side Central Drive credentials (no Google Drive sign-in popup needed)
    let privilegedDriveToken = caller && clientDriveToken ? clientDriveToken : '';
    if (!privilegedDriveToken && (adminSession || (caller && BOOTSTRAPPED_ADMIN_EMAILS.has(caller.email.toLowerCase()))) && isServerDriveConfigured()) {
      privilegedDriveToken = (await getServerDriveAccessToken()) || '';
    }

    if (!caller && !adminSession) {
      sendJson(res, 401, { error: 'Admin authentication required.' });
      return;
    }

    if (!privilegedDriveToken) {
      sendJson(res, 401, {
        error: 'Google Drive credentials are not active on this server.',
        code: 'DRIVE_AUTH_REQUIRED',
      });
      return;
    }

    if (action === 'sync-files') {
      await handleSyncFiles(req, res, privilegedDriveToken);
      return;
    }
    if (action === 'download' && param) {
      await handleDownload(req, res, privilegedDriveToken, param);
      return;
    }
    if (action === 'file' && param) {
      await handleDeleteFile(req, res, privilegedDriveToken, param);
      return;
    }

    sendJson(res, 404, { error: 'Unknown Google Drive API endpoint.' });
  } catch (err: unknown) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Google Drive request failed.' });
  }
}
