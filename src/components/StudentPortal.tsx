import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { User } from 'firebase/auth';
import {
  CheckCircle2,
  Eye,
  FileCheck2,
  FileUp,
  Loader2,
  Pencil,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  deleteDriveFile,
  deleteVaultFile,
  ProcessedPdfResponse,
  processPdfOnServer,
  uploadStagedToDrive,
} from '../lib/api';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  AcademicSemester,
  AcademicSession,
  AssignmentSubmission,
  CENTRAL_DRIVE_EMAIL,
  DocumentType,
  formatBytes,
  isBootstrappedAdminEmail,
  LIMITS,
  MAX_COMPRESSED_PDF_BYTES,
  StudentRosterEntry,
} from '../types/portal';
import { ConfirmDialog } from './ConfirmDialog';
import { GoogleSignInButton } from './GoogleSignInButton';
import { PdfPreviewModal } from './PdfPreviewModal';

interface StudentPortalProps {
  user: User | null;
  hasDriveToken: boolean;
  signingIn: boolean;
  onGoogleSignIn: () => void;
}

const DOC_TYPES: DocumentType[] = ['Assignment', 'Lab Report', 'Project Report', 'Term Paper'];

export function StudentPortal({
  user,
  hasDriveToken,
  signingIn,
  onGoogleSignIn,
}: StudentPortalProps) {
  const [sessions, setSessions] = useState<AcademicSession[]>([]);
  const [semesters, setSemesters] = useState<AcademicSemester[]>([]);
  const [rosterMatch, setRosterMatch] = useState<StudentRosterEntry | null>(null);
  const [submissions, setSubmissions] = useState<AssignmentSubmission[]>([]);
  const [loadingData, setLoadingData] = useState(false);

  // Form fields
  const [editingId, setEditingId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState('');
  const [semesterId, setSemesterId] = useState('');
  const [studentName, setStudentName] = useState('');
  const [collegeRollNo, setCollegeRollNo] = useState('');
  const [universityRollNo, setUniversityRollNo] = useState('');
  const [subject, setSubject] = useState('');
  const [professorName, setProfessorName] = useState('');
  const [documentType, setDocumentType] = useState<DocumentType>('Assignment');

  // File & compression state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const didAutofillRef = useRef<string | null>(null);
  const [compressing, setCompressing] = useState(false);
  const [processedPdf, setProcessedPdf] = useState<ProcessedPdfResponse | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  // Submit & UI state
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [previewSubmission, setPreviewSubmission] = useState<AssignmentSubmission | null>(null);
  const [confirmSaveOpen, setConfirmSaveOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AssignmentSubmission | null>(null);

  // Subscribe to Firestore collections when user is authenticated
  useEffect(() => {
    if (!user || !user.emailVerified || !user.email) {
      setSessions([]);
      setSemesters([]);
      setRosterMatch(null);
      setSubmissions([]);
      return;
    }

    setLoadingData(true);
    const normalizedEmail = user.email.trim().toLowerCase();

    const unsubSessions = onSnapshot(
      query(collection(db, 'sessions'), where('status', '==', 'active')),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AcademicSession);
        list.sort((a, b) => a.name.localeCompare(b.name));
        setSessions(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'sessions')
    );

    const unsubSemesters = onSnapshot(
      query(collection(db, 'semesters'), where('status', '==', 'active')),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AcademicSemester);
        list.sort((a, b) => a.name.localeCompare(b.name));
        setSemesters(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'semesters')
    );

    const unsubRoster = onSnapshot(
      query(collection(db, 'students'), where('email', '==', normalizedEmail)),
      (snap) => {
        if (!snap.empty) {
          const entry = { id: snap.docs[0].id, ...snap.docs[0].data() } as StudentRosterEntry;
          setRosterMatch(entry);
        } else {
          setRosterMatch(null);
        }
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'students')
    );

    const unsubSubmissions = onSnapshot(
      query(collection(db, 'submissions'), where('ownerUid', '==', user.uid)),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AssignmentSubmission);
        list.sort((a, b) => {
          const tA = (a.updatedAt as { seconds?: number })?.seconds ?? 0;
          const tB = (b.updatedAt as { seconds?: number })?.seconds ?? 0;
          return tB - tA;
        });
        setSubmissions(list);
        setLoadingData(false);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'submissions')
    );

    return () => {
      unsubSessions();
      unsubSemesters();
      unsubRoster();
      unsubSubmissions();
    };
  }, [user]);

  // Auto-select session/semester and pre-fill roster details once when roster match loads
  useEffect(() => {
    if (editingId) return;
    if (rosterMatch && didAutofillRef.current !== rosterMatch.id) {
      didAutofillRef.current = rosterMatch.id;
      setStudentName(rosterMatch.name);
      setCollegeRollNo(rosterMatch.collegeRollNo);
      setUniversityRollNo(rosterMatch.universityRollNo);
      if (rosterMatch.sessionId) setSessionId(rosterMatch.sessionId);
      if (rosterMatch.semesterId) setSemesterId(rosterMatch.semesterId);
    } else if (!sessionId && sessions.length > 0) {
      setSessionId(sessions[0].id);
    }
  }, [rosterMatch, sessions, editingId, sessionId]);

  const availableSemesters = useMemo(
    () => semesters.filter((sem) => sem.sessionId === sessionId),
    [semesters, sessionId]
  );

  useEffect(() => {
    if (availableSemesters.length > 0 && !availableSemesters.some((s) => s.id === semesterId)) {
      setSemesterId(availableSemesters[0].id);
    } else if (availableSemesters.length === 0) {
      setSemesterId('');
    }
  }, [availableSemesters, semesterId]);

  const editingSubmission = useMemo(
    () => submissions.find((s) => s.id === editingId) || null,
    [submissions, editingId]
  );

  const filteredSubmissions = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return submissions;
    return submissions.filter(
      (s) =>
        s.subject.toLowerCase().includes(q) ||
        s.professorName.toLowerCase().includes(q) ||
        s.fileName.toLowerCase().includes(q) ||
        s.collegeRollNo.toLowerCase().includes(q) ||
        s.universityRollNo.toLowerCase().includes(q) ||
        s.sessionName.toLowerCase().includes(q) ||
        s.semesterName.toLowerCase().includes(q)
    );
  }, [submissions, searchTerm]);

  const resetForm = () => {
    setEditingId(null);
    setSubject('');
    setProfessorName('');
    setDocumentType('Assignment');
    setProcessedPdf(null);
    setFileError(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (rosterMatch) {
      setStudentName(rosterMatch.name);
      setCollegeRollNo(rosterMatch.collegeRollNo);
      setUniversityRollNo(rosterMatch.universityRollNo);
      setSessionId(rosterMatch.sessionId || sessions[0]?.id || '');
      setSemesterId(rosterMatch.semesterId || '');
    }
  };

  const handleStartEdit = (sub: AssignmentSubmission) => {
    setFeedback(null);
    setFileError(null);
    setEditingId(sub.id);
    setSessionId(sub.sessionId);
    setSemesterId(sub.semesterId);
    setStudentName(sub.studentName);
    setCollegeRollNo(sub.collegeRollNo);
    setUniversityRollNo(sub.universityRollNo);
    setSubject(sub.subject);
    setProfessorName(sub.professorName);
    setDocumentType(sub.documentType);
    setProcessedPdf(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setFileError(null);
    setProcessedPdf(null);

    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
      setFileError('Only PDF documents (.pdf) are accepted.');
      return;
    }

    setCompressing(true);
    try {
      const result = await processPdfOnServer(file);
      if (result.compressedSizeBytes > MAX_COMPRESSED_PDF_BYTES) {
        setFileError('Compressed PDF exceeds the 700 KB limit. Please upload a smaller PDF.');
        return;
      }
      setProcessedPdf(result);
    } catch (err: unknown) {
      setFileError(err instanceof Error ? err.message : 'PDF processing failed.');
    } finally {
      setCompressing(false);
    }
  };

  const validateFields = (): string | null => {
    if (!sessionId || !semesterId) return 'Please select both an Academic Session and Semester.';
    if (studentName.trim().length < LIMITS.STUDENT_NAME_MIN || studentName.trim().length > LIMITS.STUDENT_NAME_MAX) {
      return `Student name must be ${LIMITS.STUDENT_NAME_MIN}–${LIMITS.STUDENT_NAME_MAX} characters.`;
    }
    if (collegeRollNo.trim().length < LIMITS.ROLL_MIN || collegeRollNo.trim().length > LIMITS.ROLL_MAX) {
      return 'Please enter a valid College Roll No.';
    }
    if (universityRollNo.trim().length < LIMITS.ROLL_MIN || universityRollNo.trim().length > LIMITS.ROLL_MAX) {
      return 'Please enter a valid University Roll No.';
    }
    if (subject.trim().length < LIMITS.SUBJECT_MIN || subject.trim().length > LIMITS.SUBJECT_MAX) {
      return 'Please enter the Subject name.';
    }
    if (professorName.trim().length < LIMITS.PROFESSOR_MIN || professorName.trim().length > LIMITS.PROFESSOR_MAX) {
      return 'Please enter the Professor name.';
    }
    if (!editingId && !processedPdf) {
      return 'Please upload and process a PDF document before submitting.';
    }
    return null;
  };

  const executeSaveSubmission = async () => {
    if (!user || !user.email) return;
    const validationErr = validateFields();
    if (validationErr) {
      setFeedback({ kind: 'error', text: validationErr });
      return;
    }

    const targetSession = sessions.find((s) => s.id === sessionId);
    const targetSemester = semesters.find((s) => s.id === semesterId);
    if (!targetSession || !targetSemester) {
      setFeedback({ kind: 'error', text: 'Selected session or semester is unavailable.' });
      return;
    }

    setSubmitting(true);
    setFeedback(null);

    try {
      const canUploadDirectlyToCentralDrive =
        hasDriveToken &&
        Boolean(targetSemester.driveFolderId) &&
        (user.email.toLowerCase() === CENTRAL_DRIVE_EMAIL || isBootstrappedAdminEmail(user.email));

      const cleanRoll = collegeRollNo.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      const cleanSubj = subject.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      const baseFileName = processedPdf?.fileName || editingSubmission?.fileName || 'submission.pdf';
      const driveTargetName = `${cleanRoll}_${cleanSubj}_${baseFileName}`.slice(0, LIMITS.FILE_NAME_MAX);

      if (editingSubmission) {
        let driveFileId = editingSubmission.driveFileId;
        let driveFolderId = editingSubmission.driveFolderId;
        let driveWebViewLink = editingSubmission.driveWebViewLink;
        let driveSyncStatus = editingSubmission.driveSyncStatus;
        let stagedFileId = editingSubmission.stagedFileId;
        let fileName = editingSubmission.fileName;
        let originalSizeBytes = editingSubmission.originalSizeBytes;
        let compressedSizeBytes = editingSubmission.compressedSizeBytes;
        let wasCompressed = editingSubmission.wasCompressed;

        if (processedPdf) {
          // Clean up old staged file if replaced
          if (editingSubmission.stagedFileId && editingSubmission.stagedFileId !== processedPdf.stagedFileId) {
            await deleteVaultFile(editingSubmission.stagedFileId);
          }
          stagedFileId = processedPdf.stagedFileId;
          fileName = processedPdf.fileName;
          originalSizeBytes = processedPdf.originalSizeBytes;
          compressedSizeBytes = processedPdf.compressedSizeBytes;
          wasCompressed = processedPdf.wasCompressed;

          if (canUploadDirectlyToCentralDrive) {
            const driveRes = await uploadStagedToDrive({
              stagedFileId,
              folderId: targetSemester.driveFolderId,
              targetFileName: driveTargetName,
              studentEmail: user.email.toLowerCase(),
              existingDriveFileId:
                editingSubmission.semesterId === targetSemester.id ? editingSubmission.driveFileId : undefined,
            });
            driveFileId = driveRes.driveFileId;
            driveFolderId = targetSemester.driveFolderId;
            driveWebViewLink = driveRes.driveWebViewLink;
            driveSyncStatus = 'synced';
          } else {
            driveSyncStatus = 'pending_drive_sync';
          }
        }

        const subRef = doc(db, 'submissions', editingSubmission.id);
        try {
          await updateDoc(subRef, {
            studentName: studentName.trim(),
            collegeRollNo: collegeRollNo.trim(),
            universityRollNo: universityRollNo.trim(),
            subject: subject.trim(),
            professorName: professorName.trim(),
            documentType,
            sessionId: targetSession.id,
            semesterId: targetSemester.id,
            sessionName: targetSession.name,
            semesterName: targetSemester.name,
            fileName,
            originalSizeBytes,
            compressedSizeBytes,
            wasCompressed,
            stagedFileId,
            driveFileId,
            driveFolderId,
            driveWebViewLink,
            driveSyncStatus,
            status: 'submitted',
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, `submissions/${editingSubmission.id}`);
        }

        setFeedback({
          kind: 'success',
          text:
            driveSyncStatus === 'synced'
              ? 'Submission updated and synced to Google Drive.'
              : 'Submission updated and staged securely for Google Drive sync.',
        });
        resetForm();
      } else if (processedPdf) {
        let driveFileId = '';
        let driveFolderId = targetSemester.driveFolderId || '';
        let driveWebViewLink = '';
        let driveSyncStatus: 'synced' | 'pending_drive_sync' = 'pending_drive_sync';

        if (canUploadDirectlyToCentralDrive) {
          const driveRes = await uploadStagedToDrive({
            stagedFileId: processedPdf.stagedFileId,
            folderId: targetSemester.driveFolderId,
            targetFileName: driveTargetName,
            studentEmail: user.email.toLowerCase(),
          });
          driveFileId = driveRes.driveFileId;
          driveFolderId = targetSemester.driveFolderId;
          driveWebViewLink = driveRes.driveWebViewLink;
          driveSyncStatus = 'synced';
        }

        const newDocRef = doc(collection(db, 'submissions'));
        try {
          await setDoc(newDocRef, {
            ownerUid: user.uid,
            ownerEmail: user.email.toLowerCase(),
            studentName: studentName.trim(),
            collegeRollNo: collegeRollNo.trim(),
            universityRollNo: universityRollNo.trim(),
            subject: subject.trim(),
            professorName: professorName.trim(),
            documentType,
            sessionId: targetSession.id,
            semesterId: targetSemester.id,
            sessionName: targetSession.name,
            semesterName: targetSemester.name,
            fileName: processedPdf.fileName,
            originalSizeBytes: processedPdf.originalSizeBytes,
            compressedSizeBytes: processedPdf.compressedSizeBytes,
            wasCompressed: processedPdf.wasCompressed,
            stagedFileId: processedPdf.stagedFileId,
            driveFileId,
            driveFolderId,
            driveWebViewLink,
            driveSyncStatus,
            status: 'submitted',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, `submissions/${newDocRef.id}`);
        }

        setFeedback({
          kind: 'success',
          text:
            driveSyncStatus === 'synced'
              ? 'Assignment submitted and stored in Google Drive.'
              : 'Assignment compressed (<= 700 KB) and queued for central Google Drive sync.',
        });
        resetForm();
      }
    } catch (err: unknown) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Unable to save submission.',
      });
    } finally {
      setSubmitting(false);
      setConfirmSaveOpen(false);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const err = validateFields();
    if (err) {
      setFeedback({ kind: 'error', text: err });
      return;
    }
    if (editingSubmission) {
      setConfirmSaveOpen(true);
    } else {
      executeSaveSubmission();
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setSubmitting(true);
    try {
      if (deleteTarget.driveFileId && hasDriveToken) {
        await deleteDriveFile(deleteTarget.driveFileId).catch(() => undefined);
      }
      if (deleteTarget.stagedFileId) {
        await deleteVaultFile(deleteTarget.stagedFileId).catch(() => undefined);
      }
      try {
        await deleteDoc(doc(db, 'submissions', deleteTarget.id));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `submissions/${deleteTarget.id}`);
      }
      if (editingId === deleteTarget.id) resetForm();
      setFeedback({ kind: 'success', text: `Deleted submission "${deleteTarget.fileName}".` });
    } catch (err: unknown) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to delete submission.',
      });
    } finally {
      setSubmitting(false);
      setDeleteTarget(null);
    }
  };

  if (!user) {
    return (
      <section className="max-w-3xl mx-auto py-14 px-6">
        <div className="bg-white border border-slate-200 rounded-xl p-10">
          <p className="text-xs font-medium text-blue-700 mb-2">Student Submission Workspace</p>
          <h1 className="text-3xl font-bold tracking-tight text-slate-900 mb-3 text-balance">
            Submit Assignments & Lab Reports
          </h1>
          <p className="text-base text-slate-600 leading-relaxed mb-8 max-w-xl">
            Sign in with your verified Google account to upload PDF reports, compress oversized files automatically to 700 KB or less, and manage your academic submissions.
          </p>
          <GoogleSignInButton onClick={onGoogleSignIn} disabled={signingIn} />
        </div>
      </section>
    );
  }

  return (
    <div className="max-w-6xl mx-auto px-6 py-8 space-y-10">
      {/* Header & Roster Context */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-slate-200 pb-6">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            {editingSubmission ? 'Edit Submission Record' : 'New Assignment or Report Submission'}
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Signed in as <span className="font-medium text-slate-900">{user.email}</span>
            {rosterMatch && (
              <>
                <span className="mx-2 text-slate-300">·</span>
                <span className="text-emerald-700 font-medium">
                  Roster matched ({rosterMatch.collegeRollNo} / {rosterMatch.universityRollNo})
                </span>
              </>
            )}
          </p>
        </div>
        {editingSubmission && (
          <button
            type="button"
            onClick={resetForm}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <X className="w-3.5 h-3.5" />
            Cancel Editing
          </button>
        )}
      </div>

      {feedback && (
        <div
          className={`flex items-center justify-between gap-4 px-4 py-3 rounded-lg border text-sm ${
            feedback.kind === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          <span>{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-current opacity-70 hover:opacity-100 cursor-pointer"
            aria-label="Dismiss message"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Submission Form */}
      <form onSubmit={handleFormSubmit} className="bg-white border border-slate-200 rounded-xl p-6 md:p-8 space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-session">
              Academic Session *
            </label>
            <select
              id="sub-session"
              value={sessionId}
              onChange={(e) => setSessionId(e.target.value)}
              required
              className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
            >
              {sessions.length === 0 && <option value="">No active sessions available</option>}
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-semester">
              Semester *
            </label>
            <select
              id="sub-semester"
              value={semesterId}
              onChange={(e) => setSemesterId(e.target.value)}
              required
              disabled={availableSemesters.length === 0}
              className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700 disabled:bg-slate-50"
            >
              {availableSemesters.length === 0 && <option value="">No active semesters</option>}
              {availableSemesters.map((sem) => (
                <option key={sem.id} value={sem.id}>
                  {sem.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-doc-type">
              Document Category *
            </label>
            <select
              id="sub-doc-type"
              value={documentType}
              onChange={(e) => setDocumentType(e.target.value as DocumentType)}
              className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
            >
              {DOC_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-student-name">
              Student Full Name *
            </label>
            <input
              id="sub-student-name"
              type="text"
              required
              maxLength={LIMITS.STUDENT_NAME_MAX}
              value={studentName}
              onChange={(e) => setStudentName(e.target.value)}
              placeholder="e.g. Ananya Sharma"
              className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-college-roll">
              College Roll No *
            </label>
            <input
              id="sub-college-roll"
              type="text"
              required
              maxLength={LIMITS.ROLL_MAX}
              value={collegeRollNo}
              onChange={(e) => setCollegeRollNo(e.target.value)}
              placeholder="e.g. MATH-2026-042"
              className="w-full h-10 px-3 text-sm font-mono bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-univ-roll">
              University Roll No *
            </label>
            <input
              id="sub-univ-roll"
              type="text"
              required
              maxLength={LIMITS.ROLL_MAX}
              value={universityRollNo}
              onChange={(e) => setUniversityRollNo(e.target.value)}
              placeholder="e.g. 24010019284"
              className="w-full h-10 px-3 text-sm font-mono bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-subject">
              Subject *
            </label>
            <input
              id="sub-subject"
              type="text"
              required
              maxLength={LIMITS.SUBJECT_MAX}
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="e.g. Linear Algebra & Differential Equations"
              className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-professor">
              Professor Name *
            </label>
            <input
              id="sub-professor"
              type="text"
              required
              maxLength={LIMITS.PROFESSOR_MAX}
              value={professorName}
              onChange={(e) => setProfessorName(e.target.value)}
              placeholder="e.g. Dr. R. K. Verma"
              className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
            />
          </div>
        </div>

        {/* PDF Upload & Automated 700 KB Compression */}
        <div className="pt-2 border-t border-slate-200">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
            <div>
              <label className="block text-xs font-medium text-slate-800" htmlFor="sub-pdf-input">
                PDF Document {editingSubmission ? '(Optional — upload to replace existing PDF)' : '*'}
              </label>
              <p className="text-xs text-slate-500 mt-0.5">
                Accepted format: PDF only. Files larger than 700 KB are automatically compressed by our backend processor.
              </p>
            </div>
            {editingSubmission && !processedPdf && (
              <span className="text-xs text-slate-600 font-mono tabular-nums">
                Current: {editingSubmission.fileName} ({formatBytes(editingSubmission.compressedSizeBytes)})
              </span>
            )}
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-4">
            <label
              htmlFor="sub-pdf-input"
              className="flex-1 flex items-center justify-center gap-2.5 px-4 py-3.5 border border-dashed border-slate-300 rounded-lg bg-slate-50/60 hover:bg-slate-50 hover:border-blue-600 transition-colors cursor-pointer text-sm text-slate-700"
            >
              {compressing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin text-blue-700" />
                  <span>Compressing PDF to 700 KB limit...</span>
                </>
              ) : (
                <>
                  <FileUp className="w-4 h-4 text-blue-700" />
                  <span>{processedPdf ? `Selected: ${processedPdf.fileName}` : 'Choose PDF file (up to 25 MB input)'}</span>
                </>
              )}
              <input
                ref={fileInputRef}
                id="sub-pdf-input"
                type="file"
                accept="application/pdf,.pdf"
                onChange={handleFileSelect}
                disabled={compressing}
                className="sr-only"
              />
            </label>

            <button
              type="submit"
              disabled={submitting || compressing || sessions.length === 0 || availableSemesters.length === 0}
              className="px-6 py-3 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              {submitting
                ? 'Saving...'
                : editingSubmission
                ? 'Save Changes'
                : 'Submit Document'}
            </button>
          </div>

          {fileError && <p className="text-xs text-red-700 mt-2">{fileError}</p>}

          {processedPdf && (
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-emerald-800">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
                Ready for submission
              </span>
              <span className="text-slate-400">·</span>
              <span className="font-mono tabular-nums text-slate-700">
                Original: {formatBytes(processedPdf.originalSizeBytes)}
              </span>
              <span className="text-slate-400">→</span>
              <span className="font-mono tabular-nums font-medium text-emerald-800">
                Final: {formatBytes(processedPdf.compressedSizeBytes)}
              </span>
              {processedPdf.wasCompressed && (
                <>
                  <span className="text-slate-400">·</span>
                  <span className="text-slate-600">
                    Compressed automatically ({processedPdf.profile})
                  </span>
                </>
              )}
            </div>
          )}
        </div>
      </form>

      {/* Submissions Table */}
      <section className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Your Submitted Records</h2>
            <p className="text-xs text-slate-500 mt-0.5 font-mono tabular-nums">
              {submissions.length} total {submissions.length === 1 ? 'submission' : 'submissions'}
            </p>
          </div>
          <div className="relative w-full sm:w-72">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search subject, professor, roll no..."
              className="w-full h-9 pl-9 pr-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
            />
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          {loadingData ? (
            <div className="p-8 text-center text-sm text-slate-500">Loading your submissions...</div>
          ) : filteredSubmissions.length === 0 ? (
            <div className="p-10 text-center">
              <FileCheck2 className="w-7 h-7 text-slate-300 mx-auto mb-2" />
              <p className="text-sm font-medium text-slate-800">No submissions recorded yet</p>
              <p className="text-xs text-slate-500 mt-1">
                Complete the form above to upload your first assignment or lab report PDF.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-600">
                    <th className="py-2.5 px-4">Subject & File</th>
                    <th className="py-2.5 px-4">Roll Numbers</th>
                    <th className="py-2.5 px-4">Professor</th>
                    <th className="py-2.5 px-4">Session / Semester</th>
                    <th className="py-2.5 px-4 text-right">Size</th>
                    <th className="py-2.5 px-4">Storage & Status</th>
                    <th className="py-2.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-sm">
                  {filteredSubmissions.map((sub) => {
                    const locked = sub.status === 'finalized';
                    return (
                      <tr key={sub.id} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900">{sub.subject}</div>
                          <div className="text-xs text-slate-500 truncate max-w-[220px]">
                            {sub.documentType} · {sub.fileName}
                          </div>
                        </td>
                        <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-700">
                          <div>Col: {sub.collegeRollNo}</div>
                          <div className="text-slate-500">Uni: {sub.universityRollNo}</div>
                        </td>
                        <td className="py-3 px-4 text-slate-700">{sub.professorName}</td>
                        <td className="py-3 px-4 text-xs text-slate-700">
                          <div>{sub.sessionName}</div>
                          <div className="text-slate-500">{sub.semesterName}</div>
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-800 whitespace-nowrap">
                          {formatBytes(sub.compressedSizeBytes)}
                        </td>
                        <td className="py-3 px-4 text-xs">
                          <div
                            className={`font-medium ${
                              sub.driveSyncStatus === 'synced' ? 'text-emerald-700' : 'text-amber-700'
                            }`}
                          >
                            {sub.driveSyncStatus === 'synced' ? 'Stored in Drive' : 'Queued for Drive'}
                          </div>
                          <div className="text-slate-500 capitalize">{sub.status}</div>
                        </td>
                        <td className="py-3 px-4 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setPreviewSubmission(sub)}
                              title="View PDF"
                              className="p-1.5 text-slate-600 hover:text-blue-700 hover:bg-blue-50 rounded-md transition-colors cursor-pointer"
                            >
                              <Eye className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleStartEdit(sub)}
                              disabled={locked}
                              title={locked ? 'Finalized submissions cannot be edited' : 'Edit submission'}
                              className="p-1.5 text-slate-600 hover:text-blue-700 hover:bg-blue-50 rounded-md transition-colors disabled:opacity-35 cursor-pointer"
                            >
                              <Pencil className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(sub)}
                              disabled={locked}
                              title={locked ? 'Finalized submissions cannot be deleted' : 'Delete submission'}
                              className="p-1.5 text-slate-600 hover:text-red-700 hover:bg-red-50 rounded-md transition-colors disabled:opacity-35 cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <PdfPreviewModal
        submission={previewSubmission}
        onClose={() => setPreviewSubmission(null)}
      />

      <ConfirmDialog
        open={confirmSaveOpen}
        title="Update Existing Submission?"
        description={`Save changes to "${subject || editingSubmission?.subject}"? ${
          processedPdf
            ? `The existing PDF will be replaced with "${processedPdf.fileName}" (${formatBytes(
                processedPdf.compressedSizeBytes
              )}).`
            : 'Your updated metadata will overwrite the existing submission record.'
        }`}
        confirmLabel="Save Changes"
        busy={submitting}
        onConfirm={executeSaveSubmission}
        onCancel={() => setConfirmSaveOpen(false)}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete Submission?"
        description={`Are you sure you want to permanently delete "${deleteTarget?.fileName}" (${deleteTarget?.subject})? This action cannot be undone.`}
        confirmLabel="Delete"
        destructive
        busy={submitting}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
