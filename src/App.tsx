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

type ActiveRoute = 'student' | 'admin' | 'policy';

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
              <button
                type="button"
                onClick={() => setRoute('policy')}
                className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  route === 'policy'
                    ? 'border-blue-700 text-slate-900'
                    : 'border-transparent hover:text-slate-900'
                }`}
              >
                Storage Policy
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

          {route === 'policy' && (
            <section className="max-w-4xl mx-auto px-6 py-10 space-y-6">
              <div className="bg-white border border-slate-200 rounded-xl p-8 space-y-6">
                <div>
                  <h1 className="text-2xl font-bold tracking-tight text-slate-900">
                    Document Storage, Compression & Access Policy
                  </h1>
                  <p className="text-sm text-slate-600 mt-1">
                    Departmental standards for assignment and laboratory report archival.
                  </p>
                </div>

                <div className="divide-y divide-slate-200 text-sm text-slate-700">
                  <div className="py-4">
                    <h2 className="font-semibold text-slate-900 mb-1">
                      01. Central Google Drive Folder Hierarchy
                    </h2>
                    <p className="leading-relaxed">
                      All academic records are archived under the department Google Drive account{' '}
                      <span className="font-mono text-slate-900">{CENTRAL_DRIVE_EMAIL}</span>. Each academic session creates a dedicated folder, with separate subfolders automatically provisioned for every semester.
                    </p>
                  </div>

                  <div className="py-4">
                    <h2 className="font-semibold text-slate-900 mb-1">
                      02. Automated 700 KB PDF Compression
                    </h2>
                    <p className="leading-relaxed">
                      Only PDF files are accepted. Documents larger than 700 KB are automatically processed by our dedicated backend Ghostscript optimization pipeline across progressive resolution tiers until the final file size is strictly 700 KB or below.
                    </p>
                  </div>

                  <div className="py-4">
                    <h2 className="font-semibold text-slate-900 mb-1">
                      03. Mandatory Submission Metadata
                    </h2>
                    <p className="leading-relaxed">
                      Every upload and edit requires Student Full Name, College Roll No, University Roll No, Subject, and Professor Name alongside the target Academic Session and Semester.
                    </p>
                  </div>

                  <div className="py-4">
                    <h2 className="font-semibold text-slate-900 mb-1">
                      04. Restricted Permissions & File Retrieval
                    </h2>
                    <p className="leading-relaxed">
                      Students can submit and edit assignments directly without creating an account using their unique Submission Receipt ID. Public link sharing is disabled: uploaded PDFs in Google Drive grant read access only to the department administrator (and optionally the student&apos;s email when provided), and vault retrieval routes verify per-file cryptographic tokens or administrator credentials on every request.
                    </p>
                  </div>
                </div>
              </div>
            </section>
          )}
        </main>

        <footer className="border-t border-slate-200 bg-white">
          <div className="max-w-7xl mx-auto px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
            <span>Maths PCB Academic Repository · {CENTRAL_DRIVE_EMAIL}</span>
            <span className="font-mono tabular-nums">PDF Ceiling: 700 KB</span>
          </div>
        </footer>
      </div>
    </ErrorBoundary>
  );
}
