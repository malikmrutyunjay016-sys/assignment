import { clearDriveAccessToken, getDriveAccessToken, getFirebaseIdToken } from './firebase';

export interface AdminStatusResponse {
  configured: boolean;
  envManaged: boolean;
  keywordRegistrationEnabled?: boolean;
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
  pdfBase64?: string;
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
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

export interface DriveSyncedFile {
  driveFileId: string;
  name: string;
  mimeType?: string;
  sizeBytes: number;
  folderId: string;
  folderPath: string[];
  webViewLink: string;
  createdTime: string;
  modifiedTime: string;
  ownerEmail: string;
}

export interface DriveSyncFromDriveResponse {
  rootFolder: {
    id: string;
    name: string;
    webViewLink: string;
  } | null;
  folderCount: number;
  files: DriveSyncedFile[];
  deletedDriveFileIds: string[];
  hasReadonlyScope?: boolean;
  syncedAt: string;
}

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function parseErrorPayload(res: Response, fallback: string): Promise<{ message: string; code?: string }> {
  try {
    const data = (await res.json()) as { error?: string; code?: string };
    return { message: data?.error || fallback, code: data?.code };
  } catch {
    return { message: fallback };
  }
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  const { message } = await parseErrorPayload(res, fallback);
  return message;
}

async function parseJsonOrThrow<T>(res: Response, fallbackError: string): Promise<T> {
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new ApiError(fallbackError, res.status, 'NON_JSON_RESPONSE');
  }
  return res.json() as Promise<T>;
}

export async function getAdminStatus(): Promise<AdminStatusResponse> {
  const res = await fetch('/api/admin/status');
  if (!res.ok) {
    const { message, code } = await parseErrorPayload(res, 'Failed to check admin status.');
    throw new ApiError(message, res.status, code);
  }
  return parseJsonOrThrow<AdminStatusResponse>(
    res,
    'Admin authentication server did not respond with JSON. Ensure the backend server is running.'
  );
}

export async function setupAdminCredentials(adminId: string, password: string): Promise<{ token: string; adminId: string }> {
  const res = await fetch('/api/admin/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ adminId, password }),
  });
  if (!res.ok) {
    const { message, code } = await parseErrorPayload(res, 'Admin setup failed.');
    throw new ApiError(message, res.status, code);
  }
  return parseJsonOrThrow<{ token: string; adminId: string }>(res, 'Admin setup failed.');
}

export async function registerAdminWithKeyword(
  keyword: string,
  adminId: string,
  password: string
): Promise<{ token: string; adminId: string; persisted?: boolean; notice?: string }> {
  const res = await fetch('/api/admin/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword, adminId, password }),
  });
  if (!res.ok) {
    const { message, code } = await parseErrorPayload(res, 'Admin registration failed.');
    throw new ApiError(message, res.status, code);
  }
  return parseJsonOrThrow<{ token: string; adminId: string; persisted?: boolean; notice?: string }>(
    res,
    'Admin registration failed.'
  );
}

export async function loginAdmin(adminId: string, password: string): Promise<{ token: string; adminId: string }> {
  const res = await fetch('/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ adminId, password }),
  });
  if (!res.ok) {
    const { message, code } = await parseErrorPayload(res, 'Admin login failed.');
    throw new ApiError(message, res.status, code);
  }
  return parseJsonOrThrow<{ token: string; adminId: string }>(res, 'Admin login failed.');
}

export async function verifyAdminTokenSession(token: string): Promise<{ authenticated: boolean; adminId: string }> {
  const res = await fetch('/api/admin/me', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new ApiError('Admin session expired.', res.status);
  }
  return parseJsonOrThrow<{ authenticated: boolean; adminId: string }>(res, 'Admin session expired.');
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
    const { message, code } = await parseErrorPayload(res, 'Google admin sign-in failed.');
    throw new ApiError(message, res.status, code);
  }
  return parseJsonOrThrow<{ token: string; adminId: string }>(res, 'Google admin sign-in failed.');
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
  return parseJsonOrThrow<ProcessedPdfResponse>(
    res,
    'PDF processing endpoint did not return a valid response. Ensure the backend API is reachable.'
  );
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
  return parseJsonOrThrow<EnsureDriveFolderResponse>(
    res,
    'Google Drive folder endpoint did not return a valid response.'
  );
}

export async function uploadStagedToDrive(params: {
  stagedFileId: string;
  folderId: string;
  targetFileName: string;
  studentEmail: string;
  existingDriveFileId?: string;
  pdfBase64?: string;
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
      throw new ApiError(
        'Your Google Drive authorization expired. Please sign in with Google again to reconnect Drive.',
        401,
        'DRIVE_AUTH_EXPIRED'
      );
    }
    const { message, code } = await parseErrorPayload(res, 'Could not upload PDF to Google Drive.');
    throw new ApiError(message, res.status, code);
  }
  return parseJsonOrThrow<DriveUploadResponse>(
    res,
    'Google Drive upload endpoint did not return a valid response.'
  );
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

export async function syncFilesFromDrive(params?: {
  rootFolderId?: string;
  rootFolderName?: string;
  folderIds?: string[];
  trackedDriveFileIds?: string[];
  verifyOnly?: boolean;
}): Promise<DriveSyncFromDriveResponse> {
  const idToken = await getFirebaseIdToken();
  const driveToken = getDriveAccessToken();
  if (!idToken || !driveToken) {
    throw new Error('Google Drive authorization required to sync files from Drive.');
  }

  const res = await fetch('/api/drive/sync-files', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
      'X-Drive-Token': driveToken,
    },
    body: JSON.stringify({
      rootFolderId: params?.rootFolderId || '',
      rootFolderName: params?.rootFolderName || '',
      folderIds: params?.folderIds || [],
      trackedDriveFileIds: params?.trackedDriveFileIds || [],
      verifyOnly: Boolean(params?.verifyOnly),
    }),
  });

  if (!res.ok) {
    if (res.status === 401) {
      clearDriveAccessToken();
      throw new Error('Your Google Drive authorization expired. Please sign in with Google again to reconnect Drive.');
    }
    throw new Error(await parseErrorMessage(res, 'Could not sync files from Google Drive.'));
  }

  return parseJsonOrThrow<DriveSyncFromDriveResponse>(
    res,
    'Google Drive sync endpoint did not return a valid response.'
  );
}
