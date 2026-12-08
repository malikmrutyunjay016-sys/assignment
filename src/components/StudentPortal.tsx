import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bytes,
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { User } from 'firebase/auth';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  FileCheck2,
  FileUp,
  KeyRound,
  Loader2,
  Pencil,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  ApiError,
  base64ToUint8Array,
  deleteDriveFile,
  deleteVaultFile,
  ensureDriveFolder,
  getDriveServerStatus,
  ProcessedPdfResponse,
  processPdfOnServer,
  syncFilesFromDrive,
  uploadStagedToDrive,
} from '../lib/api';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  AcademicPaper,
  AcademicProfessor,
  AcademicSemester,
  AcademicSession,
  AssignmentSubmission,
  buildDriveFileName,
  CENTRAL_DRIVE_ROOT_FOLDER,
  COURSE_TYPES,
  CourseType,
  DocumentType,
  formatBytes,
  isBootstrappedAdminEmail,
  LIMITS,
  MAX_COMPRESSED_PDF_BYTES,
  SemesterParity,
} from '../types/portal';
import { ConfirmDialog } from './ConfirmDialog';
import { PdfPreviewModal } from './PdfPreviewModal';

interface StudentPortalProps {
  user: User | null;
  hasDriveToken: boolean;
  isAdminSession?: boolean;
}

interface StoredReceipt {
  submissionId: string;
  vaultTokens?: Record<string, string>;
}

const DOC_TYPES: DocumentType[] = ['Assignment', 'Lab Report', 'Project Report', 'Term Paper'];
const RECEIPTS_STORAGE_KEY = 'mathspcb_student_receipts_v1';
const DEVICE_OWNER_KEY = 'mathspcb_student_device_id_v1';

function generateHighEntropyId(prefix: string): string {
  const bytes = new Uint8Array(14);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

function getOrCreateDeviceOwnerUid(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_OWNER_KEY);
    if (existing && LIMITS.ID_PATTERN.test(existing) && existing.length >= 20) {
      return existing;
    }
    const created = generateHighEntropyId('stu');
    window.localStorage.setItem(DEVICE_OWNER_KEY, created);
    return created;
  } catch {
    return generateHighEntropyId('stu');
  }
}

function loadStoredReceipts(): StoredReceipt[] {
  try {
    const raw = window.localStorage.getItem(RECEIPTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoredReceipt =>
        Boolean(item) && typeof item.submissionId === 'string' && LIMITS.ID_PATTERN.test(item.submissionId)
    );
  } catch {
    return [];
  }
}

function saveStoredReceipts(receipts: StoredReceipt[]): void {
  try {
    window.localStorage.setItem(RECEIPTS_STORAGE_KEY, JSON.stringify(receipts));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function StudentPortal({
  user,
  hasDriveToken,
  isAdminSession = false,
}: StudentPortalProps) {
  const [serverDriveConfigured, setServerDriveConfigured] = useState(false);

  useEffect(() => {
    let active = true;
    getDriveServerStatus().then((res) => {
      if (active) setServerDriveConfigured(Boolean(res.serverDriveConfigured));
    });
    return () => {
      active = false;
    };
  }, []);

  const isAdminUser = Boolean(
    isAdminSession || (user?.emailVerified && isBootstrappedAdminEmail(user.email))
  );
  const [sessions, setSessions] = useState<AcademicSession[]>([]);
  const [semesters, setSemesters] = useState<AcademicSemester[]>([]);
  const [papers, setPapers] = useState<AcademicPaper[]>([]);
  const [professors, setProfessors] = useState<AcademicProfessor[]>([]);
  const [receipts, setReceipts] = useState<StoredReceipt[]>(() => loadStoredReceipts());
  const [trackedSubsMap, setTrackedSubsMap] = useState<Record<string, AssignmentSubmission>>({});
  const [signedInSubs, setSignedInSubs] = useState<AssignmentSubmission[]>([]);
  const [loadingData, setLoadingData] = useState(true);

  // Lookup by Receipt ID (for editing from another device without login)
  const [receiptLookup, setReceiptLookup] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Form fields
  const [editingId, setEditingId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState('');
  const [semesterId, setSemesterId] = useState('');
  const [studentName, setStudentName] = useState('');
  const [collegeRollNo, setCollegeRollNo] = useState('');
  const [universityRollNo, setUniversityRollNo] = useState('');
  const [studentEmail, setStudentEmail] = useState('');
  const [selectedCourseType, setSelectedCourseType] = useState<'' | CourseType>('');
  const [selectedPaperId, setSelectedPaperId] = useState<string>('');
  const [courseType, setCourseType] = useState<CourseType | ''>('');
  const [paperCode, setPaperCode] = useState('');
  const [subject, setSubject] = useState('');
  const [professorName, setProfessorName] = useState('');
  const [documentType, setDocumentType] = useState<DocumentType>('Assignment');

  // File & compression state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [compressing, setCompressing] = useState(false);
  const [processedPdf, setProcessedPdf] = useState<ProcessedPdfResponse | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  // Submit & UI state
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error' | 'warning'; text: string; receiptId?: string } | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [previewSubmission, setPreviewSubmission] = useState<AssignmentSubmission | null>(null);
  const [confirmSaveOpen, setConfirmSaveOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AssignmentSubmission | null>(null);

  // Subscribe immediately to active catalog collections (no login required)
  useEffect(() => {
    setLoadingData(true);

    const unsubSessions = onSnapshot(
      query(collection(db, 'sessions'), where('status', '==', 'active')),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AcademicSession);
        list.sort((a, b) => {
          const driveDiff = (b.driveFolderId ? 1 : 0) - (a.driveFolderId ? 1 : 0);
          return driveDiff !== 0 ? driveDiff : a.name.localeCompare(b.name);
        });
        const seenNames = new Set<string>();
        const deduped = list.filter((s) => {
          const key = s.name.trim().toLowerCase();
          if (seenNames.has(key)) return false;
          seenNames.add(key);
          return true;
        });
        deduped.sort((a, b) => a.name.localeCompare(b.name));
        setSessions(deduped);
        setLoadingData(false);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'sessions')
    );

    const unsubSemesters = onSnapshot(
      query(collection(db, 'semesters'), where('status', '==', 'active')),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AcademicSemester);
        list.sort((a, b) => {
          const driveDiff = (b.driveFolderId ? 1 : 0) - (a.driveFolderId ? 1 : 0);
          return driveDiff !== 0 ? driveDiff : a.name.localeCompare(b.name);
        });
        const seenKeys = new Set<string>();
        const seenFolders = new Set<string>();
        const deduped = list.filter((sem) => {
          const folderKey = (sem.driveFolderId || '').trim();
          const level = sem.academicLevel || 'UG';
          const track = level === 'UG' ? (sem.ugTrack || '') : '';
          const logicalKey = [
            sem.sessionName.trim().toLowerCase(),
            sem.name.trim().toLowerCase(),
            (sem.semesterParity || 'Odd').toLowerCase(),
            level.toLowerCase(),
            track.toLowerCase(),
          ].join('|');
          if ((folderKey && seenFolders.has(folderKey)) || seenKeys.has(logicalKey)) {
            return false;
          }
          if (folderKey) seenFolders.add(folderKey);
          seenKeys.add(logicalKey);
          return true;
        });
        deduped.sort((a, b) => a.name.localeCompare(b.name));
        setSemesters(deduped);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'semesters')
    );

    const unsubPapers = onSnapshot(
      query(collection(db, 'papers'), where('status', '==', 'active')),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AcademicPaper);
        list.sort((a, b) => a.paperCodeAndName.localeCompare(b.paperCodeAndName));
        setPapers(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'papers')
    );

    const unsubProfessors = onSnapshot(
      collection(db, 'professors'),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AcademicProfessor);
        list.sort((a, b) => a.name.localeCompare(b.name));
        setProfessors(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'professors')
    );

    return () => {
      unsubSessions();
      unsubSemesters();
      unsubPapers();
      unsubProfessors();
    };
  }, []);

  // Subscribe to each tracked student submission receipt in real time (no login required)
  const receiptIdsKey = useMemo(() => receipts.map((r) => r.submissionId).join(','), [receipts]);

  useEffect(() => {
    const ids = receiptIdsKey ? receiptIdsKey.split(',').filter(Boolean) : [];
    if (ids.length === 0) {
      setTrackedSubsMap({});
      return;
    }

    const unsubs = ids.map((subId) =>
      onSnapshot(
        doc(db, 'submissions', subId),
        (snap) => {
          if (snap.exists()) {
            setTrackedSubsMap((prev) => ({
              ...prev,
              [subId]: { id: snap.id, ...snap.data() } as AssignmentSubmission,
            }));
          } else {
            setTrackedSubsMap((prev) => {
              if (!(subId in prev)) return prev;
              const next = { ...prev };
              delete next[subId];
              return next;
            });
            setReceipts((prev) => {
              if (!prev.some((r) => r.submissionId === subId)) return prev;
              const nextList = prev.filter((r) => r.submissionId !== subId);
              saveStoredReceipts(nextList);
              return nextList;
            });
          }
        },
        () => {
          // Ignore deleted/inaccessible stale receipt IDs gracefully
        }
      )
    );

    return () => {
      unsubs.forEach((u) => u());
    };
  }, [receiptIdsKey]);

  // If an authenticated Google user is also signed in, include any submissions tied to their UID
  useEffect(() => {
    if (!user || !user.emailVerified) {
      setSignedInSubs([]);
      return;
    }
    const unsub = onSnapshot(
      query(collection(db, 'submissions'), where('ownerUid', '==', user.uid)),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AssignmentSubmission);
        setSignedInSubs(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'submissions')
    );
    return () => unsub();
  }, [user]);

  // Combine tracked receipt submissions + signed-in user submissions (deduped)
  const submissions = useMemo(() => {
    const merged = new Map<string, AssignmentSubmission>();
    for (const sub of signedInSubs) merged.set(sub.id, sub);
    for (const sub of Object.values(trackedSubsMap)) merged.set(sub.id, sub);
    const list = Array.from(merged.values());
    list.sort((a, b) => {
      const tA = (a.updatedAt as { seconds?: number })?.seconds ?? 0;
      const tB = (b.updatedAt as { seconds?: number })?.seconds ?? 0;
      return tB - tA;
    });
    return list;
  }, [trackedSubsMap, signedInSubs]);

  const submissionsRef = useRef<AssignmentSubmission[]>(submissions);
  useEffect(() => {
    submissionsRef.current = submissions;
  }, [submissions]);

  const driveVerifyBusyRef = useRef(false);
  const lastDriveVerifyEpochRef = useRef(0);

  // When Google Drive authorization is active on the Student Portal, verify tracked Drive files
  // so files deleted from Google Drive are removed from Firestore and the submissions list automatically.
  const trackedDriveIdsKey = useMemo(
    () =>
      Array.from(
        new Set(
          submissions
            .map((s) => (s.driveFileId || '').trim())
            .filter(Boolean)
        )
      )
        .sort()
        .join(','),
    [submissions]
  );

  useEffect(() => {
    if (!user || (!hasDriveToken && !serverDriveConfigured) || !trackedDriveIdsKey) return;

    const verifyDeletedDriveFiles = async () => {
      if (driveVerifyBusyRef.current) return;
      const currentSubs = submissionsRef.current;
      const trackedIds = Array.from(
        new Set(currentSubs.map((s) => (s.driveFileId || '').trim()).filter(Boolean))
      ).slice(0, 500);
      if (trackedIds.length === 0) return;

      driveVerifyBusyRef.current = true;
      try {
        const res = await syncFilesFromDrive({
          verifyOnly: true,
          trackedDriveFileIds: trackedIds,
        });
        lastDriveVerifyEpochRef.current = Date.now();

        const deletedIdSet = new Set(res.deletedDriveFileIds || []);
        if (deletedIdSet.size === 0) return;

        const removedSubIds = new Set<string>();
        const toDelete = submissionsRef.current.filter((sub) => {
          const dId = (sub.driveFileId || '').trim();
          return Boolean(dId && deletedIdSet.has(dId));
        });
        await Promise.all(
          toDelete.map(async (sub) => {
            try {
              await deleteDoc(doc(db, 'submissions', sub.id));
              removedSubIds.add(sub.id);
            } catch {
              // Skip if Firestore rules restrict deletion (e.g. finalized by admin for non-admin user)
            }
          })
        );

        if (removedSubIds.size > 0) {
          setSignedInSubs((prev) => prev.filter((s) => !removedSubIds.has(s.id)));
          setTrackedSubsMap((prev) => {
            const next = { ...prev };
            let changed = false;
            for (const id of removedSubIds) {
              if (id in next) {
                delete next[id];
                changed = true;
              }
            }
            return changed ? next : prev;
          });
          setReceipts((prev) => {
            const nextList = prev.filter((r) => !removedSubIds.has(r.submissionId));
            if (nextList.length !== prev.length) {
              saveStoredReceipts(nextList);
              return nextList;
            }
            return prev;
          });
          setEditingId((prev) => (prev && removedSubIds.has(prev) ? null : prev));
          setPreviewSubmission((prev) => (prev && removedSubIds.has(prev.id) ? null : prev));
        }
      } catch {
        // Silent background verification failure
      } finally {
        driveVerifyBusyRef.current = false;
      }
    };

    const initialTimer = window.setTimeout(() => {
      void verifyDeletedDriveFiles();
    }, 600);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void verifyDeletedDriveFiles();
      }
    }, 20_000);

    const triggerOnReturn = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastDriveVerifyEpochRef.current >= 3_000) {
        void verifyDeletedDriveFiles();
      }
    };
    window.addEventListener('focus', triggerOnReturn);
    document.addEventListener('visibilitychange', triggerOnReturn);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalId);
      window.removeEventListener('focus', triggerOnReturn);
      document.removeEventListener('visibilitychange', triggerOnReturn);
    };
  }, [user, hasDriveToken, serverDriveConfigured, trackedDriveIdsKey]);

  // Map stagedFileId -> vaultToken from stored receipts
  const vaultTokenByFileId = useMemo(() => {
    const map: Record<string, string> = {};
    for (const r of receipts) {
      if (r.vaultTokens) {
        Object.assign(map, r.vaultTokens);
      }
    }
    return map;
  }, [receipts]);

  const upsertReceipt = (submissionId: string, stagedFileId?: string, vaultToken?: string) => {
    setReceipts((prev) => {
      const existing = prev.find((r) => r.submissionId === submissionId);
      const nextTokens = { ...(existing?.vaultTokens || {}) };
      if (stagedFileId && vaultToken) {
        nextTokens[stagedFileId] = vaultToken;
      }
      const nextList = existing
        ? prev.map((r) => (r.submissionId === submissionId ? { submissionId, vaultTokens: nextTokens } : r))
        : [{ submissionId, vaultTokens: nextTokens }, ...prev];
      saveStoredReceipts(nextList);
      return nextList;
    });
  };

  const removeReceipt = (submissionId: string) => {
    setReceipts((prev) => {
      const nextList = prev.filter((r) => r.submissionId !== submissionId);
      saveStoredReceipts(nextList);
      return nextList;
    });
    setTrackedSubsMap((prev) => {
      const next = { ...prev };
      delete next[submissionId];
      return next;
    });
  };

  // Auto-select first active session when loaded
  useEffect(() => {
    if (!editingId && !sessionId && sessions.length > 0) {
      setSessionId(sessions[0].id);
    }
  }, [sessions, editingId, sessionId]);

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

  const availablePapersForSemester = useMemo(
    () => papers.filter((p) => p.sessionId === sessionId && p.semesterId === semesterId),
    [papers, sessionId, semesterId]
  );

  const selectedSemester = useMemo(
    () => semesters.find((s) => s.id === semesterId),
    [semesters, semesterId]
  );
  const isPgStudent = selectedSemester?.academicLevel === 'PG';

  useEffect(() => {
    if (isPgStudent) {
      setSelectedCourseType('');
      setCourseType('');
    }
  }, [isPgStudent]);

  const filteredPapersForSemester = useMemo(() => {
    if (isPgStudent) return availablePapersForSemester;
    if (!selectedCourseType) return [];
    return availablePapersForSemester.filter(
      (p) => (p.courseType || '').toUpperCase() === selectedCourseType
    );
  }, [availablePapersForSemester, selectedCourseType, isPgStudent]);

  useEffect(() => {
    if (selectedPaperId && !filteredPapersForSemester.some((p) => p.id === selectedPaperId)) {
      setSelectedPaperId('');
    }
  }, [filteredPapersForSemester, selectedPaperId]);

  const editingSubmission = useMemo(
    () => submissions.find((s) => s.id === editingId) || null,
    [submissions, editingId]
  );

  const duplicateFileInFolder = useMemo(() => {
    const candidateName = (processedPdf?.fileName || editingSubmission?.fileName || '').trim().toLowerCase();
    if (!candidateName || !sessionId || !semesterId || !subject.trim()) return null;

    const matchedPaper =
      availablePapersForSemester.find((p) => p.id === selectedPaperId) ||
      availablePapersForSemester.find(
        (p) => p.paperCodeAndName === subject.trim() || (paperCode.trim() && p.paperCode === paperCode.trim())
      );
    const targetParentFolderId = (matchedPaper?.driveFolderId || '').trim();
    const selectedSession = sessions.find((sess) => sess.id === sessionId);
    const ancestorFolderIds = new Set(
      [selectedSession?.driveFolderId, selectedSemester?.driveFolderId]
        .map((id) => (id || '').trim())
        .filter(Boolean)
    );
    const targetSubjectLower = subject.trim().toLowerCase();
    const targetPaperCodeLower = paperCode.trim().toLowerCase();
    const targetCourseType = (courseType || matchedPaper?.courseType || '').trim().toUpperCase();
    const candidateDriveName = buildDriveFileName(universityRollNo, studentName, candidateName).toLowerCase();

    return (
      submissions.find((s) => {
        if (editingId && s.id === editingId) return false;

        const existingParentFolderId = (s.driveFolderId || '').trim();
        let sameParentFolder = false;

        if (targetParentFolderId && existingParentFolderId) {
          // Strict immediate parent Drive folder match only (never ancestor or sibling folders)
          sameParentFolder = existingParentFolderId === targetParentFolderId;
        } else {
          // Never flag a file stored in an ancestor folder (e.g. Session or Semester folder) as a duplicate in this paper folder
          if (existingParentFolderId && ancestorFolderIds.has(existingParentFolderId) && s.driveSyncStatus === 'synced') {
            return false;
          }
          if (s.sessionId !== sessionId || s.semesterId !== semesterId) return false;
          const existingCourseType = (s.courseType || '').trim().toUpperCase();
          if (targetCourseType !== existingCourseType) return false;
          sameParentFolder =
            (Boolean(targetPaperCodeLower) &&
              (s.paperCode || '').trim().toLowerCase() === targetPaperCodeLower) ||
            s.subject.trim().toLowerCase() === targetSubjectLower;
        }

        if (!sameParentFolder) return false;

        const existingNameLower = s.fileName.trim().toLowerCase();
        const existingDriveName = buildDriveFileName(s.universityRollNo, s.studentName, s.fileName).toLowerCase();

        return (
          existingNameLower === candidateName ||
          existingNameLower === candidateDriveName ||
          existingDriveName === candidateDriveName
        );
      }) || null
    );
  }, [
    processedPdf,
    editingSubmission,
    editingId,
    sessionId,
    semesterId,
    sessions,
    selectedSemester,
    subject,
    paperCode,
    courseType,
    universityRollNo,
    studentName,
    selectedPaperId,
    availablePapersForSemester,
    submissions,
  ]);

  const filteredSubmissions = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return submissions;
    return submissions.filter(
      (s) =>
        s.id.toLowerCase().includes(q) ||
        s.studentName.toLowerCase().includes(q) ||
        s.subject.toLowerCase().includes(q) ||
        (s.courseType || '').toLowerCase().includes(q) ||
        (s.paperCode || '').toLowerCase().includes(q) ||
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
    setSelectedCourseType('');
    setSelectedPaperId('');
    setCourseType('');
    setPaperCode('');
    setSubject('');
    setProfessorName('');
    setDocumentType('Assignment');
    setProcessedPdf(null);
    setFileError(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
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
    setStudentEmail(sub.ownerEmail || '');
    const matchedPaper = papers.find(
      (p) =>
        p.sessionId === sub.sessionId &&
        p.semesterId === sub.semesterId &&
        (p.paperCodeAndName === sub.subject || (sub.paperCode && p.paperCode === sub.paperCode))
    );
    const resolvedCategory = (sub.courseType || matchedPaper?.courseType || '') as '' | CourseType;
    setCourseType(resolvedCategory);
    setPaperCode(sub.paperCode || '');
    setSelectedCourseType(resolvedCategory);
    setSelectedPaperId(matchedPaper ? matchedPaper.id : '');
    setSubject(sub.subject);
    setProfessorName(sub.professorName);
    setDocumentType(sub.documentType);
    setProcessedPdf(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleLookupReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = receiptLookup.trim();
    if (!id) return;
    if (!LIMITS.ID_PATTERN.test(id) || id.length < 20 || id.length > LIMITS.ID_MAX) {
      setFeedback({ kind: 'error', text: 'Enter a valid Submission Receipt ID (e.g. sub_...).' });
      return;
    }

    setLookupBusy(true);
    setFeedback(null);
    try {
      const snap = await getDoc(doc(db, 'submissions', id));
      if (!snap.exists()) {
        setFeedback({ kind: 'error', text: `No submission found for Receipt ID "${id}".` });
        return;
      }
      upsertReceipt(id);
      setReceiptLookup('');
      setFeedback({ kind: 'success', text: `Loaded submission record "${id}" into your list.` });
    } catch {
      setFeedback({ kind: 'error', text: 'Unable to retrieve that Receipt ID. Check the code and try again.' });
    } finally {
      setLookupBusy(false);
    }
  };

  const handleCopyReceipt = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(id);
      setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 2000);
    } catch {
      // Fallback ignored if clipboard blocked
    }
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
    if (studentEmail.trim().length > LIMITS.EMAIL_MAX) {
      return 'Email address is too long.';
    }
    if (!isPgStudent && !selectedCourseType) {
      return 'Please select a Course Category (MAJOR, MINOR, SEC, or MDC).';
    }
    if (subject.trim().length < LIMITS.SUBJECT_MIN || subject.trim().length > LIMITS.SUBJECT_MAX) {
      return 'Please choose a configured paper.';
    }
    if (professorName.trim().length < LIMITS.PROFESSOR_MIN || professorName.trim().length > LIMITS.PROFESSOR_MAX) {
      return 'Please select a faculty member.';
    }
    if (!editingId && !processedPdf) {
      return 'Please upload and process a PDF document before submitting.';
    }
    return null;
  };

  const executeSaveSubmission = async () => {
    const validationErr = validateFields();
    if (validationErr) {
      setFeedback({ kind: 'error', text: validationErr });
      return;
    }

    if (duplicateFileInFolder) {
      setFeedback({
        kind: 'warning',
        text: `Warning: file already exist ("${duplicateFileInFolder.fileName}") in this folder. Please rename your file or edit the existing submission.`,
      });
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
      const normalizedEmail = (studentEmail.trim() || user?.email || '').toLowerCase().slice(0, LIMITS.EMAIL_MAX);
      const canAutoUploadToDrive = Boolean(serverDriveConfigured || hasDriveToken);

      const baseFileName = processedPdf?.fileName || editingSubmission?.fileName || 'submission.pdf';
      const driveTargetName = buildDriveFileName(universityRollNo, studentName, baseFileName);
      const targetParity: SemesterParity | '' =
        targetSemester.semesterParity === 'Odd' || targetSemester.semesterParity === 'Even'
          ? targetSemester.semesterParity
          : '';

      const matchedPaper =
        availablePapersForSemester.find((p) => p.id === selectedPaperId) ||
        availablePapersForSemester.find(
          (p) => p.paperCodeAndName === subject.trim() || (paperCode.trim() && p.paperCode === paperCode.trim())
        );

      const resolvePaperDriveFolder = async (): Promise<string> => {
        if (matchedPaper?.driveFolderId) {
          return matchedPaper.driveFolderId;
        }

        let semesterFolderId = targetSemester.driveFolderId || '';
        if (!semesterFolderId) {
          let sessionFolderId = targetSession.driveFolderId || '';
          if (!sessionFolderId) {
            const rootFolder = await ensureDriveFolder(CENTRAL_DRIVE_ROOT_FOLDER);
            const sessionFolder = await ensureDriveFolder(targetSession.name, rootFolder.id);
            sessionFolderId = sessionFolder.id;
          }
          const semesterFolder = await ensureDriveFolder(targetSemester.name, sessionFolderId);
          semesterFolderId = semesterFolder.id;
        }

        let targetParentId = semesterFolderId;
        if (targetSemester.academicLevel !== 'PG') {
          const courseCategory = courseType || matchedPaper?.courseType || 'MAJOR';
          const categoryFolder = await ensureDriveFolder(courseCategory, targetParentId);
          targetParentId = categoryFolder.id;
        }
        const pCode = (matchedPaper?.paperCode || paperCode.trim() || 'PAPER').trim();
        const rawSubject = subject.trim();
        const prefix = `${pCode} — `;
        const pName =
          matchedPaper?.paperName ||
          (rawSubject.startsWith(prefix) ? rawSubject.slice(prefix.length).trim() : rawSubject) ||
          'Subject';
        const paperFolder = await ensureDriveFolder(`(${pCode}, ${pName})`, targetParentId);
        return paperFolder.id;
      };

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
          if (editingSubmission.stagedFileId && editingSubmission.stagedFileId !== processedPdf.stagedFileId) {
            const oldToken = vaultTokenByFileId[editingSubmission.stagedFileId];
            await deleteVaultFile(editingSubmission.stagedFileId, null, oldToken).catch(() => undefined);
            await deleteDoc(doc(db, 'stagedPdfs', editingSubmission.stagedFileId)).catch(() => undefined);
          }
          stagedFileId = processedPdf.stagedFileId;
          originalSizeBytes = processedPdf.originalSizeBytes;
          compressedSizeBytes = processedPdf.compressedSizeBytes;
          wasCompressed = processedPdf.wasCompressed;

          if (canAutoUploadToDrive) {
            const paperFolderId = await resolvePaperDriveFolder();
            const driveRes = await uploadStagedToDrive({
              stagedFileId,
              folderId: paperFolderId,
              targetFileName: driveTargetName,
              studentEmail: normalizedEmail,
              existingDriveFileId:
                editingSubmission.semesterId === targetSemester.id && editingSubmission.driveFolderId === paperFolderId
                  ? editingSubmission.driveFileId
                  : undefined,
              pdfBase64: processedPdf.pdfBase64,
            });
            driveFileId = driveRes.driveFileId;
            driveFolderId = paperFolderId;
            driveWebViewLink = driveRes.driveWebViewLink;
            driveSyncStatus = 'synced';
            fileName = driveTargetName;
          } else {
            fileName = driveTargetName;
            driveSyncStatus = 'pending_drive_sync';
          }
        }

        const updatePayload: Record<string, unknown> = {
          studentName: studentName.trim(),
          collegeRollNo: collegeRollNo.trim(),
          universityRollNo: universityRollNo.trim(),
          ownerEmail: normalizedEmail,
          subject: subject.trim(),
          courseType: courseType || '',
          paperCode: paperCode.trim().slice(0, LIMITS.PAPER_CODE_MAX),
          semesterParity: targetParity,
          academicLevel: targetSemester.academicLevel || 'UG',
          ugTrack: targetSemester.ugTrack || '',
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
        };

        const subRef = doc(db, 'submissions', editingSubmission.id);
        try {
          if (processedPdf && driveSyncStatus === 'pending_drive_sync' && processedPdf.pdfBase64) {
            const rawBytes = base64ToUint8Array(processedPdf.pdfBase64);
            const batch = writeBatch(db);
            batch.update(subRef, updatePayload);
            batch.set(doc(db, 'stagedPdfs', stagedFileId), {
              submissionId: editingSubmission.id,
              fileName: fileName.slice(0, 200),
              sizeBytes: rawBytes.length,
              pdfBytes: Bytes.fromUint8Array(rawBytes),
              createdAt: serverTimestamp(),
            });
            await batch.commit();
          } else {
            await updateDoc(subRef, updatePayload);
            if (driveSyncStatus === 'synced' && stagedFileId) {
              await deleteDoc(doc(db, 'stagedPdfs', stagedFileId)).catch(() => undefined);
            }
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, `submissions/${editingSubmission.id}`);
        }

        upsertReceipt(editingSubmission.id, processedPdf?.stagedFileId, processedPdf?.vaultToken);
        setFeedback({
          kind: 'success',
          text:
            driveSyncStatus === 'synced'
              ? 'Submission updated and uploaded to Google Drive.'
              : 'Submission updated and saved.',
          receiptId: editingSubmission.id,
        });
        resetForm();
      } else if (processedPdf) {
        let driveFileId = '';
        let driveFolderId = matchedPaper?.driveFolderId || '';
        let driveWebViewLink = '';
        let driveSyncStatus: 'synced' | 'pending_drive_sync' = 'pending_drive_sync';

        if (canAutoUploadToDrive) {
          const paperFolderId = await resolvePaperDriveFolder();
          const driveRes = await uploadStagedToDrive({
            stagedFileId: processedPdf.stagedFileId,
            folderId: paperFolderId,
            targetFileName: driveTargetName,
            studentEmail: normalizedEmail,
            pdfBase64: processedPdf.pdfBase64,
          });
          driveFileId = driveRes.driveFileId;
          driveFolderId = paperFolderId;
          driveWebViewLink = driveRes.driveWebViewLink;
          driveSyncStatus = 'synced';
        }

        const submissionId = generateHighEntropyId('sub');
        const ownerUid = user?.uid || getOrCreateDeviceOwnerUid();
        const newDocRef = doc(db, 'submissions', submissionId);
        const submissionDocPayload = {
          ownerUid,
          ownerEmail: normalizedEmail,
          studentName: studentName.trim(),
          collegeRollNo: collegeRollNo.trim(),
          universityRollNo: universityRollNo.trim(),
          subject: subject.trim(),
          courseType: courseType || '',
          paperCode: paperCode.trim().slice(0, LIMITS.PAPER_CODE_MAX),
          semesterParity: targetParity,
          academicLevel: targetSemester.academicLevel || 'UG',
          ugTrack: targetSemester.ugTrack || '',
          professorName: professorName.trim(),
          documentType,
          sessionId: targetSession.id,
          semesterId: targetSemester.id,
          sessionName: targetSession.name,
          semesterName: targetSemester.name,
          fileName: driveTargetName,
          originalSizeBytes: processedPdf.originalSizeBytes,
          compressedSizeBytes: processedPdf.compressedSizeBytes,
          wasCompressed: processedPdf.wasCompressed,
          stagedFileId: processedPdf.stagedFileId,
          driveFileId,
          driveFolderId,
          driveWebViewLink,
          driveSyncStatus,
          status: 'submitted' as const,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };

        try {
          if (driveSyncStatus === 'pending_drive_sync' && processedPdf.pdfBase64) {
            const rawBytes = base64ToUint8Array(processedPdf.pdfBase64);
            const batch = writeBatch(db);
            batch.set(newDocRef, submissionDocPayload);
            batch.set(doc(db, 'stagedPdfs', processedPdf.stagedFileId), {
              submissionId,
              fileName: driveTargetName.slice(0, 200),
              sizeBytes: rawBytes.length,
              pdfBytes: Bytes.fromUint8Array(rawBytes),
              createdAt: serverTimestamp(),
            });
            await batch.commit();
          } else {
            await setDoc(newDocRef, submissionDocPayload);
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, `submissions/${submissionId}`);
        }

        upsertReceipt(submissionId, processedPdf.stagedFileId, processedPdf.vaultToken);
        setFeedback({
          kind: 'success',
          text:
            driveSyncStatus === 'synced'
              ? 'Assignment uploaded directly to Google Drive.'
              : 'Assignment uploaded and saved.',
          receiptId: submissionId,
        });
        resetForm();
      }
    } catch (err: unknown) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'FILE_ALREADY_EXISTS')) {
        setFeedback({
          kind: 'warning',
          text: 'Warning: file already exist in this folder. Please rename your PDF file before uploading.',
        });
      } else {
        setFeedback({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Unable to save submission.',
        });
      }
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
    if (duplicateFileInFolder) {
      setFeedback({
        kind: 'warning',
        text: `Warning: file already exist ("${duplicateFileInFolder.fileName}") in this folder. Please rename your file or edit the existing submission.`,
      });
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
      if (deleteTarget.driveFileId && (hasDriveToken || serverDriveConfigured)) {
        await deleteDriveFile(deleteTarget.driveFileId).catch(() => undefined);
      }
      if (deleteTarget.stagedFileId) {
        const token = vaultTokenByFileId[deleteTarget.stagedFileId];
        await deleteVaultFile(deleteTarget.stagedFileId, null, token).catch(() => undefined);
        await deleteDoc(doc(db, 'stagedPdfs', deleteTarget.stagedFileId)).catch(() => undefined);
      }
      try {
        await deleteDoc(doc(db, 'submissions', deleteTarget.id));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `submissions/${deleteTarget.id}`);
      }
      removeReceipt(deleteTarget.id);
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

  return (
    <div className="max-w-6xl mx-auto px-6 py-8 space-y-10">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-slate-200 pb-6">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            {editingSubmission ? 'Edit Submission Record' : 'Submit Assignment or Lab Report'}
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            No login required — upload PDF documents (automatically compressed to 700 KB or less) and keep your Receipt ID to edit later.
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
          className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 rounded-lg border text-sm ${
            feedback.kind === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : feedback.kind === 'warning'
              ? 'bg-amber-50 border-amber-300 text-amber-950'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              {feedback.kind === 'warning' && <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />}
              <span>{feedback.text}</span>
            </div>
            {feedback.receiptId && (
              <div className="flex items-center gap-2 text-xs">
                <span className="text-emerald-800">Receipt ID:</span>
                <span className="font-mono font-semibold text-emerald-950">{feedback.receiptId}</span>
                <button
                  type="button"
                  onClick={() => handleCopyReceipt(feedback.receiptId!)}
                  className="inline-flex items-center gap-1 text-emerald-800 underline hover:text-emerald-950 cursor-pointer"
                >
                  {copiedId === feedback.receiptId ? (
                    <>
                      <Check className="w-3 h-3" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      Copy
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-current opacity-70 hover:opacity-100 cursor-pointer self-start sm:self-center"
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
              onChange={(e) => {
                setSessionId(e.target.value);
                setSelectedCourseType('');
                setSelectedPaperId('');
                setCourseType('');
                setPaperCode('');
                setSubject('');
              }}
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
              onChange={(e) => {
                setSemesterId(e.target.value);
                setSelectedCourseType('');
                setSelectedPaperId('');
                setCourseType('');
                setPaperCode('');
                setSubject('');
              }}
              required
              disabled={availableSemesters.length === 0}
              className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700 disabled:bg-slate-50"
            >
              {availableSemesters.length === 0 && <option value="">No active semesters</option>}
              {availableSemesters.map((sem) => (
                <option key={sem.id} value={sem.id}>
                  {sem.name} ({sem.semesterParity || 'Odd'} · {sem.academicLevel || 'UG'}{sem.ugTrack ? ` - ${sem.ugTrack}` : ''})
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

        <div className={`grid grid-cols-1 ${isPgStudent ? 'md:grid-cols-1' : 'md:grid-cols-3'} gap-5 pt-1`}>
          {!isPgStudent && (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-course-type">
                Course Category *
              </label>
              <select
                id="sub-course-type"
                required
                value={selectedCourseType}
                disabled={availablePapersForSemester.length === 0}
                onChange={(e) => {
                  const nextCat = e.target.value as '' | CourseType;
                  setSelectedCourseType(nextCat);
                  setSelectedPaperId('');
                  setPaperCode('');
                  setSubject('');
                  setCourseType(nextCat);
                }}
                className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700 disabled:bg-slate-50"
              >
                <option value="">SELECT COURSE CATEGORY</option>
                {COURSE_TYPES.map((ct) => (
                  <option key={ct} value={ct}>
                    {ct}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className={isPgStudent ? 'md:col-span-1' : 'md:col-span-2'}>
            <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-paper-select">
              Configured Papers & Courses (Academic Level) *
            </label>
            <select
              id="sub-paper-select"
              required
              disabled={(!isPgStudent && !selectedCourseType) || (filteredPapersForSemester.length === 0 && !subject)}
              value={selectedPaperId || (subject ? '__legacy__' : '')}
              onChange={(e) => {
                const nextId = e.target.value;
                if (nextId === '__legacy__') return;
                setSelectedPaperId(nextId);
                const found = filteredPapersForSemester.find((p) => p.id === nextId);
                if (found) {
                  setSubject(found.paperCodeAndName);
                  setCourseType(found.courseType || selectedCourseType || '');
                  setPaperCode(found.paperCode);
                } else {
                  setSubject('');
                  setPaperCode('');
                  setCourseType(selectedCourseType);
                }
              }}
              className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700 disabled:bg-slate-50"
            >
              <option value="">
                {availablePapersForSemester.length === 0
                  ? 'No configured papers for this semester yet'
                  : !isPgStudent && !selectedCourseType
                  ? 'SELECT COURSE CATEGORY FIRST'
                  : filteredPapersForSemester.length === 0
                  ? `No configured ${selectedCourseType} papers for this semester`
                  : 'CHOOSE A CONFIGURED PAPER'}
              </option>
              {!selectedPaperId && subject && (
                <option value="__legacy__">{subject}</option>
              )}
              {filteredPapersForSemester.map((p) => {
                const levelStr = p.academicLevel ? `[${p.academicLevel}${p.ugTrack ? ` · ${p.ugTrack}` : ''}] ` : '';
                const typeStr = p.courseType ? `[${p.courseType}] ` : '';
                return (
                  <option key={p.id} value={p.id}>
                    {levelStr}{typeStr}{p.paperCodeAndName}
                  </option>
                );
              })}
            </select>
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1.5" htmlFor="sub-professor">
            Submitting to *
          </label>
          <select
            id="sub-professor"
            required
            value={professorName}
            onChange={(e) => setProfessorName(e.target.value)}
            className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
          >
            <option value="">SELECT FACULTY</option>
            {professorName && !professors.some((p) => p.name === professorName) && (
              <option value={professorName}>{professorName}</option>
            )}
            {professors.map((p) => (
              <option key={p.id} value={p.name}>
                {p.name} ({p.department})
              </option>
            ))}
          </select>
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
                  <span>{processedPdf ? `Selected: ${processedPdf.fileName}` : 'Choose PDF file'}</span>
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
                ? 'Uploading to Drive...'
                : editingSubmission
                ? 'Save Changes'
                : 'Submit Document'}
            </button>
          </div>

          {fileError && <p className="text-xs text-red-700 mt-2">{fileError}</p>}

          {duplicateFileInFolder && (
            <div className="mt-2.5 flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-50 border border-amber-300 text-xs text-amber-950">
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
              <span>
                <strong>Warning:</strong> file already exist (&ldquo;{duplicateFileInFolder.fileName}&rdquo;) in this folder. Please rename the file or edit your existing submission.
              </span>
            </div>
          )}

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

      {/* Submissions Table & Receipt Retrieval */}
      <section className="space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Your Submitted Records</h2>
            <p className="text-xs text-slate-500 mt-0.5 font-mono tabular-nums">
              {submissions.length} tracked {submissions.length === 1 ? 'submission' : 'submissions'} on this device
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <form onSubmit={handleLookupReceipt} className="flex items-center gap-1.5">
              <div className="relative">
                <KeyRound className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={receiptLookup}
                  onChange={(e) => setReceiptLookup(e.target.value)}
                  placeholder="Load by Receipt ID..."
                  className="h-9 w-52 pl-8 pr-2.5 text-xs font-mono bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                />
              </div>
              <button
                type="submit"
                disabled={lookupBusy || !receiptLookup.trim()}
                className="h-9 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {lookupBusy ? 'Loading...' : 'Load'}
              </button>
            </form>

            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search subject, roll no..."
                className="w-full h-9 pl-9 pr-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
              />
            </div>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          {loadingData && submissions.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">Loading academic catalog...</div>
          ) : filteredSubmissions.length === 0 ? (
            <div className="p-10 text-center">
              <FileCheck2 className="w-7 h-7 text-slate-300 mx-auto mb-2" />
              <p className="text-sm font-medium text-slate-800">No submissions on this device yet</p>
              <p className="text-xs text-slate-500 mt-1">
                Submit a PDF above or enter an existing Receipt ID to load and edit a previous submission.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-600">
                    <th className="py-2.5 px-4">Subject & File</th>
                    <th className="py-2.5 px-4">Student & Roll Nos</th>
                    <th className="py-2.5 px-4">Submitted to</th>
                    <th className="py-2.5 px-4">Session</th>
                    <th className="py-2.5 px-4">Semester</th>
                    <th className="py-2.5 px-4">UG / PG</th>
                    <th className="py-2.5 px-4">NEP / AEDP</th>
                    <th className="py-2.5 px-4 text-right">Size</th>
                    <th className="py-2.5 px-4">Storage & Status</th>
                    {isAdminUser && <th className="py-2.5 px-4 text-right">Actions</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-sm">
                  {filteredSubmissions.map((sub) => {
                    const locked = sub.status === 'finalized';
                    const matchedSem = semesters.find((s) => s.id === sub.semesterId);
                    const academicLevelLabel = sub.academicLevel || matchedSem?.academicLevel || '';
                    const ugTrackLabel =
                      academicLevelLabel === 'PG' ? '' : sub.ugTrack || matchedSem?.ugTrack || '';
                    return (
                      <tr key={sub.id} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900">{sub.subject}</div>
                          <div className="text-xs text-slate-500 truncate max-w-[240px]">
                            {sub.courseType ? `${sub.courseType} · ` : ''}
                            {sub.documentType} · {sub.fileName}
                          </div>
                          <div className="flex items-center gap-1.5 text-[11px] font-mono text-slate-400 mt-0.5">
                            <span>{sub.id}</span>
                            <button
                              type="button"
                              onClick={() => handleCopyReceipt(sub.id)}
                              title="Copy Receipt ID"
                              className="text-slate-400 hover:text-blue-700 cursor-pointer"
                            >
                              {copiedId === sub.id ? <Check className="w-3 h-3 text-emerald-700" /> : <Copy className="w-3 h-3" />}
                            </button>
                          </div>
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-700">
                          <div className="font-medium text-slate-900">{sub.studentName}</div>
                          <div className="font-mono tabular-nums text-slate-500">
                            Col: {sub.collegeRollNo} · Uni: {sub.universityRollNo}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-slate-700">{sub.professorName}</td>
                        <td className="py-3 px-4 text-xs text-slate-700 whitespace-nowrap">
                          {sub.sessionName}
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-700 whitespace-nowrap">
                          {sub.semesterName}
                          {sub.semesterParity ? ` (${sub.semesterParity})` : ''}
                        </td>
                        <td className="py-3 px-4 text-xs font-medium text-slate-700 whitespace-nowrap">
                          {academicLevelLabel || '—'}
                        </td>
                        <td className="py-3 px-4 text-xs font-medium text-slate-700 whitespace-nowrap">
                          {ugTrackLabel || '—'}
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
                            {sub.driveSyncStatus === 'synced' ? 'Stored in Drive' : 'Saved'}
                          </div>
                          <div className="text-slate-500 capitalize">{sub.status}</div>
                        </td>
                        {isAdminUser && (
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
                        )}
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
        vaultToken={previewSubmission ? vaultTokenByFileId[previewSubmission.stagedFileId] : null}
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
