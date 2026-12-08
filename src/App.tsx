import React, { useEffect, useState } from 'react';
import { User } from 'firebase/auth';
import { AdminPortal } from './components/AdminPortal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { StudentPortal } from './components/StudentPortal';
import {
  googleSignIn,
  initAuth,
  signOutGoogle,
  testFirestoreConnection,
} from './lib/firebase';
import { CENTRAL_DRIVE_EMAIL } from './types/portal';

type ActiveRoute = 'student' | 'admin';

export default function App() {
  const [route, setRoute] = useState<ActiveRoute>('student');
  const [user, setUser] = useState<User | null>(null);
  const [hasDriveToken, setHasDriveToken] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  // In-memory Admin session (never stored in localStorage/sessionStorage)
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [adminId, setAdminId] = useState<string | null>(null);

  useEffect(() => {
    testFirestoreConnection();
    const unsub = initAuth((nextUser, driveToken) => {
      setUser(nextUser);
      setHasDriveToken(Boolean(driveToken));
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  const handleGoogleSignIn = async (): Promise<boolean> => {
    setSigningIn(true);
    setAuthNotice(null);
    try {
      const res = await googleSignIn();
      setUser(res.user);
      setHasDriveToken(Boolean(res.accessToken));
      return true;
    } catch (err: unknown) {
      const raw = err instanceof Error ? err.message : '';
      if (raw.includes('popup-blocked')) {
        setAuthNotice('Sign-in popup was blocked by your browser. Please allow popups for this site and try again.');
      } else if (raw.includes('unauthorized-domain')) {
        setAuthNotice(
          `This domain (${window.location.hostname}) is not yet authorized in Firebase Authentication. Add it under Firebase Console → Authentication → Settings → Authorized domains.`
        );
      } else if (raw.includes('access_denied') || raw.includes('unauthorized')) {
        setAuthNotice(
          `Google sign-in was blocked. Ensure ${CENTRAL_DRIVE_EMAIL} (and any external tester emails) is added to Test Users on your Google Cloud OAuth Consent Screen, or set the app publishing status to In Production.`
        );
      } else {
        setAuthNotice(raw || 'Google sign-in was cancelled or failed.');
      }
      return false;
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    await signOutGoogle();
    setUser(null);
    setHasDriveToken(false);
  };

  return (
    <ErrorBoundary>
      <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
        {/* Strict 3-Zone Top Bar Contract */}
        <header className="bg-white border-b border-slate-200 sticky top-0 z-30">
          <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between gap-8">
            <button
              type="button"
              onClick={() => setRoute('student')}
              className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Maths PCB Portal
            </button>

            <nav className="flex items-center gap-6 text-sm font-medium text-slate-600" aria-label="Primary Navigation">
              <button
                type="button"
                onClick={() => setRoute('student')}
                className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  route === 'student'
                    ? 'border-blue-700 text-slate-900'
                    : 'border-transparent hover:text-slate-900'
                }`}
              >
                Student Portal
              </button>
              <button
                type="button"
                onClick={() => setRoute('admin')}
                className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  route === 'admin'
                    ? 'border-blue-700 text-slate-900'
                    : 'border-transparent hover:text-slate-900'
                }`}
              >
                Admin Console
              </button>
            </nav>

            <div className="flex items-center shrink-0">
              {!authReady ? (
                <span className="text-xs text-slate-400 whitespace-nowrap">Loading...</span>
              ) : user ? (
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Sign Out
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setRoute('admin')}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Admin Sign-In
                </button>
              )}
            </div>
          </div>
        </header>

        {authNotice && (
          <div className="max-w-7xl mx-auto w-full px-6 pt-4">
            <div className="px-4 py-2.5 text-xs bg-red-50 border border-red-200 text-red-800 rounded-lg flex items-center justify-between">
              <span>{authNotice}</span>
              <button type="button" onClick={() => setAuthNotice(null)} className="underline cursor-pointer">
                Dismiss
              </button>
            </div>
          </div>
        )}

        <main className="flex-1">
          {route === 'student' && (
            <StudentPortal
              user={user}
              hasDriveToken={hasDriveToken}
              isAdminSession={Boolean(adminToken)}
            />
          )}

          {route === 'admin' && (
            <AdminPortal
              user={user}
              hasDriveToken={hasDriveToken}
              signingIn={signingIn}
              onGoogleSignIn={handleGoogleSignIn}
              adminToken={adminToken}
              adminId={adminId}
              onAdminAuthenticated={(token, id) => {
                setAdminToken(token);
                setAdminId(id);
              }}
              onAdminLogout={() => {
                setAdminToken(null);
                setAdminId(null);
              }}
            />
          )}
        </main>

        <footer className="border-t border-slate-200 bg-white">
          <div className="max-w-7xl mx-auto px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
            <span>Department of Mathematics, Panchayat College, Baragada.</span>
            <span className="font-mono tabular-nums">PDF Ceiling: 700 KB</span>
          </div>
        </footer>
      </div>
    </ErrorBoundary>
  );
}
