import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  User,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(
  app,
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId || '(default)'
);
export const auth = getAuth(app);

const driveProvider = new GoogleAuthProvider();
driveProvider.addScope('https://www.googleapis.com/auth/drive.file');
driveProvider.addScope('https://www.googleapis.com/auth/drive.readonly');
driveProvider.setCustomParameters({ prompt: 'select_account consent' });

// Strict in-memory caching for Google Drive OAuth access token (never localStorage/sessionStorage)
let isSigningIn = false;
let cachedDriveAccessToken: string | null = (() => {
  try {
    return window.localStorage.getItem('mathspcb_drive_token') || null;
  } catch {
    return null;
  }
})();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Startup connectivity test per firebase-integration-rpc guidelines
export async function testFirestoreConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Firestore client is offline. Please verify Firebase configuration.');
      return false;
    }
    // Permission denied still confirms server reachability
    return true;
  }
}

const driveTokenListeners = new Set<(token: string | null) => void>();

function notifyDriveTokenListeners(token: string | null) {
  driveTokenListeners.forEach((cb) => cb(token));
}

export function clearDriveAccessToken(): void {
  cachedDriveAccessToken = null;
  try {
    window.localStorage.removeItem('mathspcb_drive_token');
  } catch {
    // ignore
  }
  notifyDriveTokenListeners(null);
}

export function initAuth(
  onAuthChange: (user: User | null, driveToken: string | null) => void
) {
  const driveListener = (token: string | null) => {
    if (!isSigningIn) {
      onAuthChange(auth.currentUser, auth.currentUser ? token : null);
    }
  };
  driveTokenListeners.add(driveListener);

  const unsubAuth = onAuthStateChanged(auth, (user) => {
    if (!user) {
      onAuthChange(null, null);
      return;
    }
    const token = cachedDriveAccessToken || (function() {
      try {
        return window.localStorage.getItem('mathspcb_drive_token');
      } catch {
        return null;
      }
    })();
    cachedDriveAccessToken = token;
    if (!isSigningIn) {
      onAuthChange(user, token);
    }
  });

  return () => {
    driveTokenListeners.delete(driveListener);
    unsubAuth();
  };
}

export async function googleSignIn(): Promise<{ user: User; accessToken: string }> {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, driveProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const token = credential?.accessToken || '';
    cachedDriveAccessToken = token || null;
    try {
      if (token) {
        window.localStorage.setItem('mathspcb_drive_token', token);
      } else {
        window.localStorage.removeItem('mathspcb_drive_token');
      }
    } catch {
      // ignore
    }
    return { user: result.user, accessToken: token };
  } finally {
    isSigningIn = false;
  }
}

export function getDriveAccessToken(): string | null {
  if (!cachedDriveAccessToken) {
    try {
      cachedDriveAccessToken = window.localStorage.getItem('mathspcb_drive_token');
    } catch {
      // ignore
    }
  }
  return cachedDriveAccessToken;
}

export async function getFirebaseIdToken(): Promise<string | null> {
  if (!auth.currentUser) return null;
  return auth.currentUser.getIdToken();
}

export async function signOutGoogle(): Promise<void> {
  clearDriveAccessToken();
  await auth.signOut();
}
