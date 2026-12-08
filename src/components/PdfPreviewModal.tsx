import React, { useEffect, useState } from 'react';
import { Bytes, doc, getDoc } from 'firebase/firestore';
import { Download, ExternalLink, FileText, Loader2, ShieldAlert, X } from 'lucide-react';
import { fetchDrivePdfBlobUrl, fetchVaultPdfBlobUrl } from '../lib/api';
import { db, getDriveAccessToken } from '../lib/firebase';
import { AssignmentSubmission, formatBytes, safeExternalUrl } from '../types/portal';

interface PdfPreviewModalProps {
  submission: AssignmentSubmission | null;
  adminToken?: string | null;
  vaultToken?: string | null;
  onClose: () => void;
}

export function PdfPreviewModal({ submission, adminToken, vaultToken, onClose }: PdfPreviewModalProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let activeUrl: string | null = null;
    let cancelled = false;

    async function loadPdf() {
      if (!submission) return;
      setLoading(true);
      setError(null);
      setBlobUrl(null);

      try {
        // Prefer secure vault if stagedFileId exists, then Firestore stagedPdfs fallback (for Vercel serverless), then Drive
        if (submission.stagedFileId) {
          try {
            activeUrl = await fetchVaultPdfBlobUrl(submission.stagedFileId, adminToken, vaultToken);
            if (!cancelled) setBlobUrl(activeUrl);
            return;
          } catch {
            // Fall through to durable Firestore stagedPdfs copy if ephemeral /tmp vault was cleared
          }

          try {
            const stagedSnap = await getDoc(doc(db, 'stagedPdfs', submission.stagedFileId));
            if (stagedSnap.exists()) {
              const rawBytesField = stagedSnap.data()?.pdfBytes;
              if (rawBytesField instanceof Bytes) {
                const rawBytes = rawBytesField.toUint8Array();
                const pdfBlob = new Blob([new Uint8Array(rawBytes)], { type: 'application/pdf' });
                activeUrl = URL.createObjectURL(pdfBlob);
                if (!cancelled) setBlobUrl(activeUrl);
                return;
              }
            }
          } catch {
            // Fall through to Drive stream if stagedPdfs doc was cleaned up after Drive sync
          }
        }

        if (submission.driveFileId && (getDriveAccessToken() || adminToken)) {
          activeUrl = await fetchDrivePdfBlobUrl(submission.driveFileId, adminToken);
          if (!cancelled) setBlobUrl(activeUrl);
          return;
        }

        throw new Error(
          submission.driveFileId
            ? 'This document is archived in Google Drive. Use "Open in Drive" or sign in as Administrator to preview.'
            : 'Document preview is only available on the device where it was submitted or via Admin Console.'
        );
      } catch (err: unknown) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to retrieve document.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadPdf();

    return () => {
      cancelled = true;
      if (activeUrl) {
        URL.revokeObjectURL(activeUrl);
      }
    };
  }, [submission, adminToken, vaultToken]);

  if (!submission) return null;

  const safeDriveLink = safeExternalUrl(submission.driveWebViewLink);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pdf-preview-title"
    >
      <div className="w-full max-w-5xl h-[86vh] bg-white border border-slate-200 rounded-xl flex flex-col overflow-hidden shadow-xl">
        <div className="flex items-center justify-between gap-4 px-6 py-4 border-b border-slate-200">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <FileText className="w-4 h-4 text-blue-700 shrink-0" />
              <h3 id="pdf-preview-title" className="text-base font-semibold text-slate-900 truncate">
                {submission.fileName}
              </h3>
            </div>
            <p className="text-xs text-slate-500 mt-0.5 truncate">
              {submission.studentName} · Roll {submission.collegeRollNo} / {submission.universityRollNo} ·{' '}
              <span className="font-mono tabular-nums">{formatBytes(submission.compressedSizeBytes)}</span>
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {blobUrl && (
              <a
                href={blobUrl}
                download={submission.fileName}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Download PDF
              </a>
            )}
            {safeDriveLink && (
              <a
                href={safeDriveLink}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 transition-colors whitespace-nowrap"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Open in Drive
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close document preview"
              className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 bg-slate-100 flex items-center justify-center overflow-hidden">
          {loading && (
            <div className="flex flex-col items-center gap-2 text-slate-600">
              <Loader2 className="w-6 h-6 animate-spin text-blue-700" />
              <span className="text-sm">Verifying permissions and retrieving PDF...</span>
            </div>
          )}

          {!loading && error && (
            <div className="max-w-md text-center p-6 bg-white border border-slate-200 rounded-xl">
              <ShieldAlert className="w-6 h-6 text-amber-600 mx-auto mb-2" />
              <p className="text-sm font-medium text-slate-900 mb-1">Restricted Document Access</p>
              <p className="text-xs text-slate-600 leading-relaxed">{error}</p>
            </div>
          )}

          {!loading && !error && blobUrl && (
            <iframe
              src={blobUrl}
              title={submission.fileName}
              className="w-full h-full border-0 bg-white"
            />
          )}
        </div>
      </div>
    </div>
  );
}
