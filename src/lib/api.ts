import { clearDriveAccessToken, getDriveAccessToken, getFirebaseIdToken } from './firebase';

export interface AdminStatusResponse {
  configured: boolean;
  envManaged: boolean;
  adminIdHint: string | null;
}

export interface ProcessedPdfResponse {
  stagedFileId: string;
  vaultToken: string;
  fileName: string;
  originalSizeBytes: number;
  compressedSizeBytes: number;
  wasCompressed: boolean;
  profile: string;
}

export interface EnsureDriveFolderResponse {
  id: string;
  name: string;
  webViewLink: string;
  created: boolean;
}

export interface DriveUploadResponse {
  driveFileId: string;
  driveWebViewLink: string;
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string };
    return data?.error || fallback;
  } catch {
    return fallback;
  }
}

export async function getAdminStatus(): Promise<AdminStatusResponse> {
  const res = await fetch('/api/admin/status');
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Failed to check admin status.'));
  }
  return res.json();
}

export async function setupAdminCredentials(adminId: string, password: string): Promise<{ token: string; adminId: string }> {
  const res = await fetch('/api/admin/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ adminId, password }),
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Admin setup failed.'));
  }
  return res.json();
}

export async function loginAdmin(adminId: string, password: string): Promise<{ token: string; adminId: string }> {
  const res = await fetch('/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ adminId, password }),
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Admin login failed.'));
  }
  return res.json();
}

export async function verifyAdminTokenSession(token: string): Promise<{ authenticated: boolean; adminId: string }> {
  const res = await fetch('/api/admin/me', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error('Admin session expired.');
  }
  return res.json();
}

export async function loginAdminWithGoogle(): Promise<{ token: string; adminId: string }> {
  const idToken = await getFirebaseIdToken();
  if (!idToken) {
    throw new Error('Please sign in with Google first.');
  }
  const res = await fetch('/api/admin/google-login', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
    },
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Google admin sign-in failed.'));
  }
  return res.json();
}

export async function processPdfOnServer(file: File): Promise<ProcessedPdfResponse> {
  const idToken = await getFirebaseIdToken();
  const headers: Record<string, string> = {};
  if (idToken) headers['Authorization'] = `Bearer ${idToken}`;

  const formData = new FormData();
  formData.append('file', file);

  const res = await fetch('/api/pdfs/process', {
    method: 'POST',
    headers,
    body: formData,
  });

  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Failed to process PDF document.'));
  }
  return res.json();
}

export async function fetchVaultPdfBlobUrl(
  stagedFileId: string,
  adminToken?: string | null,
  vaultToken?: string | null
): Promise<string> {
  const idToken = await getFirebaseIdToken();
  const headers: Record<string, string> = {};
  if (idToken) headers['Authorization'] = `Bearer ${idToken}`;
  if (adminToken) headers['X-Admin-Authorization'] = `Bearer ${adminToken}`;
  if (vaultToken) headers['X-Vault-Token'] = vaultToken;

  const res = await fetch(`/api/vault/${encodeURIComponent(stagedFileId)}`, { headers });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Failed to retrieve PDF from secure vault.'));
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function deleteVaultFile(
  stagedFileId: string,
  adminToken?: string | null,
  vaultToken?: string | null
): Promise<void> {
  if (!stagedFileId) return;
  const idToken = await getFirebaseIdToken();
  const headers: Record<string, string> = {};
  if (idToken) headers['Authorization'] = `Bearer ${idToken}`;
  if (adminToken) headers['X-Admin-Authorization'] = `Bearer ${adminToken}`;
  if (vaultToken) headers['X-Vault-Token'] = vaultToken;

  await fetch(`/api/vault/${encodeURIComponent(stagedFileId)}`, {
    method: 'DELETE',
    headers,
  });
}

export async function ensureDriveFolder(
  folderName: string,
  parentId?: string
): Promise<EnsureDriveFolderResponse> {
  const idToken = await getFirebaseIdToken();
  const driveToken = getDriveAccessToken();
  if (!idToken || !driveToken) {
    throw new Error('Google Drive session required. Please sign in with Google to authorize Drive access.');
  }

  const res = await fetch('/api/drive/ensure-folder', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
      'X-Drive-Token': driveToken,
    },
    body: JSON.stringify({ folderName, parentId: parentId || '' }),
  });

  if (!res.ok) {
    if (res.status === 401) {
      clearDriveAccessToken();
      throw new Error('Your Google Drive authorization expired. Please sign in with Google again to reconnect Drive.');
    }
    throw new Error(await parseErrorMessage(res, 'Could not create or find Google Drive folder.'));
  }
  return res.json();
}

export async function uploadStagedToDrive(params: {
  stagedFileId: string;
  folderId: string;
  targetFileName: string;
  studentEmail: string;
  existingDriveFileId?: string;
}): Promise<DriveUploadResponse> {
  const idToken = await getFirebaseIdToken();
  const driveToken = getDriveAccessToken();
  if (!idToken || !driveToken) {
    throw new Error('Google Drive authorization required.');
  }

  const res = await fetch('/api/drive/upload-staged', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
      'X-Drive-Token': driveToken,
    },
    body: JSON.stringify(params),
  });

  if (!res.ok) {
    if (res.status === 401) {
      clearDriveAccessToken();
      throw new Error('Your Google Drive authorization expired. Please sign in with Google again to reconnect Drive.');
    }
    throw new Error(await parseErrorMessage(res, 'Could not upload PDF to Google Drive.'));
  }
  return res.json();
}

export async function fetchDrivePdfBlobUrl(driveFileId: string): Promise<string> {
  const idToken = await getFirebaseIdToken();
  const driveToken = getDriveAccessToken();
  if (!idToken || !driveToken) {
    throw new Error('Google Drive authorization required to stream Drive file.');
  }

  const res = await fetch(`/api/drive/download/${encodeURIComponent(driveFileId)}`, {
    headers: {
      Authorization: `Bearer ${idToken}`,
      'X-Drive-Token': driveToken,
    },
  });
  if (!res.ok) {
    if (res.status === 401) {
      clearDriveAccessToken();
      throw new Error('Your Google Drive authorization expired. Please sign in with Google again to stream Drive files.');
    }
    throw new Error(await parseErrorMessage(res, 'Failed to stream PDF from Google Drive.'));
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function deleteDriveFile(driveFileId: string): Promise<void> {
  if (!driveFileId) return;
  const idToken = await getFirebaseIdToken();
  const driveToken = getDriveAccessToken();
  if (!idToken || !driveToken) return;

  const res = await fetch(`/api/drive/file/${encodeURIComponent(driveFileId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'X-Drive-Token': driveToken,
    },
  });
  if (!res.ok) {
    if (res.status === 401) {
      clearDriveAccessToken();
      throw new Error('Your Google Drive authorization expired. Please sign in with Google again.');
    }
    throw new Error(await parseErrorMessage(res, 'Failed to delete file in Google Drive.'));
  }
}
