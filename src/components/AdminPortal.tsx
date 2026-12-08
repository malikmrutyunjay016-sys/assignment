import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bytes,
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { User } from 'firebase/auth';
import ExcelJS from 'exceljs';
import {
  AlertTriangle,
  CheckCircle2,
  CloudDownload,
  CloudUpload,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileSpreadsheet,
  FolderPlus,
  KeyRound,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import {
  ApiError,
  deleteDriveFile,
  deleteVaultFile,
  ensureDriveFolder,
  getAdminStatus,
  getDriveServerStatus,
  loginAdmin,
  loginAdminWithGoogle,
  registerAdminWithKeyword,
  setupAdminCredentials,
  syncFilesFromDrive,
  uint8ArrayToBase64,
  uploadStagedToDrive,
} from '../lib/api';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  ACADEMIC_LEVELS,
  AcademicLevel,
  AcademicPaper,
  AcademicProfessor,
  AcademicSemester,
  AcademicSession,
  AssignmentSubmission,
  buildDriveFileName,
  CENTRAL_DRIVE_EMAIL,
  CENTRAL_DRIVE_ROOT_FOLDER,
  COURSE_TYPES,
  CourseType,
  DriveConfiguration,
  formatBytes,
  isBootstrappedAdminEmail,
  LIMITS,
  safeExternalUrl,
  SEMESTER_NAME_OPTIONS,
  SEMESTER_PARITIES,
  SemesterParity,
  StudentRosterEntry,
  SubmissionStatus,
  UgTrack,
  UG_TRACKS,
} from '../types/portal';
import { ConfirmDialog } from './ConfirmDialog';
import { GoogleSignInButton } from './GoogleSignInButton';
import { PdfPreviewModal } from './PdfPreviewModal';

interface AdminPortalProps {
  user: User | null;
  hasDriveToken: boolean;
  signingIn: boolean;
  onGoogleSignIn: () => Promise<boolean>;
  adminToken: string | null;
  adminId: string | null;
  onAdminAuthenticated: (token: string, id: string) => void;
  onAdminLogout: () => void;
}

type AdminTab = 'sessions' | 'papers' | 'students' | 'submissions' | 'professors';

interface ParsedExcelStudent {
  name: string;
  collegeRollNo: string;
  universityRollNo: string;
  email: string;
  department: string;
}

function normalizeHeader(h: string): string {
  return h.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function pickColumn(row: Record<string, unknown>, candidates: string[]): string {
  const keys = Object.keys(row);
  for (const cand of candidates) {
    const found = keys.find((k) => normalizeHeader(k) === cand);
    if (found && row[found] !== undefined && row[found] !== null) {
      return String(row[found]).trim();
    }
  }
  return '';
}

export function AdminPortal({
  user,
  hasDriveToken,
  signingIn,
  onGoogleSignIn,
  adminToken,
  adminId,
  onAdminAuthenticated,
  onAdminLogout,
}: AdminPortalProps) {
  // Admin Auth UI state
  const [authLoading, setAuthLoading] = useState(true);
  const [adminConfigured, setAdminConfigured] = useState(true);
  const [envManaged, setEnvManaged] = useState(false);
  const [keywordRegistrationEnabled, setKeywordRegistrationEnabled] = useState(false);
  const [registerMode, setRegisterMode] = useState(false);
  const [setupKeyword, setSetupKeyword] = useState('');
  const [inputAdminId, setInputAdminId] = useState('');
  const [inputPassword, setInputPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState(false);

  // Admin Workspace state
  const [activeTab, setActiveTab] = useState<AdminTab>('submissions');
  const [sessions, setSessions] = useState<AcademicSession[]>([]);
  const [semesters, setSemesters] = useState<AcademicSemester[]>([]);
  const [papers, setPapers] = useState<AcademicPaper[]>([]);
  const [students, setStudents] = useState<StudentRosterEntry[]>([]);
  const [submissions, setSubmissions] = useState<AssignmentSubmission[]>([]);
  const [professors, setProfessors] = useState<AcademicProfessor[]>([]);
  const [driveConfig, setDriveConfig] = useState<DriveConfiguration | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error' | 'warning'; text: string } | null>(null);

  // Professor creation state
  const [newProfName, setNewProfName] = useState('');
  const [newProfDept, setNewProfDept] = useState('Mathematics & PCB');
  const [newProfEmail, setNewProfEmail] = useState('');
  const [creatingProf, setCreatingProf] = useState(false);
  const [profSearch, setProfSearch] = useState('');

  // Session & Semester creation
  const [newSessionName, setNewSessionName] = useState('');
  const [newSessionCode, setNewSessionCode] = useState('');
  const [creatingSession, setCreatingSession] = useState(false);

  const [newSemSessionId, setNewSemSessionId] = useState('');
  const [newSemName, setNewSemName] = useState('');
  const [newSemParity, setNewSemParity] = useState<SemesterParity>('Odd');
  const [newSemAcademicLevel, setNewSemAcademicLevel] = useState<AcademicLevel>('UG');
  const [newSemUgTrack, setNewSemUgTrack] = useState<UgTrack>('NEP');
  const [creatingSemester, setCreatingSemester] = useState(false);
  const [syncingDrive, setSyncingDrive] = useState(false);
  const [autoSyncDrive, setAutoSyncDrive] = useState(true);
  const [syncingFromDrive, setSyncingFromDrive] = useState(false);
  const [lastDriveSyncAt, setLastDriveSyncAt] = useState<string | null>(null);
  const [submissionsLoaded, setSubmissionsLoaded] = useState(false);
  const syncingFromDriveRef = useRef(false);
  const initialDriveAutoSyncedRef = useRef(false);
  const lastSyncEpochRef = useRef(0);
  const latestDataRef = useRef({
    sessions,
    semesters,
    papers,
    students,
    submissions,
    driveConfig,
  });

  // Course Papers (Major/Minor/SEC/MDC + Paper Code & Name)
  const [newPaperSessionId, setNewPaperSessionId] = useState('');
  const [newPaperSemesterId, setNewPaperSemesterId] = useState('');
  const [newPaperCourseType, setNewPaperCourseType] = useState<CourseType>('MAJOR');
  const [newPaperCode, setNewPaperCode] = useState('');
  const [newPaperName, setNewPaperName] = useState('');
  const [creatingPaper, setCreatingPaper] = useState(false);
  const [paperSearch, setPaperSearch] = useState('');
  const [paperFilterSessionId, setPaperFilterSessionId] = useState('all');
  const [paperFilterParity, setPaperFilterParity] = useState<'all' | SemesterParity>('all');
  const [paperFilterCourseType, setPaperFilterCourseType] = useState<'all' | CourseType>('all');

  // Excel Student Roster import
  const excelInputRef = useRef<HTMLInputElement | null>(null);
  const [importSessionId, setImportSessionId] = useState('');
  const [importSemesterId, setImportSemesterId] = useState('');
  const [parsedRoster, setParsedRoster] = useState<ParsedExcelStudent[]>([]);
  const [importingRoster, setImportingRoster] = useState(false);
  const [studentSearch, setStudentSearch] = useState('');
  const [showAddStudent, setShowAddStudent] = useState(false);
  const [manualStudent, setManualStudent] = useState<ParsedExcelStudent>({
    name: '',
    collegeRollNo: '',
    universityRollNo: '',
    email: '',
    department: 'Mathematics & PCB',
  });

  // Submissions filters & preview
  const [subSearch, setSubSearch] = useState('');
  const [filterSessionId, setFilterSessionId] = useState('all');
  const [filterAcademicLevel, setFilterAcademicLevel] = useState<'all' | AcademicLevel>('all');
  const [filterUgTrack, setFilterUgTrack] = useState<'all' | UgTrack>('all');
  const [filterPaperName, setFilterPaperName] = useState('all');
  const [filterProfessorName, setFilterProfessorName] = useState('all');
  const [filterCourseType, setFilterCourseType] = useState<'all' | CourseType>('all');
  const [serverDriveConfigured, setServerDriveConfigured] = useState(false);
  const autoPushedPendingIdsRef = useRef<Set<string>>(new Set());
  const autoPushingPendingRef = useRef(false);

  useEffect(() => {
    let active = true;
    getDriveServerStatus().then((res) => {
      if (active) setServerDriveConfigured(Boolean(res.serverDriveConfigured));
    });
    return () => {
      active = false;
    };
  }, []);
  const [previewSubmission, setPreviewSubmission] = useState<AssignmentSubmission | null>(null);

  // Explicit Confirmation modal state
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    description: string;
    confirmLabel: string;
    destructive?: boolean;
    onConfirm: () => Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  // Load admin setup status
  useEffect(() => {
    let cancelled = false;
    async function loadStatus() {
      try {
        const status = await getAdminStatus();
        if (!cancelled) {
          setAdminConfigured(status.configured);
          setEnvManaged(status.envManaged);
          setKeywordRegistrationEnabled(Boolean(status.keywordRegistrationEnabled));
          if (status.adminIdHint) setInputAdminId(status.adminIdHint);
        }
      } catch (err) {
        if (!cancelled) {
          setAuthError(err instanceof Error ? err.message : 'Unable to check admin status.');
        }
      } finally {
        if (!cancelled) setAuthLoading(false);
      }
    }
    loadStatus();
    return () => {
      cancelled = true;
    };
  }, []);

  const isFirebaseAdmin = Boolean(user && user.emailVerified && isBootstrappedAdminEmail(user.email));
  const driveConnected = hasDriveToken || serverDriveConfigured;

  useEffect(() => {
    latestDataRef.current = {
      sessions,
      semesters,
      papers,
      students,
      submissions,
      driveConfig,
    };
  }, [sessions, semesters, papers, students, submissions, driveConfig]);

  // Subscribe to Firestore collections only when both Admin credentials AND Firebase Admin Google Auth are active
  useEffect(() => {
    if (!adminToken || !isFirebaseAdmin) {
      setSessions([]);
      setSemesters([]);
      setPapers([]);
      setStudents([]);
      setSubmissions([]);
      setProfessors([]);
      setDriveConfig(null);
      setSubmissionsLoaded(false);
      initialDriveAutoSyncedRef.current = false;
      return;
    }

    const unsubSessions = onSnapshot(
      collection(db, 'sessions'),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AcademicSession);
        list.sort((a, b) => a.name.localeCompare(b.name));
        setSessions(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'sessions')
    );

    const unsubSemesters = onSnapshot(
      collection(db, 'semesters'),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AcademicSemester);
        list.sort((a, b) => a.name.localeCompare(b.name));
        setSemesters(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'semesters')
    );

    const unsubPapers = onSnapshot(
      collection(db, 'papers'),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AcademicPaper);
        list.sort((a, b) => a.paperCodeAndName.localeCompare(b.paperCodeAndName));
        setPapers(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'papers')
    );

    const unsubStudents = onSnapshot(
      collection(db, 'students'),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as StudentRosterEntry);
        list.sort((a, b) => a.collegeRollNo.localeCompare(b.collegeRollNo));
        setStudents(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'students')
    );

    const unsubSubmissions = onSnapshot(
      collection(db, 'submissions'),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AssignmentSubmission);
        list.sort((a, b) => {
          const tA = (a.updatedAt as { seconds?: number })?.seconds ?? 0;
          const tB = (b.updatedAt as { seconds?: number })?.seconds ?? 0;
          return tB - tA;
        });
        setSubmissions(list);
        setSubmissionsLoaded(true);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'submissions')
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

    const unsubDriveCfg = onSnapshot(
      doc(db, 'driveConfig', 'central'),
      (snap) => {
        if (snap.exists()) {
          setDriveConfig(snap.data() as DriveConfiguration);
        } else {
          setDriveConfig(null);
        }
      },
      (err) => handleFirestoreError(err, OperationType.GET, 'driveConfig/central')
    );

    return () => {
      unsubSessions();
      unsubSemesters();
      unsubPapers();
      unsubStudents();
      unsubSubmissions();
      unsubProfessors();
      unsubDriveCfg();
    };
  }, [adminToken, isFirebaseAdmin]);

  // Default dropdown selections
  useEffect(() => {
    if (sessions.length > 0) {
      if (!newSemSessionId) setNewSemSessionId(sessions[0].id);
      if (!importSessionId) setImportSessionId(sessions[0].id);
      if (!newPaperSessionId) setNewPaperSessionId(sessions[0].id);
    }
  }, [sessions, newSemSessionId, importSessionId, newPaperSessionId]);

  const importSemesters = useMemo(
    () => semesters.filter((s) => s.sessionId === importSessionId),
    [semesters, importSessionId]
  );

  useEffect(() => {
    if (importSemesters.length > 0 && !importSemesters.some((s) => s.id === importSemesterId)) {
      setImportSemesterId(importSemesters[0].id);
    } else if (importSemesters.length === 0) {
      setImportSemesterId('');
    }
  }, [importSemesters, importSemesterId]);

  const paperFormSemesters = useMemo(
    () => semesters.filter((s) => s.sessionId === newPaperSessionId),
    [semesters, newPaperSessionId]
  );

  useEffect(() => {
    if (paperFormSemesters.length > 0 && !paperFormSemesters.some((s) => s.id === newPaperSemesterId)) {
      setNewPaperSemesterId(paperFormSemesters[0].id);
    } else if (paperFormSemesters.length === 0) {
      setNewPaperSemesterId('');
    }
  }, [paperFormSemesters, newPaperSemesterId]);

  const parentSemesterForForm = useMemo(
    () => semesters.find((s) => s.id === newPaperSemesterId),
    [semesters, newPaperSemesterId]
  );

  const filteredPapers = useMemo(() => {
    const q = paperSearch.trim().toLowerCase();
    return papers.filter((p) => {
      if (paperFilterSessionId !== 'all' && p.sessionId !== paperFilterSessionId) return false;
      if (paperFilterParity !== 'all' && p.semesterParity !== paperFilterParity) return false;
      if (paperFilterCourseType !== 'all' && p.courseType !== paperFilterCourseType) return false;
      if (!q) return true;
      return (
        p.paperCode.toLowerCase().includes(q) ||
        p.paperName.toLowerCase().includes(q) ||
        p.paperCodeAndName.toLowerCase().includes(q) ||
        p.sessionName.toLowerCase().includes(q) ||
        p.semesterName.toLowerCase().includes(q)
      );
    });
  }, [papers, paperSearch, paperFilterSessionId, paperFilterParity, paperFilterCourseType]);

  const pendingSyncCount = useMemo(
    () => submissions.filter((s) => s.driveSyncStatus === 'pending_drive_sync').length,
    [submissions]
  );

  const folderCatalogDedup = useMemo(() => {
    const semRefCounts = new Map<string, number>();
    const sessionRefCounts = new Map<string, number>();
    for (const p of papers) {
      semRefCounts.set(p.semesterId, (semRefCounts.get(p.semesterId) || 0) + 1);
      sessionRefCounts.set(p.sessionId, (sessionRefCounts.get(p.sessionId) || 0) + 1);
    }
    for (const sub of submissions) {
      semRefCounts.set(sub.semesterId, (semRefCounts.get(sub.semesterId) || 0) + 1);
      sessionRefCounts.set(sub.sessionId, (sessionRefCounts.get(sub.sessionId) || 0) + 1);
    }
    for (const st of students) {
      semRefCounts.set(st.semesterId, (semRefCounts.get(st.semesterId) || 0) + 1);
      sessionRefCounts.set(st.sessionId, (sessionRefCounts.get(st.sessionId) || 0) + 1);
    }
    for (const sem of semesters) {
      sessionRefCounts.set(sem.sessionId, (sessionRefCounts.get(sem.sessionId) || 0) + 1);
    }

    // Deduplicate semesters (same Drive folder ID OR same Session + Semester Name + Term + Level + Track)
    const scoredSemesters = [...semesters].sort((a, b) => {
      const scoreA =
        (semRefCounts.get(a.id) || 0) * 1000 +
        (a.driveFolderId ? 100 : 0) +
        (a.status === 'active' ? 10 : 0);
      const scoreB =
        (semRefCounts.get(b.id) || 0) * 1000 +
        (b.driveFolderId ? 100 : 0) +
        (b.status === 'active' ? 10 : 0);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.id.localeCompare(b.id);
    });

    const uniqueSemesters: AcademicSemester[] = [];
    const duplicateSemesters: Array<{ duplicate: AcademicSemester; canonical: AcademicSemester }> = [];
    const canonicalByFolderId = new Map<string, AcademicSemester>();
    const canonicalByLogicalKey = new Map<string, AcademicSemester>();

    for (const sem of scoredSemesters) {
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

      const existingCanonical =
        (folderKey ? canonicalByFolderId.get(folderKey) : undefined) ||
        canonicalByLogicalKey.get(logicalKey);

      if (existingCanonical) {
        duplicateSemesters.push({ duplicate: sem, canonical: existingCanonical });
      } else {
        uniqueSemesters.push(sem);
        if (folderKey) canonicalByFolderId.set(folderKey, sem);
        canonicalByLogicalKey.set(logicalKey, sem);
      }
    }

    uniqueSemesters.sort(
      (a, b) => a.sessionName.localeCompare(b.sessionName) || a.name.localeCompare(b.name)
    );

    // Deduplicate sessions (same Drive folder ID OR same normalized session name)
    const scoredSessions = [...sessions].sort((a, b) => {
      const scoreA =
        (sessionRefCounts.get(a.id) || 0) * 1000 +
        (a.driveFolderId ? 100 : 0) +
        (a.status === 'active' ? 10 : 0);
      const scoreB =
        (sessionRefCounts.get(b.id) || 0) * 1000 +
        (b.driveFolderId ? 100 : 0) +
        (b.status === 'active' ? 10 : 0);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.id.localeCompare(b.id);
    });

    const uniqueSessions: AcademicSession[] = [];
    const duplicateSessions: Array<{ duplicate: AcademicSession; canonical: AcademicSession }> = [];
    const sessionByFolderId = new Map<string, AcademicSession>();
    const sessionByName = new Map<string, AcademicSession>();

    for (const s of scoredSessions) {
      const folderKey = (s.driveFolderId || '').trim();
      const nameKey = s.name.trim().toLowerCase();
      const existingCanonical =
        (folderKey ? sessionByFolderId.get(folderKey) : undefined) || sessionByName.get(nameKey);
      if (existingCanonical) {
        duplicateSessions.push({ duplicate: s, canonical: existingCanonical });
      } else {
        uniqueSessions.push(s);
        if (folderKey) sessionByFolderId.set(folderKey, s);
        sessionByName.set(nameKey, s);
      }
    }

    uniqueSessions.sort((a, b) => a.name.localeCompare(b.name));

    const semesterSessionIds = new Set(uniqueSemesters.map((sem) => sem.sessionId));
    const semesterSessionNames = new Set(uniqueSemesters.map((sem) => sem.sessionName.trim().toLowerCase()));
    const uniqueStandaloneSessions = uniqueSessions.filter(
      (s) => !semesterSessionIds.has(s.id) && !semesterSessionNames.has(s.name.trim().toLowerCase())
    );

    return {
      uniqueSessions,
      duplicateSessions,
      uniqueSemesters,
      duplicateSemesters,
      uniqueStandaloneSessions,
      duplicateCount: duplicateSemesters.length + duplicateSessions.length,
    };
  }, [sessions, semesters, papers, submissions, students]);

  const filteredStudents = useMemo(() => {
    const q = studentSearch.trim().toLowerCase();
    if (!q) return students;
    return students.filter(
      (st) =>
        st.name.toLowerCase().includes(q) ||
        st.collegeRollNo.toLowerCase().includes(q) ||
        st.universityRollNo.toLowerCase().includes(q) ||
        st.email.toLowerCase().includes(q) ||
        st.sessionName.toLowerCase().includes(q) ||
        st.semesterName.toLowerCase().includes(q)
    );
  }, [students, studentSearch]);

  const submissionPaperOptions = useMemo(() => {
    const names = new Set<string>();
    for (const p of papers) {
      if (filterSessionId !== 'all' && p.sessionId !== filterSessionId) continue;
      const sem = semesters.find((s) => s.id === p.semesterId);
      const level = p.academicLevel || sem?.academicLevel || '';
      const track = level === 'PG' ? '' : p.ugTrack || sem?.ugTrack || '';
      if (filterAcademicLevel !== 'all' && level !== filterAcademicLevel) continue;
      if (filterUgTrack !== 'all' && track !== filterUgTrack) continue;
      if (filterCourseType !== 'all' && (p.courseType || '') !== filterCourseType) continue;
      const label = (p.paperCodeAndName || p.paperName || '').trim();
      if (label) names.add(label);
    }
    for (const sub of submissions) {
      if (filterSessionId !== 'all' && sub.sessionId !== filterSessionId) continue;
      const sem = semesters.find((s) => s.id === sub.semesterId);
      const level = sub.academicLevel || sem?.academicLevel || '';
      const track = level === 'PG' ? '' : sub.ugTrack || sem?.ugTrack || '';
      if (filterAcademicLevel !== 'all' && level !== filterAcademicLevel) continue;
      if (filterUgTrack !== 'all' && track !== filterUgTrack) continue;
      if (filterCourseType !== 'all' && (sub.courseType || '') !== filterCourseType) continue;
      const label = (sub.subject || '').trim();
      if (label) names.add(label);
    }
    if (filterPaperName !== 'all' && filterPaperName.trim()) {
      names.add(filterPaperName.trim());
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [
    papers,
    submissions,
    semesters,
    filterSessionId,
    filterAcademicLevel,
    filterUgTrack,
    filterCourseType,
    filterPaperName,
  ]);

  const submissionProfessorOptions = useMemo(() => {
    const names = new Set<string>();
    for (const prof of professors) {
      const n = (prof.name || '').trim();
      if (n) names.add(n);
    }
    for (const sub of submissions) {
      const n = (sub.professorName || '').trim();
      if (n) names.add(n);
    }
    if (filterProfessorName !== 'all' && filterProfessorName.trim()) {
      names.add(filterProfessorName.trim());
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [professors, submissions, filterProfessorName]);

  const filteredSubmissions = useMemo(() => {
    const q = subSearch.trim().toLowerCase();
    return submissions.filter((sub) => {
      if (filterSessionId !== 'all' && sub.sessionId !== filterSessionId) return false;
      const matchedSem = semesters.find((sem) => sem.id === sub.semesterId);
      const academicLevelLabel = sub.academicLevel || matchedSem?.academicLevel || '';
      const ugTrackLabel = academicLevelLabel === 'PG' ? '' : sub.ugTrack || matchedSem?.ugTrack || '';
      if (filterAcademicLevel !== 'all' && academicLevelLabel !== filterAcademicLevel) return false;
      if (filterUgTrack !== 'all' && ugTrackLabel !== filterUgTrack) return false;
      if (filterPaperName !== 'all' && (sub.subject || '').trim() !== filterPaperName) return false;
      if (filterProfessorName !== 'all' && (sub.professorName || '').trim() !== filterProfessorName) return false;
      if (filterCourseType !== 'all' && (sub.courseType || '') !== filterCourseType) return false;
      if (!q) return true;
      return (
        sub.studentName.toLowerCase().includes(q) ||
        sub.collegeRollNo.toLowerCase().includes(q) ||
        sub.universityRollNo.toLowerCase().includes(q) ||
        sub.subject.toLowerCase().includes(q) ||
        (sub.courseType || '').toLowerCase().includes(q) ||
        (sub.paperCode || '').toLowerCase().includes(q) ||
        sub.professorName.toLowerCase().includes(q) ||
        sub.fileName.toLowerCase().includes(q)
      );
    });
  }, [
    submissions,
    semesters,
    subSearch,
    filterSessionId,
    filterAcademicLevel,
    filterUgTrack,
    filterPaperName,
    filterProfessorName,
    filterCourseType,
  ]);

  // ============================================
  // ADMIN CREDENTIAL HANDLERS
  // ============================================
  const handleAdminAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);

    const isCreatingAccount = !adminConfigured || registerMode;
    if (isCreatingAccount) {
      if (registerMode && !setupKeyword.trim()) {
        setAuthError('Please enter the admin setup keyword.');
        return;
      }
      if (inputPassword !== confirmPassword) {
        setAuthError('Passwords do not match.');
        return;
      }
      if (inputPassword.length < 8) {
        setAuthError('Password must be at least 8 characters.');
        return;
      }
    }

    setAuthSubmitting(true);
    try {
      const res = registerMode
        ? await registerAdminWithKeyword(setupKeyword.trim(), inputAdminId.trim(), inputPassword)
        : adminConfigured
        ? await loginAdmin(inputAdminId.trim(), inputPassword)
        : await setupAdminCredentials(inputAdminId.trim(), inputPassword);
      setAdminConfigured(true);
      setRegisterMode(false);
      setSetupKeyword('');
      setInputPassword('');
      setConfirmPassword('');
      if ('notice' in res && typeof res.notice === 'string' && res.notice) {
        setFeedback({ kind: 'success', text: res.notice });
      }
      onAdminAuthenticated(res.token, res.adminId);
    } catch (err: unknown) {
      if (!registerMode && err instanceof ApiError && (err.status === 404 || err.code === 'ADMIN_NOT_CONFIGURED')) {
        setAdminConfigured(false);
        setEnvManaged(false);
      }
      setAuthError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setAuthSubmitting(false);
    }
  };

  // ============================================
  // GOOGLE DRIVE ROOT & FOLDER PROVISIONING
  // ============================================
  const ensureRootDriveFolder = async (): Promise<DriveConfiguration> => {
    if (!user?.email) throw new Error('Google sign-in required.');
    const rootFolder = await ensureDriveFolder(CENTRAL_DRIVE_ROOT_FOLDER, undefined, adminToken);
    const cfg: DriveConfiguration = {
      rootFolderId: rootFolder.id,
      rootFolderName: rootFolder.name,
      rootFolderUrl: rootFolder.webViewLink,
      connectedEmail: serverDriveConfigured ? CENTRAL_DRIVE_EMAIL : user.email.toLowerCase(),
      updatedByUid: user.uid,
      updatedAt: serverTimestamp(),
    };
    try {
      await setDoc(doc(db, 'driveConfig', 'central'), cfg);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'driveConfig/central');
    }
    return cfg;
  };

  const handleInitializeDriveRoot = async () => {
    if (!driveConnected) {
      setFeedback({
        kind: 'error',
        text: 'Central Google Drive credentials are not configured on the server.',
      });
      return;
    }
    setSyncingDrive(true);
    setFeedback(null);
    try {
      const cfg = await ensureRootDriveFolder();
      setFeedback({
        kind: 'success',
        text: `Connected central Google Drive repository "${cfg.rootFolderName}" (${cfg.connectedEmail}).`,
      });
    } catch (err: unknown) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Drive setup failed.' });
    } finally {
      setSyncingDrive(false);
    }
  };

  const provisionSessionFolder = async (session: AcademicSession): Promise<string> => {
    const rootId = driveConfig?.rootFolderId || (await ensureRootDriveFolder()).rootFolderId;
    const folder = await ensureDriveFolder(`Session ${session.name}`, rootId, adminToken);
    try {
      await updateDoc(doc(db, 'sessions', session.id), {
        driveFolderId: folder.id,
        driveFolderUrl: folder.webViewLink,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `sessions/${session.id}`);
    }
    return folder.id;
  };

  const provisionSemesterFolder = async (semester: AcademicSemester): Promise<string> => {
    const parentSession = sessions.find((s) => s.id === semester.sessionId);
    if (!parentSession) throw new Error('Parent session not found.');
    const sessionFolderId = parentSession.driveFolderId || (await provisionSessionFolder(parentSession));
    const termFolderName = semester.semesterParity === 'Even' ? 'Even Semesters' : 'Odd Semesters';
    const termFolder = await ensureDriveFolder(termFolderName, sessionFolderId, adminToken);
    const levelFolderName = semester.academicLevel || 'UG';
    const levelFolder = await ensureDriveFolder(levelFolderName, termFolder.id, adminToken);

    let targetParentFolderId = levelFolder.id;
    const effectiveUgTrack = semester.academicLevel === 'UG' && semester.ugTrack ? semester.ugTrack : '';
    if (effectiveUgTrack) {
      const trackFolder = await ensureDriveFolder(effectiveUgTrack, levelFolder.id, adminToken);
      targetParentFolderId = trackFolder.id;
    }

    const folder = await ensureDriveFolder(semester.name, targetParentFolderId, adminToken);
    try {
      await updateDoc(doc(db, 'semesters', semester.id), {
        driveFolderId: folder.id,
        driveFolderUrl: folder.webViewLink,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `semesters/${semester.id}`);
    }
    return folder.id;
  };

  // ============================================
  // SESSIONS & SEMESTERS CRUD
  // ============================================
  const handleCreateSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    const name = newSessionName.trim();
    const rawCode = newSessionCode.trim() || name.replace(/[^a-zA-Z0-9_-]/g, '-');
    if (name.length < LIMITS.SESSION_NAME_MIN || name.length > LIMITS.SESSION_NAME_MAX) {
      setFeedback({ kind: 'error', text: 'Session name must be 2–80 characters.' });
      return;
    }
    if (!LIMITS.ID_PATTERN.test(rawCode) || rawCode.length < LIMITS.SESSION_CODE_MIN || rawCode.length > LIMITS.SESSION_CODE_MAX) {
      setFeedback({ kind: 'error', text: 'Session code may only contain letters, numbers, underscores, and hyphens.' });
      return;
    }

    const existingSession = sessions.find(
      (s) =>
        s.name.trim().toLowerCase() === name.toLowerCase() ||
        s.code.trim().toLowerCase() === rawCode.toLowerCase()
    );
    if (existingSession) {
      setFeedback({
        kind: 'warning',
        text: `Warning: file already exist — Academic session "${existingSession.name}" already exists.`,
      });
      return;
    }

    setCreatingSession(true);
    setFeedback(null);
    try {
      let driveFolderId = '';
      let driveFolderUrl = '';
      if (driveConnected) {
        const rootId = driveConfig?.rootFolderId || (await ensureRootDriveFolder()).rootFolderId;
        const folder = await ensureDriveFolder(`Session ${name}`, rootId, adminToken);
        driveFolderId = folder.id;
        driveFolderUrl = folder.webViewLink;

        const sameFolderSession = sessions.find((s) => s.driveFolderId && s.driveFolderId === driveFolderId);
        if (sameFolderSession) {
          setFeedback({
            kind: 'warning',
            text: `Warning: file already exist — Drive folder for session "${sameFolderSession.name}" is already configured.`,
          });
          return;
        }
      }

      const ref = doc(collection(db, 'sessions'));
      try {
        await setDoc(ref, {
          name,
          code: rawCode,
          status: 'active',
          driveFolderId,
          driveFolderUrl,
          createdByUid: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `sessions/${ref.id}`);
      }

      setNewSessionName('');
      setNewSessionCode('');
      setFeedback({
        kind: 'success',
        text: driveFolderId
          ? `Created session "${name}" with Google Drive folder.`
          : `Created session "${name}".`,
      });
    } catch (err: unknown) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to create session.' });
    } finally {
      setCreatingSession(false);
    }
  };

  const handleCreateSemester = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    const parentSession = sessions.find((s) => s.id === newSemSessionId);
    const name = newSemName.trim();
    if (!parentSession) {
      setFeedback({ kind: 'error', text: 'Select a valid parent session first.' });
      return;
    }
    if (name.length < LIMITS.SEMESTER_NAME_MIN || name.length > LIMITS.SEMESTER_NAME_MAX) {
      setFeedback({ kind: 'error', text: 'Semester name must be 2–80 characters.' });
      return;
    }

    const effectiveUgTrack = newSemAcademicLevel === 'UG' ? newSemUgTrack : '';

    const existingSemester = semesters.find((sem) => {
      const sameSession =
        sem.sessionId === parentSession.id ||
        sem.sessionName.trim().toLowerCase() === parentSession.name.trim().toLowerCase();
      if (!sameSession) return false;
      const semLevel = sem.academicLevel || 'UG';
      const semTrack = semLevel === 'UG' ? (sem.ugTrack || '') : '';
      const semParity = sem.semesterParity || 'Odd';
      return (
        sem.name.trim().toLowerCase() === name.toLowerCase() &&
        semParity === newSemParity &&
        semLevel === newSemAcademicLevel &&
        semTrack === effectiveUgTrack
      );
    });
    if (existingSemester) {
      setFeedback({
        kind: 'warning',
        text: `Warning: file already exist — "${name}" already exists under "${parentSession.name}".`,
      });
      return;
    }

    setCreatingSemester(true);
    setFeedback(null);
    try {
      let driveFolderId = '';
      let driveFolderUrl = '';
      if (driveConnected) {
        const parentDriveId = parentSession.driveFolderId || (await provisionSessionFolder(parentSession));
        const termFolderName = newSemParity === 'Even' ? 'Even Semesters' : 'Odd Semesters';
        const termFolder = await ensureDriveFolder(termFolderName, parentDriveId, adminToken);
        const levelFolder = await ensureDriveFolder(newSemAcademicLevel, termFolder.id, adminToken);

        let targetParentId = levelFolder.id;
        if (effectiveUgTrack) {
          const trackFolder = await ensureDriveFolder(effectiveUgTrack, levelFolder.id, adminToken);
          targetParentId = trackFolder.id;
        }

        const folder = await ensureDriveFolder(name, targetParentId, adminToken);
        driveFolderId = folder.id;
        driveFolderUrl = folder.webViewLink;

        const sameFolderSemester = semesters.find(
          (sem) => sem.driveFolderId && sem.driveFolderId === driveFolderId
        );
        if (sameFolderSemester) {
          setFeedback({
            kind: 'warning',
            text: `Warning: file already exist — Drive folder for "${sameFolderSemester.name}" is already configured.`,
          });
          return;
        }
      }

      const ref = doc(collection(db, 'semesters'));
      try {
        await setDoc(ref, {
          sessionId: parentSession.id,
          sessionName: parentSession.name,
          name,
          semesterParity: newSemParity,
          academicLevel: newSemAcademicLevel,
          ugTrack: effectiveUgTrack,
          status: 'active',
          driveFolderId,
          driveFolderUrl,
          createdByUid: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `semesters/${ref.id}`);
      }

      setNewSemName('');
      const trackLabel = effectiveUgTrack ? ` (${effectiveUgTrack})` : '';
      setFeedback({
        kind: 'success',
        text: driveFolderId
          ? `Created "${name}" (${newSemParity}, ${newSemAcademicLevel}${trackLabel}) under "${parentSession.name}" with hierarchical Google Drive folders.`
          : `Created "${name}" (${newSemParity}, ${newSemAcademicLevel}${trackLabel}) under "${parentSession.name}".`,
      });
    } catch (err: unknown) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to create semester.' });
    } finally {
      setCreatingSemester(false);
    }
  };

  const handleCleanupDuplicateFolders = async () => {
    const { duplicateSemesters, duplicateSessions } = folderCatalogDedup;
    if (duplicateSemesters.length === 0 && duplicateSessions.length === 0) return;

    const batch = writeBatch(db);
    let opCount = 0;
    const MAX_BATCH_OPS = 450;

    for (const { duplicate, canonical } of duplicateSemesters) {
      for (const p of papers) {
        if (p.semesterId === duplicate.id && opCount < MAX_BATCH_OPS) {
          batch.update(doc(db, 'papers', p.id), {
            semesterId: canonical.id,
            semesterName: canonical.name,
            updatedAt: serverTimestamp(),
          });
          opCount += 1;
        }
      }
      for (const st of students) {
        if (st.semesterId === duplicate.id && opCount < MAX_BATCH_OPS) {
          batch.update(doc(db, 'students', st.id), {
            semesterId: canonical.id,
            semesterName: canonical.name,
            updatedAt: serverTimestamp(),
          });
          opCount += 1;
        }
      }
      for (const sub of submissions) {
        if (sub.semesterId === duplicate.id && opCount < MAX_BATCH_OPS) {
          batch.update(doc(db, 'submissions', sub.id), {
            semesterId: canonical.id,
            semesterName: canonical.name,
            updatedAt: serverTimestamp(),
          });
          opCount += 1;
        }
      }
      if (opCount < MAX_BATCH_OPS) {
        batch.delete(doc(db, 'semesters', duplicate.id));
        opCount += 1;
      }
    }

    for (const { duplicate, canonical } of duplicateSessions) {
      for (const sem of semesters) {
        if (sem.sessionId === duplicate.id && !duplicateSemesters.some((d) => d.duplicate.id === sem.id) && opCount < MAX_BATCH_OPS) {
          batch.update(doc(db, 'semesters', sem.id), {
            sessionId: canonical.id,
            sessionName: canonical.name,
            updatedAt: serverTimestamp(),
          });
          opCount += 1;
        }
      }
      for (const p of papers) {
        if (p.sessionId === duplicate.id && opCount < MAX_BATCH_OPS) {
          batch.update(doc(db, 'papers', p.id), {
            sessionId: canonical.id,
            sessionName: canonical.name,
            updatedAt: serverTimestamp(),
          });
          opCount += 1;
        }
      }
      for (const st of students) {
        if (st.sessionId === duplicate.id && opCount < MAX_BATCH_OPS) {
          batch.update(doc(db, 'students', st.id), {
            sessionId: canonical.id,
            sessionName: canonical.name,
            updatedAt: serverTimestamp(),
          });
          opCount += 1;
        }
      }
      for (const sub of submissions) {
        if (sub.sessionId === duplicate.id && opCount < MAX_BATCH_OPS) {
          batch.update(doc(db, 'submissions', sub.id), {
            sessionId: canonical.id,
            sessionName: canonical.name,
            updatedAt: serverTimestamp(),
          });
          opCount += 1;
        }
      }
      if (opCount < MAX_BATCH_OPS) {
        batch.delete(doc(db, 'sessions', duplicate.id));
        opCount += 1;
      }
    }

    try {
      await batch.commit();
      const totalRemoved = duplicateSemesters.length + duplicateSessions.length;
      setFeedback({
        kind: 'success',
        text: `Removed ${totalRemoved} duplicate ${totalRemoved === 1 ? 'folder entry' : 'folder entries'} from Firestore.`,
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'semesters');
    }
  };

  // ============================================
  // COURSE PAPERS (MAJOR / MINOR / SEC / MDC)
  // ============================================
  const handleCreatePaper = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    const parentSession = sessions.find((s) => s.id === newPaperSessionId);
    const parentSemester = semesters.find((s) => s.id === newPaperSemesterId);
    if (!parentSession || !parentSemester) {
      setFeedback({ kind: 'error', text: 'Select a valid Session and Semester first.' });
      return;
    }

    const code = newPaperCode.trim();
    const title = newPaperName.trim();
    if (code.length < LIMITS.PAPER_CODE_MIN || code.length > LIMITS.PAPER_CODE_MAX) {
      setFeedback({ kind: 'error', text: `Paper code must be 1–${LIMITS.PAPER_CODE_MAX} characters.` });
      return;
    }
    if (title.length < LIMITS.PAPER_NAME_MIN || title.length > LIMITS.PAPER_NAME_MAX) {
      setFeedback({ kind: 'error', text: `Paper name must be 2–${LIMITS.PAPER_NAME_MAX} characters.` });
      return;
    }

    const isPg = parentSemester.academicLevel === 'PG';
    const paperCourseType = isPg ? '' : newPaperCourseType;
    const paperCodeAndName = `${code} — ${title}`.slice(0, LIMITS.PAPER_COMBINED_MAX);
    const semesterParity: SemesterParity = parentSemester.semesterParity === 'Even' ? 'Even' : 'Odd';

    const existingPaper = papers.find(
      (p) =>
        p.sessionId === parentSession.id &&
        p.semesterId === parentSemester.id &&
        (p.courseType || '') === paperCourseType &&
        (p.paperCode.trim().toLowerCase() === code.toLowerCase() ||
          p.paperName.trim().toLowerCase() === title.toLowerCase())
    );
    if (existingPaper) {
      setFeedback({
        kind: 'warning',
        text: `Warning: file already exist — Paper "${existingPaper.paperCodeAndName}" already exists in this folder.`,
      });
      return;
    }

    setCreatingPaper(true);
    setFeedback(null);
    try {
      let driveFolderId = '';
      let driveFolderUrl = '';
      if (driveConnected) {
        const semesterFolderId = parentSemester.driveFolderId || (await provisionSemesterFolder(parentSemester));
        let targetParentId = semesterFolderId;
        if (!isPg) {
          const categoryFolder = await ensureDriveFolder(newPaperCourseType, semesterFolderId, adminToken);
          targetParentId = categoryFolder.id;
        }
        const paperFolderName = `(${code}, ${title})`;
        const paperFolder = await ensureDriveFolder(paperFolderName, targetParentId, adminToken);
        driveFolderId = paperFolder.id;
        driveFolderUrl = paperFolder.webViewLink;

        const sameFolderPaper = papers.find((p) => p.driveFolderId && p.driveFolderId === driveFolderId);
        if (sameFolderPaper) {
          setFeedback({
            kind: 'warning',
            text: `Warning: file already exist — Drive folder for "${sameFolderPaper.paperCodeAndName}" already exists.`,
          });
          return;
        }
      }

      const ref = doc(collection(db, 'papers'));
      try {
        await setDoc(ref, {
          sessionId: parentSession.id,
          semesterId: parentSemester.id,
          sessionName: parentSession.name,
          semesterName: parentSemester.name,
          semesterParity,
          academicLevel: parentSemester.academicLevel || 'UG',
          ugTrack: parentSemester.ugTrack || '',
          courseType: paperCourseType,
          paperCode: code,
          paperName: title,
          paperCodeAndName,
          driveFolderId,
          driveFolderUrl,
          status: 'active',
          createdByUid: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `papers/${ref.id}`);
      }
      setNewPaperCode('');
      setNewPaperName('');
      setFeedback({
        kind: 'success',
        text: driveFolderId
          ? isPg
            ? `Added PG paper "${paperCodeAndName}" with Google Drive folder (${code}, ${title}).`
            : `Added ${newPaperCourseType} paper "${paperCodeAndName}" with Google Drive folder (${newPaperCourseType} / (${code}, ${title})).`
          : `Added paper "${paperCodeAndName}" for ${parentSession.name} · ${parentSemester.name} (${semesterParity}).`,
      });
    } catch (err: unknown) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to add paper.' });
    } finally {
      setCreatingPaper(false);
    }
  };

  // ============================================
  // EXCEL STUDENT ROSTER PARSING & IMPORT
  // ============================================
  const triggerBlobDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleDownloadSampleExcel = async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Students');
    ws.columns = [
      { header: 'Name', key: 'name', width: 24 },
      { header: 'College Roll No', key: 'collegeRollNo', width: 20 },
      { header: 'University Roll No', key: 'universityRollNo', width: 20 },
      { header: 'Email', key: 'email', width: 30 },
      { header: 'Department', key: 'department', width: 24 },
    ];
    ws.addRow({
      name: 'Ananya Sharma',
      collegeRollNo: 'MATH-2026-001',
      universityRollNo: '24010019001',
      email: 'ananya.sharma@example.com',
      department: 'Mathematics & PCB',
    });
    ws.addRow({
      name: 'Rohan Verma',
      collegeRollNo: 'MATH-2026-002',
      universityRollNo: '24010019002',
      email: 'rohan.verma@example.com',
      department: 'Mathematics & PCB',
    });
    const buffer = await wb.xlsx.writeBuffer();
    triggerBlobDownload(
      new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      'Student_Roster_Template.xlsx'
    );
  };

  const parseCsvRows = (text: string): Record<string, unknown>[] => {
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) return [];
    const splitCsvLine = (line: string): string[] => {
      const cols: string[] = [];
      let current = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          inQuotes = !inQuotes;
        } else if (ch === ',' && !inQuotes) {
          cols.push(current.trim());
          current = '';
        } else {
          current += ch;
        }
      }
      cols.push(current.trim());
      return cols;
    };
    const headers = splitCsvLine(lines[0]);
    return lines.slice(1).map((line) => {
      const vals = splitCsvLine(line);
      const record: Record<string, unknown> = {};
      headers.forEach((h, idx) => {
        record[h] = vals[idx] ?? '';
      });
      return record;
    });
  };

  const handleExcelUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setFeedback(null);
    setParsedRoster([]);
    if (!file) return;

    try {
      let rows: Record<string, unknown>[] = [];
      if (file.name.toLowerCase().endsWith('.csv')) {
        const text = await file.text();
        rows = parseCsvRows(text);
      } else {
        const buf = await file.arrayBuffer();
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(buf);
        const ws = wb.worksheets[0];
        if (!ws) throw new Error('No worksheet found in Excel file.');
        const headers: string[] = [];
        ws.eachRow((row, rowNumber) => {
          const vals = row.values as unknown[];
          if (rowNumber === 1) {
            for (let i = 1; i < vals.length; i++) {
              headers[i] = String(vals[i] ?? '').trim();
            }
          } else {
            const record: Record<string, unknown> = {};
            for (let i = 1; i < headers.length; i++) {
              const hdr = headers[i];
              if (!hdr) continue;
              const cellVal = vals[i];
              if (cellVal && typeof cellVal === 'object') {
                if ('richText' in cellVal && Array.isArray((cellVal as { richText: Array<{ text?: string }> }).richText)) {
                  record[hdr] = (cellVal as { richText: Array<{ text?: string }> }).richText.map((r) => r.text ?? '').join('');
                } else if ('result' in cellVal) {
                  record[hdr] = String((cellVal as { result: unknown }).result ?? '');
                } else if ('text' in cellVal) {
                  record[hdr] = String((cellVal as { text: unknown }).text ?? '');
                } else {
                  record[hdr] = String(cellVal);
                }
              } else {
                record[hdr] = cellVal ?? '';
              }
            }
            rows.push(record);
          }
        });
      }

      const mapped: ParsedExcelStudent[] = [];
      for (const row of rows) {
        const name = pickColumn(row, ['name', 'studentname', 'fullname', 'student']).slice(0, LIMITS.STUDENT_NAME_MAX);
        const collegeRollNo = pickColumn(row, ['collegerollno', 'collegeroll', 'crollno', 'rollno', 'roll']).slice(
          0,
          LIMITS.ROLL_MAX
        );
        const universityRollNo = pickColumn(row, [
          'universityrollno',
          'universityroll',
          'univrollno',
          'urollno',
          'registrationno',
        ]).slice(0, LIMITS.ROLL_MAX);
        const email = pickColumn(row, ['email', 'studentemail', 'emailaddress', 'gmail'])
          .toLowerCase()
          .slice(0, LIMITS.EMAIL_MAX);
        const department = (
          pickColumn(row, ['department', 'dept', 'course', 'branch', 'stream']) || 'Mathematics & PCB'
        ).slice(0, LIMITS.DEPARTMENT_MAX);

        if (name && collegeRollNo && universityRollNo) {
          mapped.push({ name, collegeRollNo, universityRollNo, email, department });
        }
      }

      if (mapped.length === 0) {
        setFeedback({
          kind: 'error',
          text: 'No valid student rows found. Ensure columns include Name, College Roll No, and University Roll No (.xlsx or .csv).',
        });
        return;
      }

      setParsedRoster(mapped);
    } catch (err: unknown) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Unable to parse spreadsheet. Save legacy .xls files as .xlsx or .csv.',
      });
    }
  };

  const handleImportParsedRoster = async () => {
    if (!user || parsedRoster.length === 0) return;
    const targetSession = sessions.find((s) => s.id === importSessionId);
    const targetSemester = semesters.find((s) => s.id === importSemesterId);
    if (!targetSession || !targetSemester) {
      setFeedback({ kind: 'error', text: 'Select a valid target Session and Semester before importing.' });
      return;
    }

    setImportingRoster(true);
    setFeedback(null);

    try {
      const chunkSize = 400;
      for (let i = 0; i < parsedRoster.length; i += chunkSize) {
        const chunk = parsedRoster.slice(i, i + chunkSize);
        const batch = writeBatch(db);
        for (const row of chunk) {
          const docRef = doc(collection(db, 'students'));
          batch.set(docRef, {
            name: row.name,
            collegeRollNo: row.collegeRollNo,
            universityRollNo: row.universityRollNo,
            email: row.email,
            sessionId: targetSession.id,
            semesterId: targetSemester.id,
            sessionName: targetSession.name,
            semesterName: targetSemester.name,
            department: row.department,
            createdByUid: user.uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        try {
          await batch.commit();
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, 'students');
        }
      }

      setFeedback({
        kind: 'success',
        text: `Imported ${parsedRoster.length} student records into ${targetSession.name} · ${targetSemester.name}.`,
      });
      setParsedRoster([]);
      if (excelInputRef.current) excelInputRef.current.value = '';
    } catch (err: unknown) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Import failed.' });
    } finally {
      setImportingRoster(false);
    }
  };

  const handleCreateProfessor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    const name = newProfName.trim();
    const department = newProfDept.trim() || 'Mathematics & PCB';
    const email = newProfEmail.trim().toLowerCase();

    if (name.length < 2 || name.length > 120) {
      setFeedback({ kind: 'error', text: 'Professor name must be 2–120 characters.' });
      return;
    }

    setCreatingProf(true);
    setFeedback(null);
    try {
      const ref = doc(collection(db, 'professors'));
      try {
        await setDoc(ref, {
          name,
          department,
          email,
          createdByUid: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `professors/${ref.id}`);
      }
      setNewProfName('');
      setNewProfEmail('');
      setFeedback({ kind: 'success', text: `Added professor "${name}".` });
    } catch (err: unknown) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to add professor.' });
    } finally {
      setCreatingProf(false);
    }
  };

  const handleDeleteProfessor = async (prof: AcademicProfessor) => {
    setConfirmState({
      open: true,
      title: 'Delete Professor',
      description: `Are you sure you want to remove professor "${prof.name}"?`,
      confirmLabel: 'Delete',
      destructive: true,
      onConfirm: async () => {
        try {
          try {
            await deleteDoc(doc(db, 'professors', prof.id));
          } catch (err) {
            handleFirestoreError(err, OperationType.DELETE, `professors/${prof.id}`);
          }
          setFeedback({ kind: 'success', text: `Removed professor "${prof.name}".` });
        } catch (err: unknown) {
          setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to delete professor.' });
        }
      },
    });
  };

  const handleAddManualStudent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    const targetSession = sessions.find((s) => s.id === importSessionId);
    const targetSemester = semesters.find((s) => s.id === importSemesterId);
    if (!targetSession || !targetSemester) {
      setFeedback({ kind: 'error', text: 'Select a Session and Semester first.' });
      return;
    }

    const name = manualStudent.name.trim().slice(0, LIMITS.STUDENT_NAME_MAX);
    const collegeRollNo = manualStudent.collegeRollNo.trim().slice(0, LIMITS.ROLL_MAX);
    const universityRollNo = manualStudent.universityRollNo.trim().slice(0, LIMITS.ROLL_MAX);
    if (!name || !collegeRollNo || !universityRollNo) {
      setFeedback({ kind: 'error', text: 'Name, College Roll No, and University Roll No are required.' });
      return;
    }

    const ref = doc(collection(db, 'students'));
    try {
      await setDoc(ref, {
        name,
        collegeRollNo,
        universityRollNo,
        email: manualStudent.email.trim().toLowerCase().slice(0, LIMITS.EMAIL_MAX),
        sessionId: targetSession.id,
        semesterId: targetSemester.id,
        sessionName: targetSession.name,
        semesterName: targetSemester.name,
        department: (manualStudent.department.trim() || 'Mathematics & PCB').slice(0, LIMITS.DEPARTMENT_MAX),
        createdByUid: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setManualStudent({ name: '', collegeRollNo: '', universityRollNo: '', email: '', department: 'Mathematics & PCB' });
      setShowAddStudent(false);
      setFeedback({ kind: 'success', text: 'Added student to roster.' });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `students/${ref.id}`);
    }
  };

  // ============================================
  // SUBMISSION SYNC, STATUS & EXPORT
  // ============================================
  const syncSingleSubmissionToDrive = async (sub: AssignmentSubmission) => {
    if (!driveConnected) {
      throw new Error('Central Google Drive credentials are not configured on the server.');
    }
    if (!sub.stagedFileId) {
      throw new Error('No compressed PDF found in staging vault for this submission.');
    }
    const targetSemester = semesters.find((s) => s.id === sub.semesterId);
    if (!targetSemester) {
      throw new Error('Target semester no longer exists.');
    }

    const matchedPaper = papers.find(
      (p) =>
        p.sessionId === sub.sessionId &&
        p.semesterId === sub.semesterId &&
        (p.paperCodeAndName === sub.subject || (sub.paperCode && p.paperCode === sub.paperCode))
    );

    let folderId = matchedPaper?.driveFolderId || '';
    if (!folderId) {
      const semesterFolderId = targetSemester.driveFolderId || (await provisionSemesterFolder(targetSemester));
      const isPg = targetSemester.academicLevel === 'PG';
      let targetParentFolderId = semesterFolderId;
      if (!isPg) {
        const courseCategory = sub.courseType || matchedPaper?.courseType || 'MAJOR';
        const categoryFolder = await ensureDriveFolder(courseCategory, semesterFolderId, adminToken);
        targetParentFolderId = categoryFolder.id;
      }

      const pCode = (matchedPaper?.paperCode || sub.paperCode || 'PAPER').trim();
      const rawSubject = (sub.subject || '').trim();
      const prefix = `${pCode} — `;
      const pName =
        matchedPaper?.paperName ||
        (rawSubject.startsWith(prefix) ? rawSubject.slice(prefix.length).trim() : rawSubject) ||
        'Subject';
      const paperFolderName = `(${pCode}, ${pName})`;
      const paperFolder = await ensureDriveFolder(paperFolderName, targetParentFolderId, adminToken);
      folderId = paperFolder.id;
    }

    const targetFileName = buildDriveFileName(sub.universityRollNo, sub.studentName, sub.fileName);
    const normalizedTargetName = targetFileName.trim().toLowerCase();
    const normalizedBaseName = sub.fileName.trim().toLowerCase();

    const existingDuplicate = submissions.find((other) => {
      if (other.id === sub.id) return false;
      if (other.driveSyncStatus !== 'synced') return false;
      // Check strictly inside the immediate parent folder only (never ancestor or sibling folders)
      if (folderId) {
        if ((other.driveFolderId || '').trim() !== folderId) return false;
      } else {
        if (
          other.sessionId !== sub.sessionId ||
          other.semesterId !== sub.semesterId ||
          (other.courseType || '') !== (sub.courseType || '') ||
          other.subject.trim().toLowerCase() !== sub.subject.trim().toLowerCase()
        ) {
          return false;
        }
      }
      const otherName = other.fileName.trim().toLowerCase();
      const otherTargetName = buildDriveFileName(other.universityRollNo, other.studentName, other.fileName)
        .trim()
        .toLowerCase();
      return (
        otherName === normalizedTargetName ||
        otherName === normalizedBaseName ||
        otherTargetName === normalizedTargetName
      );
    });

    if (existingDuplicate) {
      throw new ApiError('file already exist', 409, 'FILE_ALREADY_EXISTS');
    }

    let pdfBase64: string | undefined;
    try {
      const stagedSnap = await getDoc(doc(db, 'stagedPdfs', sub.stagedFileId));
      if (stagedSnap.exists()) {
        const rawBytesField = stagedSnap.data()?.pdfBytes;
        if (rawBytesField instanceof Bytes) {
          pdfBase64 = uint8ArrayToBase64(rawBytesField.toUint8Array());
        }
      }
    } catch {
      // Fall back to server disk vault if Firestore stagedPdfs lookup is unavailable
    }

    const driveRes = await uploadStagedToDrive({
      stagedFileId: sub.stagedFileId,
      folderId,
      targetFileName,
      studentEmail: sub.ownerEmail,
      existingDriveFileId: sub.driveFileId && sub.driveFolderId === folderId ? sub.driveFileId : undefined,
      pdfBase64,
      adminToken,
    });

    try {
      await updateDoc(doc(db, 'submissions', sub.id), {
        fileName: targetFileName,
        driveFileId: driveRes.driveFileId,
        driveFolderId: folderId,
        driveWebViewLink: driveRes.driveWebViewLink,
        driveSyncStatus: 'synced',
        updatedAt: serverTimestamp(),
      });
      await deleteDoc(doc(db, 'stagedPdfs', sub.stagedFileId)).catch(() => undefined);
      await deleteVaultFile(sub.stagedFileId, adminToken).catch(() => undefined);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `submissions/${sub.id}`);
    }
  };

  const handleSyncAllPending = async () => {
    const pending = submissions.filter((s) => s.driveSyncStatus === 'pending_drive_sync');
    if (pending.length === 0) return;

    setSyncingDrive(true);
    setFeedback(null);
    let syncedCount = 0;
    const duplicateFiles: string[] = [];
    try {
      for (const sub of pending) {
        try {
          await syncSingleSubmissionToDrive(sub);
          syncedCount += 1;
        } catch (err: unknown) {
          if (err instanceof ApiError && (err.status === 409 || err.code === 'FILE_ALREADY_EXISTS')) {
            duplicateFiles.push(sub.fileName);
            continue;
          }
          throw err;
        }
      }
      if (duplicateFiles.length > 0) {
        const previewNames = duplicateFiles.slice(0, 3).join(', ');
        setFeedback({
          kind: 'warning',
          text:
            syncedCount > 0
              ? `Synced ${syncedCount} file(s). Warning: file already exist — skipped ${duplicateFiles.length} duplicate (${previewNames}).`
              : `Warning: file already exist in the target folder (${previewNames}).`,
        });
      } else {
        setFeedback({
          kind: 'success',
          text: `Synced ${syncedCount} ${syncedCount === 1 ? 'document' : 'documents'} to Google Drive with restricted student permissions.`,
        });
      }
    } catch (err: unknown) {
      setFeedback({
        kind: 'error',
        text: `Synced ${syncedCount} of ${pending.length} files. Error: ${
          err instanceof Error ? err.message : 'Drive sync interrupted.'
        }`,
      });
    } finally {
      setSyncingDrive(false);
    }
  };

  const buildDriveSubmissionDocId = (driveFileId: string): string => {
    const cleaned = driveFileId.replace(/[^a-zA-Z0-9_-]/g, '');
    let id = `gdrive_${cleaned}`.slice(0, 120);
    while (id.length < 24) {
      id += '0';
    }
    return id;
  };

  const syncFromGoogleDrive = useCallback(
    async (mode: 'auto' | 'manual') => {
      if (!user || !driveConnected || !isFirebaseAdmin || !adminToken) return;
      if (syncingFromDriveRef.current) return;

      syncingFromDriveRef.current = true;
      setSyncingFromDrive(true);
      if (mode === 'manual') {
        setFeedback(null);
      }

      try {
        const snapshot = latestDataRef.current;
        const knownFolderIds = Array.from(
          new Set(
            [
              ...snapshot.sessions.map((s) => s.driveFolderId || ''),
              ...snapshot.semesters.map((s) => s.driveFolderId || ''),
              ...snapshot.papers.map((p) => p.driveFolderId || ''),
              ...snapshot.submissions.map((s) => s.driveFolderId || ''),
            ].filter(Boolean)
          )
        ).slice(0, 150);

        const trackedDriveFileIds = Array.from(
          new Set(
            snapshot.submissions
              .filter((s) => Boolean(s.driveFileId && s.driveFileId.trim()))
              .map((s) => s.driveFileId.trim())
          )
        ).slice(0, 500);

        const syncRes = await syncFilesFromDrive({
          rootFolderId: snapshot.driveConfig?.rootFolderId || '',
          rootFolderName: CENTRAL_DRIVE_ROOT_FOLDER,
          folderIds: knownFolderIds,
          trackedDriveFileIds,
          adminToken,
        });

        // Automatically persist discovered root folder config if not yet stored
        if (syncRes.rootFolder && snapshot.driveConfig?.rootFolderId !== syncRes.rootFolder.id) {
          try {
            await setDoc(doc(db, 'driveConfig', 'central'), {
              rootFolderId: syncRes.rootFolder.id,
              rootFolderName: syncRes.rootFolder.name.slice(0, 120),
              rootFolderUrl: syncRes.rootFolder.webViewLink.slice(0, LIMITS.URL_MAX),
              connectedEmail: (user.email || CENTRAL_DRIVE_EMAIL).toLowerCase(),
              updatedByUid: user.uid,
              updatedAt: serverTimestamp(),
            });
          } catch {
            // Non-fatal if driveConfig write fails
          }
        }

        const current = latestDataRef.current;
        const existingByDriveId = new Map<string, AssignmentSubmission>();
        for (const sub of current.submissions) {
          if (sub.driveFileId) {
            existingByDriveId.set(sub.driveFileId, sub);
          }
        }

        let importedCount = 0;
        let updatedCount = 0;
        let deletedCount = 0;
        let failedDeleteCount = 0;
        let skippedNoCatalogCount = 0;

        // 1. Reflect files deleted or trashed in Google Drive by removing them from Firestore and the UI list immediately (in parallel chunks)
        const deletedIdSet = new Set(syncRes.deletedDriveFileIds || []);
        const deletedDocIds = new Set<string>();
        if (deletedIdSet.size > 0) {
          const toDelete = current.submissions.filter((sub) => {
            const subDriveId = (sub.driveFileId || '').trim();
            return Boolean(subDriveId && deletedIdSet.has(subDriveId));
          });
          const DELETE_CONCURRENCY = 10;
          for (let i = 0; i < toDelete.length; i += DELETE_CONCURRENCY) {
            const chunk = toDelete.slice(i, i + DELETE_CONCURRENCY);
            await Promise.all(
              chunk.map(async (sub) => {
                try {
                  await deleteDoc(doc(db, 'submissions', sub.id));
                  deletedDocIds.add(sub.id);
                  deletedCount += 1;
                  if (sub.stagedFileId) {
                    void deleteVaultFile(sub.stagedFileId, adminToken).catch(() => undefined);
                    void deleteDoc(doc(db, 'stagedPdfs', sub.stagedFileId)).catch(() => undefined);
                  }
                } catch (delErr) {
                  console.error('Failed to remove deleted Drive submission from Firestore:', sub.id, delErr);
                  failedDeleteCount += 1;
                }
              })
            );
          }
          if (deletedDocIds.size > 0) {
            setSubmissions((prev) => prev.filter((item) => !deletedDocIds.has(item.id)));
          }
          setPreviewSubmission((prev) =>
            prev && ((prev.driveFileId && deletedIdSet.has(prev.driveFileId.trim())) || deletedDocIds.has(prev.id))
              ? null
              : prev
          );
        }

        // 2. Ensure a fallback Session & Semester exist if Drive has new PDFs but Firestore catalog is empty
        let fallbackSession: AcademicSession | null =
          current.sessions.find((s) => s.status === 'active') || current.sessions[0] || null;
        let fallbackSemester: AcademicSemester | null = fallbackSession
          ? current.semesters.find((s) => s.sessionId === fallbackSession!.id && s.status === 'active') ||
            current.semesters.find((s) => s.sessionId === fallbackSession!.id) ||
            current.semesters[0] ||
            null
          : current.semesters[0] || null;

        const hasNewDriveFiles = syncRes.files.some((f) => !existingByDriveId.has(f.driveFileId));
        if (hasNewDriveFiles && (!fallbackSession || !fallbackSemester)) {
          try {
            if (!fallbackSession) {
              const sessionRef = doc(collection(db, 'sessions'));
              const sessionDoc: AcademicSession = {
                id: sessionRef.id,
                name: 'Drive Synced',
                code: 'DRIVE-SYNC',
                status: 'active',
                driveFolderId: syncRes.rootFolder?.id || '',
                driveFolderUrl: syncRes.rootFolder?.webViewLink || '',
                createdByUid: user.uid,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              };
              await setDoc(sessionRef, {
                name: sessionDoc.name,
                code: sessionDoc.code,
                status: sessionDoc.status,
                driveFolderId: sessionDoc.driveFolderId,
                driveFolderUrl: sessionDoc.driveFolderUrl,
                createdByUid: sessionDoc.createdByUid,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
              fallbackSession = sessionDoc;
            }
            if (!fallbackSemester && fallbackSession) {
              const semRef = doc(collection(db, 'semesters'));
              const semDoc: AcademicSemester = {
                id: semRef.id,
                sessionId: fallbackSession.id,
                sessionName: fallbackSession.name,
                name: 'General',
                semesterParity: 'Odd',
                academicLevel: 'UG',
                ugTrack: 'NEP',
                status: 'active',
                driveFolderId: syncRes.rootFolder?.id || '',
                driveFolderUrl: syncRes.rootFolder?.webViewLink || '',
                createdByUid: user.uid,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              };
              await setDoc(semRef, {
                sessionId: semDoc.sessionId,
                sessionName: semDoc.sessionName,
                name: semDoc.name,
                semesterParity: semDoc.semesterParity,
                academicLevel: semDoc.academicLevel,
                ugTrack: semDoc.ugTrack,
                status: semDoc.status,
                driveFolderId: semDoc.driveFolderId,
                driveFolderUrl: semDoc.driveFolderUrl,
                createdByUid: semDoc.createdByUid,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
              fallbackSemester = semDoc;
            }
          } catch {
            // Fall through if catalog auto-creation is blocked
          }
        }

        // 3. Reflect newly created and updated Google Drive files in Firestore (deduplicating same-name files strictly within their immediate parent folder)
        const folderFileKeys = new Set<string>();
        for (const sub of current.submissions) {
          if (deletedIdSet.has(sub.driveFileId)) continue;
          const parentFolder = (sub.driveFolderId || '').trim();
          if (!parentFolder) continue;
          folderFileKeys.add(`${parentFolder}::${(sub.fileName || '').trim().toLowerCase()}`);
        }
        let duplicateSkippedCount = 0;
        let failedWriteCount = 0;
        const pendingWriteOps: Array<() => Promise<void>> = [];

        for (const driveFile of syncRes.files) {
          const safeFileName = (driveFile.name || 'document').trim().slice(0, LIMITS.FILE_NAME_MAX) || 'document';
          const safeOriginalBytes = Math.max(1, Math.min(52_428_800, Math.round(driveFile.sizeBytes || 1024)));
          const safeCompressedBytes = Math.max(1, Math.min(716_800, Math.round(driveFile.sizeBytes || 1024)));
          const safeLink = (
            driveFile.webViewLink || `https://drive.google.com/file/d/${driveFile.driveFileId}/view`
          ).slice(0, LIMITS.URL_MAX);
          const safeFolderId = (driveFile.folderId || '').trim().slice(0, LIMITS.ID_MAX);
          const folderFileKey = safeFolderId ? `${safeFolderId}::${safeFileName.toLowerCase()}` : '';

          const existing = existingByDriveId.get(driveFile.driveFileId);
          if (existing) {
            if (folderFileKey) folderFileKeys.add(folderFileKey);
            const needsUpdate =
              existing.fileName !== safeFileName ||
              existing.driveFolderId !== safeFolderId ||
              existing.driveWebViewLink !== safeLink ||
              existing.driveSyncStatus !== 'synced' ||
              (driveFile.sizeBytes > 0 && existing.compressedSizeBytes !== safeCompressedBytes);

            if (needsUpdate) {
              pendingWriteOps.push(async () => {
                try {
                  await updateDoc(doc(db, 'submissions', existing.id), {
                    fileName: safeFileName,
                    driveFolderId: safeFolderId,
                    driveWebViewLink: safeLink,
                    compressedSizeBytes: safeCompressedBytes,
                    originalSizeBytes: Math.max(existing.originalSizeBytes || 1, safeOriginalBytes),
                    driveSyncStatus: 'synced',
                    updatedAt: serverTimestamp(),
                  });
                  updatedCount += 1;
                } catch {
                  // Continue syncing remaining files if a single document update fails
                }
              });
            }
            continue;
          }

          if (folderFileKey && folderFileKeys.has(folderFileKey)) {
            duplicateSkippedCount += 1;
            continue;
          }
          if (folderFileKey) folderFileKeys.add(folderFileKey);

          // Match Drive file folder path to configured Session / Semester / Paper
          const pathLower = driveFile.folderPath.map((seg) => seg.trim().toLowerCase());

          let matchedPaper = current.papers.find(
            (p) => p.driveFolderId && p.driveFolderId === driveFile.folderId
          );
          if (!matchedPaper) {
            matchedPaper = current.papers.find((p) => {
              const codeLower = p.paperCode.trim().toLowerCase();
              const folderMatch = `(${p.paperCode}, ${p.paperName})`.toLowerCase();
              return pathLower.some(
                (seg) => seg === folderMatch || (codeLower.length >= 2 && seg.includes(`(${codeLower},`))
              );
            });
          }

          let matchedSemester = matchedPaper
            ? current.semesters.find((s) => s.id === matchedPaper!.semesterId) || null
            : current.semesters.find((s) => s.driveFolderId && s.driveFolderId === driveFile.folderId) || null;

          if (!matchedSemester) {
            matchedSemester =
              current.semesters.find((s) => pathLower.includes(s.name.trim().toLowerCase())) ||
              fallbackSemester;
          }

          let matchedSession = matchedSemester
            ? current.sessions.find((s) => s.id === matchedSemester!.sessionId) ||
              (fallbackSession && fallbackSession.id === matchedSemester.sessionId ? fallbackSession : null)
            : null;
          if (!matchedSession) {
            matchedSession =
              current.sessions.find((s) => {
                const n = s.name.trim().toLowerCase();
                return pathLower.includes(n) || pathLower.includes(`session ${n}`);
              }) || fallbackSession;
          }

          if (!matchedSession || !matchedSemester) {
            skippedNoCatalogCount += 1;
            continue;
          }

          // Parse roll number & student identity from filename or roster
          const baseNameNoExt = safeFileName.replace(/\.[^.]+$/, '');
          const nameParts = baseNameNoExt.split('_').filter(Boolean);
          const candidateRoll = nameParts.length >= 2 ? nameParts[0].trim() : '';
          const candidateNameFromFile =
            nameParts.length >= 2 ? nameParts.slice(1).join(' ').replace(/\s+/g, ' ').trim() : '';

          const matchedStudent =
            (candidateRoll
              ? current.students.find(
                  (st) =>
                    st.universityRollNo.trim().toLowerCase() === candidateRoll.toLowerCase() ||
                    st.collegeRollNo.trim().toLowerCase() === candidateRoll.toLowerCase()
                )
              : undefined) ||
            (driveFile.ownerEmail
              ? current.students.find(
                  (st) => st.email && st.email.trim().toLowerCase() === driveFile.ownerEmail
                )
              : undefined);

          const parsedFolderPaperSeg = [...driveFile.folderPath]
            .reverse()
            .find((seg) => /^\([^,]+,.+\)$/.test(seg.trim()));
          const parsedSubjectFromFolder = parsedFolderPaperSeg
            ? parsedFolderPaperSeg.trim().replace(/^\(|\)$/g, '').replace(/,\s*/, ' — ')
            : '';

          const subjectRaw =
            matchedPaper?.paperCodeAndName ||
            parsedSubjectFromFolder ||
            baseNameNoExt ||
            'Drive Document';
          const safeSubject = (subjectRaw.trim().length >= 2 ? subjectRaw.trim() : 'Drive Document').slice(
            0,
            LIMITS.SUBJECT_MAX
          );

          const pathCourseType = driveFile.folderPath.find((seg) =>
            (COURSE_TYPES as string[]).includes(seg.trim().toUpperCase())
          );
          const safeCourseType = (matchedPaper?.courseType ||
            (pathCourseType ? pathCourseType.trim().toUpperCase() : '')) as CourseType | '';

          const safeAcademicLevel: AcademicLevel | '' =
            matchedPaper?.academicLevel ||
            matchedSemester.academicLevel ||
            (pathLower.includes('pg') ? 'PG' : pathLower.includes('ug') ? 'UG' : '');

          const safeUgTrack: UgTrack | '' =
            safeAcademicLevel === 'UG'
              ? matchedPaper?.ugTrack ||
                matchedSemester.ugTrack ||
                (pathLower.includes('aedp') ? 'AEDP' : pathLower.includes('nep') ? 'NEP' : '')
              : '';

          const safeParity: SemesterParity | '' =
            matchedPaper?.semesterParity ||
            matchedSemester.semesterParity ||
            (pathLower.some((s) => s.includes('even'))
              ? 'Even'
              : pathLower.some((s) => s.includes('odd'))
              ? 'Odd'
              : '');

          const safeStudentName = (
            matchedStudent?.name?.trim() ||
            candidateNameFromFile ||
            (driveFile.ownerEmail && driveFile.ownerEmail !== CENTRAL_DRIVE_EMAIL
              ? driveFile.ownerEmail.split('@')[0]
              : '') ||
            'Drive Synced Student'
          ).slice(0, LIMITS.STUDENT_NAME_MAX);
          const finalStudentName = safeStudentName.length >= 2 ? safeStudentName : 'Drive Synced Student';

          const safeUniversityRoll = (
            matchedStudent?.universityRollNo?.trim() ||
            candidateRoll ||
            'DRIVE-SYNC'
          ).slice(0, LIMITS.ROLL_MAX);

          const safeCollegeRoll = (
            matchedStudent?.collegeRollNo?.trim() ||
            safeUniversityRoll ||
            'DRIVE-SYNC'
          ).slice(0, LIMITS.ROLL_MAX);

          const docId = buildDriveSubmissionDocId(driveFile.driveFileId);
          const safeSessionName = (matchedSession.name.trim().length >= 2 ? matchedSession.name.trim() : 'Drive Synced').slice(
            0,
            LIMITS.SESSION_NAME_MAX
          );
          const safeSemesterName = (matchedSemester.name.trim().length >= 2 ? matchedSemester.name.trim() : 'General').slice(
            0,
            LIMITS.SEMESTER_NAME_MAX
          );

          pendingWriteOps.push(async () => {
            try {
              await setDoc(doc(db, 'submissions', docId), {
                ownerUid: user.uid,
                ownerEmail: (matchedStudent?.email || driveFile.ownerEmail || '').slice(0, LIMITS.EMAIL_MAX),
                studentName: finalStudentName,
                collegeRollNo: safeCollegeRoll,
                universityRollNo: safeUniversityRoll,
                subject: safeSubject,
                courseType: (COURSE_TYPES as string[]).includes(safeCourseType) ? safeCourseType : '',
                paperCode: (matchedPaper?.paperCode || '').slice(0, LIMITS.PAPER_CODE_MAX),
                semesterParity: safeParity,
                academicLevel: safeAcademicLevel,
                ugTrack: safeUgTrack,
                professorName: 'Google Drive Sync',
                documentType: 'Assignment',
                sessionId: matchedSession.id,
                semesterId: matchedSemester.id,
                sessionName: safeSessionName,
                semesterName: safeSemesterName,
                fileName: safeFileName,
                originalSizeBytes: safeOriginalBytes,
                compressedSizeBytes: safeCompressedBytes,
                wasCompressed: false,
                stagedFileId: '',
                driveFileId: driveFile.driveFileId.slice(0, LIMITS.ID_MAX),
                driveFolderId: safeFolderId,
                driveWebViewLink: safeLink,
                driveSyncStatus: 'synced',
                status: 'submitted',
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
              importedCount += 1;
            } catch {
              failedWriteCount += 1;
            }
          });
        }

        const WRITE_CONCURRENCY = 10;
        for (let i = 0; i < pendingWriteOps.length; i += WRITE_CONCURRENCY) {
          await Promise.all(pendingWriteOps.slice(i, i + WRITE_CONCURRENCY).map((op) => op()));
        }

        const syncedTime = new Date();
        lastSyncEpochRef.current = syncedTime.getTime();
        setLastDriveSyncAt(
          syncedTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        );

        if (mode === 'manual' || importedCount > 0 || updatedCount > 0 || deletedCount > 0 || failedDeleteCount > 0) {
          const details: string[] = [];
          if (importedCount > 0) details.push(`added ${importedCount} new`);
          if (updatedCount > 0) details.push(`updated ${updatedCount}`);
          if (deletedCount > 0) details.push(`removed ${deletedCount} deleted from Drive`);
          if (failedDeleteCount > 0) details.push(`${failedDeleteCount} deleted file(s) could not be removed`);
          if (duplicateSkippedCount > 0) {
            details.push(`warning: file already exist (skipped ${duplicateSkippedCount} duplicate in same folder)`);
          }
          if (skippedNoCatalogCount > 0) {
            details.push(`skipped ${skippedNoCatalogCount} (add a Session & Semester first)`);
          }
          if (failedWriteCount > 0) {
            details.push(`${failedWriteCount} could not be saved`);
          }
          const summary =
            details.length > 0
              ? `Google Drive sync complete: ${details.join(', ')} (${syncRes.files.length} active files).`
              : `Google Drive is up to date (${syncRes.files.length} files scanned across ${syncRes.folderCount} folders).`;
          setFeedback({
            kind: duplicateSkippedCount > 0 || failedWriteCount > 0 || failedDeleteCount > 0 ? 'warning' : 'success',
            text: summary,
          });
        }
      } catch (err: unknown) {
        if (mode === 'manual') {
          setFeedback({
            kind: 'error',
            text: err instanceof Error ? err.message : 'Unable to sync file data from Google Drive.',
          });
        }
      } finally {
        syncingFromDriveRef.current = false;
        setSyncingFromDrive(false);
      }
    },
    [adminToken, driveConnected, isFirebaseAdmin, user]
  );

  // Automatic Google Drive sync once initial submissions load, every 20s while visible, and immediately on tab focus/visibility return
  useEffect(() => {
    if (!adminToken || !isFirebaseAdmin || !driveConnected || !autoSyncDrive || !submissionsLoaded) {
      return;
    }

    let initialTimer: number | undefined;
    if (!initialDriveAutoSyncedRef.current) {
      initialTimer = window.setTimeout(() => {
        if (!initialDriveAutoSyncedRef.current) {
          initialDriveAutoSyncedRef.current = true;
          void syncFromGoogleDrive('auto');
        }
      }, 400);
    }

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void syncFromGoogleDrive('auto');
      }
    }, 20_000);

    const triggerImmediateSync = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastSyncEpochRef.current >= 3_000) {
        void syncFromGoogleDrive('auto');
      }
    };
    window.addEventListener('focus', triggerImmediateSync);
    document.addEventListener('visibilitychange', triggerImmediateSync);

    return () => {
      if (initialTimer) window.clearTimeout(initialTimer);
      window.clearInterval(intervalId);
      window.removeEventListener('focus', triggerImmediateSync);
      document.removeEventListener('visibilitychange', triggerImmediateSync);
    };
  }, [adminToken, isFirebaseAdmin, driveConnected, autoSyncDrive, submissionsLoaded, syncFromGoogleDrive]);

  // Automatically upload any legacy pending submissions to Google Drive (no manual queue)
  useEffect(() => {
    if (!adminToken || !isFirebaseAdmin || !submissionsLoaded) return;
    if (!driveConnected) return;
    if (autoPushingPendingRef.current) return;

    const pendingToPush = submissions.filter(
      (s) =>
        s.driveSyncStatus === 'pending_drive_sync' &&
        Boolean(s.stagedFileId) &&
        !autoPushedPendingIdsRef.current.has(s.id)
    );
    if (pendingToPush.length === 0) return;

    let cancelled = false;
    autoPushingPendingRef.current = true;

    (async () => {
      try {
        for (const sub of pendingToPush) {
          if (cancelled) break;
          autoPushedPendingIdsRef.current.add(sub.id);
          try {
            await syncSingleSubmissionToDrive(sub);
          } catch {
            // Keep failed legacy item from retrying endlessly in a loop during this session
          }
        }
      } finally {
        autoPushingPendingRef.current = false;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [adminToken, hasDriveToken, isFirebaseAdmin, serverDriveConfigured, submissions, submissionsLoaded]);

  const handleExportSubmissionsExcel = async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Submissions');
    ws.columns = [
      { header: 'Student Name', key: 'studentName', width: 22 },
      { header: 'College Roll No', key: 'collegeRollNo', width: 18 },
      { header: 'University Roll No', key: 'universityRollNo', width: 18 },
      { header: 'Email', key: 'ownerEmail', width: 28 },
      { header: 'Session', key: 'sessionName', width: 14 },
      { header: 'Semester', key: 'semesterName', width: 14 },
      { header: 'Semester Term', key: 'semesterParity', width: 12 },
      { header: 'UG / PG', key: 'academicLevel', width: 10 },
      { header: 'NEP / AEDP', key: 'ugTrack', width: 12 },
      { header: 'Category', key: 'courseType', width: 12 },
      { header: 'Paper Code', key: 'paperCode', width: 16 },
      { header: 'Subject / Paper', key: 'subject', width: 28 },
      { header: 'Professor Name', key: 'professorName', width: 22 },
      { header: 'Document Type', key: 'documentType', width: 16 },
      { header: 'File Name', key: 'fileName', width: 26 },
      { header: 'Original Size (KB)', key: 'origKb', width: 16 },
      { header: 'Final Size (KB)', key: 'finalKb', width: 16 },
      { header: 'Drive Sync', key: 'driveSyncStatus', width: 18 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Drive Link', key: 'driveLink', width: 36 },
    ];
    for (const s of filteredSubmissions) {
      const matchedSem = semesters.find((sem) => sem.id === s.semesterId);
      const academicLevelLabel = s.academicLevel || matchedSem?.academicLevel || '';
      const ugTrackLabel = academicLevelLabel === 'PG' ? '' : s.ugTrack || matchedSem?.ugTrack || '';
      ws.addRow({
        studentName: s.studentName,
        collegeRollNo: s.collegeRollNo,
        universityRollNo: s.universityRollNo,
        ownerEmail: s.ownerEmail,
        sessionName: s.sessionName,
        semesterName: s.semesterName,
        semesterParity: s.semesterParity || '',
        academicLevel: academicLevelLabel,
        ugTrack: ugTrackLabel,
        courseType: s.courseType || '',
        paperCode: s.paperCode || '',
        subject: s.subject,
        professorName: s.professorName,
        documentType: s.documentType,
        fileName: s.fileName,
        origKb: Number((s.originalSizeBytes / 1024).toFixed(1)),
        finalKb: Number((s.compressedSizeBytes / 1024).toFixed(1)),
        driveSyncStatus: s.driveSyncStatus,
        status: s.status,
        driveLink: s.driveWebViewLink || 'Pending Sync',
      });
    }
    const buffer = await wb.xlsx.writeBuffer();
    triggerBlobDownload(
      new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      'Maths_PCB_Submissions_Report.xlsx'
    );
  };

  const runConfirmed = async () => {
    if (!confirmState) return;
    setConfirmBusy(true);
    try {
      await confirmState.onConfirm();
    } catch (err: unknown) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Action failed.' });
    } finally {
      setConfirmBusy(false);
      setConfirmState(null);
    }
  };

  // ============================================
  // RENDER: ADMIN CREDENTIAL LOGIN / FIRST-RUN CLAIM
  // ============================================
  if (authLoading) {
    return (
      <div className="max-w-md mx-auto py-16 px-6 text-center text-sm text-slate-600">
        Checking administrator authentication...
      </div>
    );
  }

  if (!adminToken) {
    const isCreatingAccount = !adminConfigured || registerMode;
    return (
      <section className="max-w-md mx-auto py-14 px-6">
        <div className="bg-white border border-slate-200 rounded-xl p-8">
          <div className="flex items-center gap-2.5 text-slate-900 mb-2">
            <KeyRound className="w-5 h-5 text-blue-700" />
            <h1 className="text-xl font-bold tracking-tight">
              {registerMode
                ? 'Create Admin ID & Password'
                : adminConfigured
                ? 'Admin Console Sign-In'
                : 'Claim Administrator Account'}
            </h1>
          </div>
          <p className="text-sm text-slate-600 leading-relaxed mb-5">
            {registerMode
              ? 'Enter the authorized admin setup keyword along with your chosen Administrator ID and password.'
              : adminConfigured
              ? 'Enter your Administrator ID and password to manage sessions, semesters, Excel student rosters, and Google Drive storage.'
              : 'Create the initial Administrator ID and password for this portal. For production deployment, set ADMIN_ID and ADMIN_PASSCODE in Settings → Secrets.'}
          </p>


          {authError && (
            <div className="mb-4 px-3.5 py-2.5 text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg">
              {authError}
            </div>
          )}

          <form onSubmit={handleAdminAuthSubmit} className="space-y-4">
            {registerMode && (
              <div>
                <label htmlFor="admin-setup-keyword" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Admin Setup Keyword
                </label>
                <input
                  id="admin-setup-keyword"
                  type={showPassword ? 'text' : 'password'}
                  required
                  value={setupKeyword}
                  onChange={(e) => setSetupKeyword(e.target.value)}
                  placeholder="Enter setup keyword"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                />
                {!keywordRegistrationEnabled && (
                  <p className="text-[11px] text-amber-700 mt-1">
                    Set <span className="font-mono">ADMIN_SETUP_KEYWORD</span> in Settings → Secrets (or Vercel Environment Variables) and redeploy to activate keyword registration.
                  </p>
                )}
              </div>
            )}

            <div>
              <label htmlFor="admin-id" className="block text-xs font-medium text-slate-700 mb-1.5">
                Administrator ID
              </label>
              <input
                id="admin-id"
                type="text"
                required
                value={inputAdminId}
                onChange={(e) => setInputAdminId(e.target.value)}
                placeholder="e.g. admin_mathspcb"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
              />
            </div>

            <div>
              <label htmlFor="admin-password" className="block text-xs font-medium text-slate-700 mb-1.5">
                Password
              </label>
              <div className="relative">
                <input
                  id="admin-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={isCreatingAccount ? 8 : 1}
                  value={inputPassword}
                  onChange={(e) => setInputPassword(e.target.value)}
                  placeholder={isCreatingAccount ? 'Minimum 8 characters' : 'Enter admin password'}
                  autoComplete={isCreatingAccount ? 'new-password' : 'current-password'}
                  className="w-full h-10 pl-3 pr-10 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {isCreatingAccount && (
              <div>
                <label htmlFor="admin-password-confirm" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Confirm Password
                </label>
                <input
                  id="admin-password-confirm"
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={8}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter password"
                  autoComplete="new-password"
                  className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                />
              </div>
            )}

            <button
              type="submit"
              disabled={authSubmitting}
              className="w-full h-10 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors disabled:opacity-60 cursor-pointer"
            >
              {authSubmitting
                ? 'Verifying...'
                : registerMode
                ? 'Create Admin Account'
                : adminConfigured
                ? 'Sign In to Admin Console'
                : 'Create Admin Credentials'}
            </button>

            {envManaged ? (
              <p className="text-xs text-slate-500 text-center">
                Credentials managed via environment secrets.
              </p>
            ) : (
              <p className="text-xs text-slate-500 text-center leading-relaxed">
                For persistent ID &amp; password sign-in on published deployments, set{' '}
                <span className="font-mono text-slate-700">ADMIN_ID</span> and{' '}
                <span className="font-mono text-slate-700">ADMIN_PASSCODE</span> in deployment Secrets, or use Google Sign-In below.
              </p>
            )}
          </form>

          <div className="mt-6 pt-5 border-t border-slate-200 space-y-3">
            <p className="text-xs text-slate-500 text-center">
              Or sign in using an authorized department Google account ({CENTRAL_DRIVE_EMAIL})
            </p>
            {isFirebaseAdmin && user ? (
              <button
                type="button"
                disabled={authSubmitting}
                onClick={async () => {
                  setAuthError(null);
                  setAuthSubmitting(true);
                  try {
                    const res = await loginAdminWithGoogle();
                    onAdminAuthenticated(res.token, res.adminId);
                  } catch (err: unknown) {
                    setAuthError(err instanceof Error ? err.message : 'Google admin sign-in failed.');
                  } finally {
                    setAuthSubmitting(false);
                  }
                }}
                className="w-full h-10 text-sm font-medium text-slate-900 bg-slate-100 border border-slate-300 rounded-lg hover:bg-slate-200 transition-colors disabled:opacity-60 cursor-pointer"
              >
                Continue as {user.email}
              </button>
            ) : (
              <div className="flex justify-center">
                <GoogleSignInButton
                  onClick={async () => {
                    setAuthError(null);
                    const ok = await onGoogleSignIn();
                    if (!ok) return;
                    setAuthSubmitting(true);
                    try {
                      const res = await loginAdminWithGoogle();
                      onAdminAuthenticated(res.token, res.adminId);
                    } catch (err: unknown) {
                      setAuthError(err instanceof Error ? err.message : 'Google admin sign-in failed.');
                    } finally {
                      setAuthSubmitting(false);
                    }
                  }}
                  disabled={signingIn || authSubmitting}
                  label="Sign in with Google"
                />
              </div>
            )}
          </div>
        </div>
      </section>
    );
  }

  // ============================================
  // RENDER: GOOGLE ADMIN + DRIVE AUTHORIZATION STEP
  // ============================================
  if (!isFirebaseAdmin) {
    return (
      <section className="max-w-xl mx-auto py-12 px-6">
        <div className="bg-white border border-slate-200 rounded-xl p-8 space-y-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-emerald-700 text-xs font-medium">
              <Lock className="w-4 h-4" />
              Admin Session Verified ({adminId})
            </div>
            <button
              type="button"
              onClick={onAdminLogout}
              className="text-xs text-slate-500 hover:text-slate-900 inline-flex items-center gap-1 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              Lock Console
            </button>
          </div>
          <h2 className="text-xl font-bold text-slate-900">Connect Authorized Google Account</h2>
          <p className="text-sm text-slate-600 leading-relaxed">
            Sign in with <span className="font-mono text-slate-900">{CENTRAL_DRIVE_EMAIL}</span> (or the project administrator Google account) to manage sessions, semesters, rosters, and submissions.
          </p>
          {user && !isFirebaseAdmin && (
            <div className="px-3.5 py-2.5 text-xs bg-amber-50 border border-amber-200 text-amber-900 rounded-lg">
              Currently signed into Google as <strong>{user.email}</strong>, which is not an authorized administrator Google account. Switch to <strong>{CENTRAL_DRIVE_EMAIL}</strong> below.
            </div>
          )}
          <GoogleSignInButton
            onClick={onGoogleSignIn}
            disabled={signingIn}
            label="Sign in with Google"
          />
        </div>
      </section>
    );
  }

  // ============================================
  // RENDER: FULL ADMIN DASHBOARD
  // ============================================
  return (
    <div className="max-w-7xl mx-auto px-6 py-8 space-y-8">
      {/* Top Status & Drive Control Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600">
            <span className="font-semibold text-slate-900 text-sm">Admin Console ({adminId})</span>
            <span className="text-slate-300">·</span>
            <span>Google Account: <strong className="text-slate-900">{user?.email}</strong></span>
            <span className="text-slate-300">·</span>
            <span className={driveConnected ? 'text-emerald-700 font-medium' : 'text-slate-500 font-medium'}>
              {driveConnected ? 'Google Drive Connected' : 'Central Drive Not Configured'}
            </span>
          </div>
          <p className="text-xs text-slate-500">
            Target Drive Storage: <span className="font-mono text-slate-700">{CENTRAL_DRIVE_EMAIL}</span>
            {driveConfig?.rootFolderId && (
              <>
                <span className="mx-2 text-slate-300">·</span>
                <span>Root Folder: </span>
                {safeExternalUrl(driveConfig.rootFolderUrl) ? (
                  <a
                    href={safeExternalUrl(driveConfig.rootFolderUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-700 hover:underline inline-flex items-center gap-1"
                  >
                    {driveConfig.rootFolderName}
                    <ExternalLink className="w-3 h-3" />
                  </a>
                ) : (
                  <span>{driveConfig.rootFolderName}</span>
                )}
              </>
            )}
            {lastDriveSyncAt && (
              <>
                <span className="mx-2 text-slate-300">·</span>
                <span>Drive synced at {lastDriveSyncAt}</span>
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {driveConnected && (
            <>
              <button
                type="button"
                onClick={() => void syncFromGoogleDrive('manual')}
                disabled={syncingFromDrive || syncingDrive}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap disabled:opacity-60"
              >
                <CloudDownload className={`w-3.5 h-3.5 text-blue-700 ${syncingFromDrive ? 'animate-pulse' : ''}`} />
                {syncingFromDrive ? 'Syncing Drive...' : 'Sync from Drive'}
              </button>
              {!driveConfig?.rootFolderId && (
                <button
                  type="button"
                  onClick={handleInitializeDriveRoot}
                  disabled={syncingDrive}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap"
                >
                  <FolderPlus className="w-3.5 h-3.5 text-blue-700" />
                  Initialize Drive Root
                </button>
              )}
              {pendingSyncCount > 0 && (
                <button
                  type="button"
                  onClick={handleSyncAllPending}
                  disabled={syncingDrive}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 cursor-pointer whitespace-nowrap disabled:opacity-60"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncingDrive ? 'animate-spin' : ''}`} />
                  Sync {pendingSyncCount} Pending to Drive
                </button>
              )}
            </>
          )}
          <button
            type="button"
            onClick={onAdminLogout}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap"
          >
            <LogOut className="w-3.5 h-3.5" />
            Lock Admin
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`flex items-center justify-between gap-4 px-4 py-3 rounded-lg border text-sm ${
            feedback.kind === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : feedback.kind === 'warning'
              ? 'bg-amber-50 border-amber-300 text-amber-950'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          <span className="flex items-center gap-2">
            {feedback.kind === 'warning' && <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />}
            {feedback.text}
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-current opacity-70 hover:opacity-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Segmented Workspace Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
          <button
            type="button"
            onClick={() => setActiveTab('submissions')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              activeTab === 'submissions' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Submissions ({submissions.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('sessions')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              activeTab === 'sessions' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Sessions & Semesters ({sessions.length} / {semesters.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('papers')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              activeTab === 'papers' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Papers & Courses ({papers.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('professors')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              activeTab === 'professors' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Professors ({professors.length})
          </button>
        </div>

        <div className="flex items-center gap-4 text-xs text-slate-600 font-mono tabular-nums">
          <span>Synced: {submissions.filter((s) => s.driveSyncStatus === 'synced').length}</span>
          <span className="text-slate-300">·</span>
          <span>Pending Drive: {pendingSyncCount}</span>
        </div>
      </div>

      {/* ============================================ */}
      {/* TAB 1: SESSIONS & SEMESTERS                  */}
      {/* ============================================ */}
      {activeTab === 'sessions' && (
        <div className="space-y-8">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Add Session */}
            <form onSubmit={handleCreateSession} className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
              <h2 className="text-base font-semibold text-slate-900">Add Academic Session</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="new-session-name">
                    Session Name *
                  </label>
                  <input
                    id="new-session-name"
                    type="text"
                    required
                    maxLength={LIMITS.SESSION_NAME_MAX}
                    value={newSessionName}
                    onChange={(e) => setNewSessionName(e.target.value)}
                    placeholder="e.g. 2026-2027"
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="new-session-code">
                    Short Code *
                  </label>
                  <input
                    id="new-session-code"
                    type="text"
                    required
                    maxLength={LIMITS.SESSION_CODE_MAX}
                    value={newSessionCode}
                    onChange={(e) => setNewSessionCode(e.target.value)}
                    placeholder="e.g. 2026-27"
                    className="w-full h-9 px-3 text-sm font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={creatingSession}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 cursor-pointer disabled:opacity-60"
              >
                <Plus className="w-3.5 h-3.5" />
                {creatingSession ? 'Creating...' : 'Add Session & Drive Folder'}
              </button>
            </form>

            {/* Add Semester */}
            <form onSubmit={handleCreateSemester} className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
              <h2 className="text-base font-semibold text-slate-900">Add Semester (Session → Odd/Even → UG/PG [NEP/AEDP] → Semester)</h2>
              <div className={`grid grid-cols-1 sm:grid-cols-2 ${newSemAcademicLevel === 'UG' ? 'lg:grid-cols-5' : 'lg:grid-cols-4'} gap-4`}>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="new-sem-session">
                    1. Academic Session *
                  </label>
                  <select
                    id="new-sem-session"
                    value={newSemSessionId}
                    onChange={(e) => setNewSemSessionId(e.target.value)}
                    required
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                  >
                    {folderCatalogDedup.uniqueSessions.length === 0 && <option value="">Create a session first</option>}
                    {folderCatalogDedup.uniqueSessions.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <span className="block text-xs font-medium text-slate-700 mb-1">2. Odd / Even Term *</span>
                  <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg h-9">
                    {SEMESTER_PARITIES.map((parity) => (
                      <button
                        key={parity}
                        type="button"
                        onClick={() => setNewSemParity(parity)}
                        className={`text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                          newSemParity === parity
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {parity}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <span className="block text-xs font-medium text-slate-700 mb-1">3. Academic Level *</span>
                  <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg h-9">
                    {ACADEMIC_LEVELS.map((level) => (
                      <button
                        key={level}
                        type="button"
                        onClick={() => setNewSemAcademicLevel(level)}
                        className={`text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                          newSemAcademicLevel === level
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {level}
                      </button>
                    ))}
                  </div>
                </div>

                {newSemAcademicLevel === 'UG' && (
                  <div>
                    <span className="block text-xs font-medium text-slate-700 mb-1">4. UG Track *</span>
                    <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg h-9">
                      {UG_TRACKS.map((track) => (
                        <button
                          key={track}
                          type="button"
                          onClick={() => setNewSemUgTrack(track)}
                          className={`text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                            newSemUgTrack === track
                              ? 'bg-white text-slate-900 shadow-sm'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {track}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="new-sem-name">
                    {newSemAcademicLevel === 'UG' ? '5. Semester Name *' : '4. Semester Name *'}
                  </label>
                  <select
                    id="new-sem-name"
                    required
                    value={newSemName}
                    onChange={(e) => setNewSemName(e.target.value)}
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                  >
                    <option value="">Select Semester</option>
                    {SEMESTER_NAME_OPTIONS.map((semOption) => (
                      <option key={semOption} value={semOption}>
                        {semOption}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <button
                type="submit"
                disabled={creatingSemester || sessions.length === 0}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 cursor-pointer disabled:opacity-60"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                {creatingSemester ? 'Creating...' : 'Add Semester & Hierarchical Drive Folders'}
              </button>
            </form>
          </div>

          {/* Sessions & Semesters Ledger */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-slate-900">Configured Session & Semester Drive Folders</h3>
              {folderCatalogDedup.duplicateCount > 0 && (
                <div className="flex items-center gap-2.5 text-xs">
                  <span className="inline-flex items-center gap-1.5 text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-md">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-700" />
                    {folderCatalogDedup.duplicateCount} duplicate{' '}
                    {folderCatalogDedup.duplicateCount === 1 ? 'entry' : 'entries'} hidden
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setConfirmState({
                        open: true,
                        title: 'Remove Duplicate Folder Entries?',
                        description: `Permanently delete ${folderCatalogDedup.duplicateCount} duplicate session/semester ${
                          folderCatalogDedup.duplicateCount === 1 ? 'record' : 'records'
                        } from Firestore and keep the primary folder entries? Any linked papers or submissions will stay attached to the primary folder.`,
                        confirmLabel: 'Remove Duplicates',
                        destructive: true,
                        onConfirm: handleCleanupDuplicateFolders,
                      })
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1 font-medium text-amber-950 bg-amber-100 border border-amber-300 rounded-md hover:bg-amber-200 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Clean Up Duplicates
                  </button>
                </div>
              )}
            </div>
            {folderCatalogDedup.uniqueSemesters.length === 0 && folderCatalogDedup.uniqueStandaloneSessions.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                No academic sessions configured yet. Add a session and semester above.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-600">
                      <th className="py-2.5 px-4">Session</th>
                      <th className="py-2.5 px-4">Semester</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Odd / Even Semester</th>
                      <th className="py-2.5 px-4">Academic Level</th>
                      <th className="py-2.5 px-4">Status</th>
                      <th className="py-2.5 px-4">Google Drive Folder</th>
                      <th className="py-2.5 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-sm">
                    {folderCatalogDedup.uniqueSemesters.map((sem) => {
                      const folderUrl = safeExternalUrl(sem.driveFolderUrl);
                      return (
                        <tr key={sem.id} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4 font-medium text-slate-900">{sem.sessionName}</td>
                          <td className="py-3 px-4 text-slate-800">{sem.name}</td>
                          <td className="py-3 px-4 text-xs font-medium text-slate-800">
                            <span className="inline-flex items-center px-2 py-0.5 rounded bg-slate-100 text-slate-800 whitespace-nowrap">
                              {sem.semesterParity === 'Even' ? 'Even Semester' : 'Odd Semester'}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-xs font-medium text-slate-800">
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-100 text-slate-800">
                              {sem.academicLevel || 'UG'}
                              {(sem.academicLevel || 'UG') === 'UG' && sem.ugTrack ? ` (${sem.ugTrack})` : ''}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-xs">
                            <span className={sem.status === 'active' ? 'text-emerald-700 font-medium' : 'text-slate-500'}>
                              {sem.status === 'active' ? 'Active' : 'Closed'}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-xs">
                            {sem.driveFolderId ? (
                              folderUrl ? (
                                <a
                                  href={folderUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-blue-700 hover:underline font-mono"
                                >
                                  {sem.driveFolderId.slice(0, 14)}...
                                  <ExternalLink className="w-3 h-3" />
                                </a>
                              ) : (
                                <span className="font-mono text-slate-600">{sem.driveFolderId}</span>
                              )
                            ) : (
                              <button
                                type="button"
                                disabled={!driveConnected}
                                onClick={async () => {
                                  try {
                                    await provisionSemesterFolder(sem);
                                    setFeedback({ kind: 'success', text: `Created Drive folder for ${sem.sessionName} · ${sem.name}.` });
                                  } catch (err: unknown) {
                                    setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Folder creation failed.' });
                                  }
                                }}
                                className="text-blue-700 hover:underline disabled:text-slate-400 cursor-pointer"
                              >
                                Provision Drive Folder
                              </button>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right space-x-3 text-xs">
                            <button
                              type="button"
                              onClick={() =>
                                setConfirmState({
                                  open: true,
                                  title: `${sem.status === 'active' ? 'Close' : 'Reopen'} Semester?`,
                                  description: `Change "${sem.sessionName} · ${sem.name}" status to ${
                                    sem.status === 'active' ? 'closed' : 'active'
                                  }?`,
                                  confirmLabel: 'Update Status',
                                  onConfirm: async () => {
                                    try {
                                      await updateDoc(doc(db, 'semesters', sem.id), {
                                        status: sem.status === 'active' ? 'closed' : 'active',
                                        updatedAt: serverTimestamp(),
                                      });
                                    } catch (err) {
                                      handleFirestoreError(err, OperationType.UPDATE, `semesters/${sem.id}`);
                                    }
                                  },
                                })
                              }
                              className="text-slate-600 hover:text-slate-900 cursor-pointer"
                            >
                              {sem.status === 'active' ? 'Close' : 'Activate'}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setConfirmState({
                                  open: true,
                                  title: 'Delete Semester?',
                                  description: `Delete "${sem.sessionName} · ${sem.name}" from portal records?`,
                                  confirmLabel: 'Delete',
                                  destructive: true,
                                  onConfirm: async () => {
                                    try {
                                      await deleteDoc(doc(db, 'semesters', sem.id));
                                    } catch (err) {
                                      handleFirestoreError(err, OperationType.DELETE, `semesters/${sem.id}`);
                                    }
                                  },
                                })
                              }
                              className="text-red-700 hover:text-red-900 cursor-pointer"
                            >
                              Delete
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {folderCatalogDedup.uniqueStandaloneSessions.map((s) => (
                        <tr key={s.id} className="bg-slate-50/40 text-xs text-slate-600">
                          <td className="py-2.5 px-4 font-medium text-slate-900">{s.name}</td>
                          <td className="py-2.5 px-4 italic">No semesters added yet</td>
                          <td className="py-2.5 px-4">—</td>
                          <td className="py-2.5 px-4">—</td>
                          <td className="py-2.5 px-4">{s.status}</td>
                          <td className="py-2.5 px-4 font-mono">{s.driveFolderId || 'Not provisioned'}</td>
                          <td className="py-2.5 px-4 text-right">
                            <button
                              type="button"
                              onClick={() =>
                                setConfirmState({
                                  open: true,
                                  title: 'Delete Session?',
                                  description: `Delete academic session "${s.name}"?`,
                                  confirmLabel: 'Delete',
                                  destructive: true,
                                  onConfirm: async () => {
                                    try {
                                      await deleteDoc(doc(db, 'sessions', s.id));
                                    } catch (err) {
                                      handleFirestoreError(err, OperationType.DELETE, `sessions/${s.id}`);
                                    }
                                  },
                                })
                              }
                              className="text-red-700 hover:text-red-900 cursor-pointer"
                            >
                              Delete Session
                            </button>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ============================================ */}
      {/* TAB 2: COURSE PAPERS (MAJOR/MINOR/SEC/MDC)   */}
      {/* ============================================ */}
      {activeTab === 'papers' && (
        <div className="space-y-6">
          <form onSubmit={handleCreatePaper} className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Add Paper Code & Name</h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Assign MAJOR, MINOR, SEC, or MDC papers to any Session and Odd/Even Semester for student submissions.
              </p>
            </div>

            <div className={`grid grid-cols-1 ${parentSemesterForForm?.academicLevel === 'PG' ? 'md:grid-cols-2' : 'md:grid-cols-3'} gap-4`}>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="paper-session">
                  Session *
                </label>
                <select
                  id="paper-session"
                  value={newPaperSessionId}
                  onChange={(e) => setNewPaperSessionId(e.target.value)}
                  required
                  className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                >
                  {sessions.length === 0 && <option value="">Create a session first</option>}
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="paper-semester">
                  Semester (Odd / Even) *
                </label>
                <select
                  id="paper-semester"
                  value={newPaperSemesterId}
                  onChange={(e) => setNewPaperSemesterId(e.target.value)}
                  required
                  disabled={paperFormSemesters.length === 0}
                  className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700 disabled:bg-slate-50"
                >
                  {paperFormSemesters.length === 0 && <option value="">Add a semester first</option>}
                  {paperFormSemesters.map((sem) => (
                    <option key={sem.id} value={sem.id}>
                      {sem.name} ({sem.semesterParity || 'Odd'} · {sem.academicLevel || 'UG'}{sem.ugTrack ? ` - ${sem.ugTrack}` : ''})
                    </option>
                  ))}
                </select>
              </div>

              {parentSemesterForForm?.academicLevel !== 'PG' && (
                <div>
                  <span className="block text-xs font-medium text-slate-700 mb-1">Course Category *</span>
                  <div className="grid grid-cols-4 gap-1 p-1 bg-slate-100 rounded-lg h-9">
                    {COURSE_TYPES.map((ct) => (
                      <button
                        key={ct}
                        type="button"
                        onClick={() => setNewPaperCourseType(ct)}
                        className={`text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                          newPaperCourseType === ct
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {ct}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="paper-code">
                  Paper Code *
                </label>
                <input
                  id="paper-code"
                  type="text"
                  required
                  maxLength={LIMITS.PAPER_CODE_MAX}
                  value={newPaperCode}
                  onChange={(e) => setNewPaperCode(e.target.value)}
                  placeholder="e.g. MATH-MJ-101"
                  className="w-full h-9 px-3 text-sm font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="paper-name">
                  Paper Name *
                </label>
                <input
                  id="paper-name"
                  type="text"
                  required
                  maxLength={LIMITS.PAPER_NAME_MAX}
                  value={newPaperName}
                  onChange={(e) => setNewPaperName(e.target.value)}
                  placeholder="e.g. Calculus & Real Analysis"
                  className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <button
                  type="submit"
                  disabled={creatingPaper || paperFormSemesters.length === 0}
                  className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 cursor-pointer disabled:opacity-60 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {creatingPaper ? 'Saving...' : 'Add Paper'}
                </button>
                {(newPaperCode.trim() || newPaperName.trim()) && (
                  <span className="text-xs text-slate-500 truncate" title={`${newPaperCode.trim()} — ${newPaperName.trim()}`}>
                    {newPaperCode.trim() || 'CODE'} — {newPaperName.trim() || 'Paper Name'}
                  </span>
                )}
              </div>
            </div>
          </form>

          {/* Papers Directory Table */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-slate-900">Configured Papers ({filteredPapers.length})</h3>
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative w-full sm:w-56">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="search"
                    value={paperSearch}
                    onChange={(e) => setPaperSearch(e.target.value)}
                    placeholder="Search code or paper name..."
                    className="w-full h-8 pl-9 pr-3 text-xs bg-white border border-slate-300 rounded-lg"
                  />
                </div>
                <select
                  value={paperFilterSessionId}
                  onChange={(e) => setPaperFilterSessionId(e.target.value)}
                  className="h-8 px-2.5 text-xs bg-white border border-slate-300 rounded-lg"
                >
                  <option value="all">All Sessions</option>
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <select
                  value={paperFilterParity}
                  onChange={(e) => setPaperFilterParity(e.target.value as 'all' | SemesterParity)}
                  className="h-8 px-2.5 text-xs bg-white border border-slate-300 rounded-lg"
                >
                  <option value="all">Odd & Even</option>
                  <option value="Odd">Odd Semester</option>
                  <option value="Even">Even Semester</option>
                </select>
                <select
                  value={paperFilterCourseType}
                  onChange={(e) => setPaperFilterCourseType(e.target.value as 'all' | CourseType)}
                  className="h-8 px-2.5 text-xs bg-white border border-slate-300 rounded-lg"
                >
                  <option value="all">All Categories</option>
                  {COURSE_TYPES.map((ct) => (
                    <option key={ct} value={ct}>
                      {ct}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {filteredPapers.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                No papers configured matching these filters. Add a paper code and name above.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-600">
                      <th className="py-2.5 px-4">Paper Code & Name</th>
                      <th className="py-2.5 px-4">Category</th>
                      <th className="py-2.5 px-4">Academic Level</th>
                      <th className="py-2.5 px-4">Session & Semester</th>
                      <th className="py-2.5 px-4">Status</th>
                      <th className="py-2.5 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-sm">
                    {filteredPapers.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50/70">
                        <td className="py-3 px-4">
                          <span className="font-mono font-medium text-slate-900">{p.paperCode}</span>
                          <span className="mx-2 text-slate-300">—</span>
                          <span className="text-slate-800">{p.paperName}</span>
                        </td>
                        <td className="py-3 px-4 text-xs font-semibold tracking-wide text-blue-800">
                          {p.courseType || '—'}
                        </td>
                        <td className="py-3 px-4 text-xs font-medium text-slate-800">
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-100 text-slate-800">
                            {p.academicLevel || 'UG'}
                            {(p.academicLevel || 'UG') === 'UG' && p.ugTrack ? ` (${p.ugTrack})` : ''}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-700">
                          {p.sessionName} · {p.semesterName} · {p.semesterParity}
                        </td>
                        <td className="py-3 px-4 text-xs">
                          <span className={p.status === 'active' ? 'text-emerald-700 font-medium' : 'text-slate-500'}>
                            {p.status === 'active' ? 'Active' : 'Archived'}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right space-x-3 text-xs">
                          <button
                            type="button"
                            onClick={() =>
                              setConfirmState({
                                open: true,
                                title: `${p.status === 'active' ? 'Archive' : 'Activate'} Paper?`,
                                description: `Change "${p.paperCodeAndName}"${p.courseType ? ` (${p.courseType})` : ''} status to ${
                                  p.status === 'active' ? 'archived' : 'active'
                                }?`,
                                confirmLabel: 'Update Status',
                                onConfirm: async () => {
                                  try {
                                    await updateDoc(doc(db, 'papers', p.id), {
                                      status: p.status === 'active' ? 'archived' : 'active',
                                      updatedAt: serverTimestamp(),
                                    });
                                  } catch (err) {
                                    handleFirestoreError(err, OperationType.UPDATE, `papers/${p.id}`);
                                  }
                                },
                              })
                            }
                            className="text-slate-600 hover:text-slate-900 cursor-pointer"
                          >
                            {p.status === 'active' ? 'Archive' : 'Activate'}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setConfirmState({
                                open: true,
                                title: 'Delete Paper?',
                                description: `Permanently delete "${p.paperCodeAndName}"${p.courseType ? ` (${p.courseType})` : ''}?`,
                                confirmLabel: 'Delete',
                                destructive: true,
                                onConfirm: async () => {
                                  try {
                                    await deleteDoc(doc(db, 'papers', p.id));
                                  } catch (err) {
                                    handleFirestoreError(err, OperationType.DELETE, `papers/${p.id}`);
                                  }
                                },
                              })
                            }
                            className="text-red-700 hover:text-red-900 cursor-pointer"
                          >
                            Delete
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ============================================ */}
      {/* TAB 2: EXCEL STUDENT ROSTER                  */}
      {/* ============================================ */}
      {activeTab === 'students' && (
        <div className="space-y-6">
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Import Students Data (Excel Sheet)</h2>
                <p className="text-xs text-slate-600 mt-0.5">
                  Upload an .xlsx, .xls, or .csv sheet containing Name, College Roll No, University Roll No, Email, and Department.
                </p>
              </div>
              <div className="flex items-center gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={handleDownloadSampleExcel}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  Sample Excel Template
                </button>
                <button
                  type="button"
                  onClick={() => setShowAddStudent((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 cursor-pointer whitespace-nowrap"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  Add Individual Student
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Target Session *</label>
                <select
                  value={importSessionId}
                  onChange={(e) => setImportSessionId(e.target.value)}
                  className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg"
                >
                  {sessions.length === 0 && <option value="">No sessions available</option>}
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Target Semester *</label>
                <select
                  value={importSemesterId}
                  onChange={(e) => setImportSemesterId(e.target.value)}
                  className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg"
                >
                  {importSemesters.length === 0 && <option value="">No semesters in session</option>}
                  {importSemesters.map((sem) => (
                    <option key={sem.id} value={sem.id}>
                      {sem.name} {sem.semesterParity ? `(${sem.semesterParity})` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Excel File (.xlsx / .csv)</label>
                <label className="flex items-center justify-center gap-2 h-9 px-3 border border-dashed border-slate-300 rounded-lg bg-slate-50 hover:border-blue-600 cursor-pointer text-xs text-slate-700">
                  <FileSpreadsheet className="w-4 h-4 text-emerald-700" />
                  <span>Choose Spreadsheet</span>
                  <input
                    ref={excelInputRef}
                    type="file"
                    accept=".xlsx,.csv"
                    onChange={handleExcelUpload}
                    className="sr-only"
                  />
                </label>
              </div>
            </div>

            {showAddStudent && (
              <form onSubmit={handleAddManualStudent} className="pt-4 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-5 gap-3 items-end">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Student Name *</label>
                  <input
                    type="text"
                    required
                    value={manualStudent.name}
                    onChange={(e) => setManualStudent({ ...manualStudent, name: e.target.value })}
                    className="w-full h-9 px-2.5 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">College Roll No *</label>
                  <input
                    type="text"
                    required
                    value={manualStudent.collegeRollNo}
                    onChange={(e) => setManualStudent({ ...manualStudent, collegeRollNo: e.target.value })}
                    className="w-full h-9 px-2.5 text-sm font-mono border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">University Roll No *</label>
                  <input
                    type="text"
                    required
                    value={manualStudent.universityRollNo}
                    onChange={(e) => setManualStudent({ ...manualStudent, universityRollNo: e.target.value })}
                    className="w-full h-9 px-2.5 text-sm font-mono border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Email (for auto-match)</label>
                  <input
                    type="email"
                    value={manualStudent.email}
                    onChange={(e) => setManualStudent({ ...manualStudent, email: e.target.value })}
                    className="w-full h-9 px-2.5 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
                <button
                  type="submit"
                  className="h-9 px-4 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 cursor-pointer"
                >
                  Save Student
                </button>
              </form>
            )}

            {parsedRoster.length > 0 && (
              <div className="pt-4 border-t border-slate-200 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-800">
                    Previewing {parsedRoster.length} parsed students from spreadsheet
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setParsedRoster([])}
                      className="px-3 py-1.5 text-xs text-slate-600 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
                    >
                      Clear
                    </button>
                    <button
                      type="button"
                      onClick={handleImportParsedRoster}
                      disabled={importingRoster || !importSessionId || !importSemesterId}
                      className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 cursor-pointer disabled:opacity-60"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {importingRoster ? 'Importing...' : `Import ${parsedRoster.length} Students`}
                    </button>
                  </div>
                </div>
                <div className="max-h-56 overflow-y-auto border border-slate-200 rounded-lg">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 sticky top-0">
                      <tr>
                        <th className="py-2 px-3">Name</th>
                        <th className="py-2 px-3">College Roll No</th>
                        <th className="py-2 px-3">University Roll No</th>
                        <th className="py-2 px-3">Email</th>
                        <th className="py-2 px-3">Department</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {parsedRoster.slice(0, 50).map((r, idx) => (
                        <tr key={`${r.collegeRollNo}-${idx}`}>
                          <td className="py-1.5 px-3 font-medium">{r.name}</td>
                          <td className="py-1.5 px-3 font-mono tabular-nums">{r.collegeRollNo}</td>
                          <td className="py-1.5 px-3 font-mono tabular-nums">{r.universityRollNo}</td>
                          <td className="py-1.5 px-3 text-slate-600">{r.email || '—'}</td>
                          <td className="py-1.5 px-3 text-slate-600">{r.department}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>

          {/* Directory Table */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-slate-900">Enrolled Students Directory</h3>
              <div className="relative w-full sm:w-72">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={studentSearch}
                  onChange={(e) => setStudentSearch(e.target.value)}
                  placeholder="Search name, roll no, email..."
                  className="w-full h-9 pl-9 pr-3 text-sm bg-white border border-slate-300 rounded-lg"
                />
              </div>
            </div>
            {filteredStudents.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                No student records found. Upload an Excel sheet above to populate the roster.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-600">
                      <th className="py-2.5 px-4">Name</th>
                      <th className="py-2.5 px-4">College Roll No</th>
                      <th className="py-2.5 px-4">University Roll No</th>
                      <th className="py-2.5 px-4">Email</th>
                      <th className="py-2.5 px-4">Session / Semester</th>
                      <th className="py-2.5 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-sm">
                    {filteredStudents.map((st) => (
                      <tr key={st.id} className="hover:bg-slate-50/70">
                        <td className="py-2.5 px-4 font-medium text-slate-900">{st.name}</td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-xs text-slate-700">{st.collegeRollNo}</td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-xs text-slate-700">{st.universityRollNo}</td>
                        <td className="py-2.5 px-4 text-xs text-slate-600">{st.email || '—'}</td>
                        <td className="py-2.5 px-4 text-xs text-slate-600">
                          {st.sessionName} · {st.semesterName}
                        </td>
                        <td className="py-2.5 px-4 text-right">
                          <button
                            type="button"
                            onClick={() =>
                              setConfirmState({
                                open: true,
                                title: 'Remove Student Record?',
                                description: `Delete "${st.name}" (${st.collegeRollNo}) from the student roster?`,
                                confirmLabel: 'Remove',
                                destructive: true,
                                onConfirm: async () => {
                                  try {
                                    await deleteDoc(doc(db, 'students', st.id));
                                  } catch (err) {
                                    handleFirestoreError(err, OperationType.DELETE, `students/${st.id}`);
                                  }
                                },
                              })
                            }
                            className="p-1.5 text-slate-500 hover:text-red-700 rounded-md cursor-pointer"
                            title="Delete student"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ============================================ */}
      {/* TAB 3: ALL SUBMISSIONS & REPORTS             */}
      {/* ============================================ */}
      {activeTab === 'submissions' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative w-full sm:w-64">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={subSearch}
                  onChange={(e) => setSubSearch(e.target.value)}
                  placeholder="Search file name, student, roll, subject..."
                  className="w-full h-9 pl-9 pr-3 text-sm bg-white border border-slate-300 rounded-lg"
                />
              </div>

              <select
                aria-label="Filter by Session"
                value={filterSessionId}
                onChange={(e) => setFilterSessionId(e.target.value)}
                className="h-9 px-3 text-xs bg-white border border-slate-300 rounded-lg"
              >
                <option value="all">All Sessions</option>
                {folderCatalogDedup.uniqueSessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by UG / PG"
                value={filterAcademicLevel}
                onChange={(e) => {
                  const nextLevel = e.target.value as 'all' | AcademicLevel;
                  setFilterAcademicLevel(nextLevel);
                  if (nextLevel === 'PG') {
                    setFilterUgTrack('all');
                    setFilterCourseType('all');
                  }
                }}
                className="h-9 px-3 text-xs bg-white border border-slate-300 rounded-lg"
              >
                <option value="all">UG / PG: All</option>
                {ACADEMIC_LEVELS.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by NEP / AEDP"
                value={filterUgTrack}
                disabled={filterAcademicLevel === 'PG'}
                onChange={(e) => setFilterUgTrack(e.target.value as 'all' | UgTrack)}
                className="h-9 px-3 text-xs bg-white border border-slate-300 rounded-lg disabled:bg-slate-50 disabled:text-slate-400"
              >
                <option value="all">NEP / AEDP: All</option>
                {UG_TRACKS.map((track) => (
                  <option key={track} value={track}>
                    {track}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by Paper Name"
                value={filterPaperName}
                onChange={(e) => setFilterPaperName(e.target.value)}
                className="h-9 px-3 text-xs bg-white border border-slate-300 rounded-lg max-w-[220px]"
              >
                <option value="all">Paper Name: All</option>
                {submissionPaperOptions.map((paperLabel) => (
                  <option key={paperLabel} value={paperLabel}>
                    {paperLabel}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by Submitted to"
                value={filterProfessorName}
                onChange={(e) => setFilterProfessorName(e.target.value)}
                className="h-9 px-3 text-xs bg-white border border-slate-300 rounded-lg max-w-[200px]"
              >
                <option value="all">Submitted to: All</option>
                {submissionProfessorOptions.map((profName) => (
                  <option key={profName} value={profName}>
                    {profName}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by MAJOR / MINOR / MDC / SEC"
                value={filterCourseType}
                disabled={filterAcademicLevel === 'PG'}
                onChange={(e) => setFilterCourseType(e.target.value as 'all' | CourseType)}
                className="h-9 px-3 text-xs bg-white border border-slate-300 rounded-lg disabled:bg-slate-50 disabled:text-slate-400"
              >
                <option value="all">MAJOR / MINOR / MDC / SEC: All</option>
                {(['MAJOR', 'MINOR', 'MDC', 'SEC'] as CourseType[]).map((ct) => (
                  <option key={ct} value={ct}>
                    {ct}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={handleExportSubmissionsExcel}
              disabled={filteredSubmissions.length === 0}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              Export Excel Ledger
            </button>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            {filteredSubmissions.length === 0 ? (
              <div className="p-10 text-center text-sm text-slate-500">
                No matching student submissions found.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-600">
                      <th className="py-2.5 px-4">Student & Roll Nos</th>
                      <th className="py-2.5 px-4">File & Subject</th>
                      <th className="py-2.5 px-4">Session / Semester</th>
                      <th className="py-2.5 px-4">UG / PG</th>
                      <th className="py-2.5 px-4">NEP / AEDP</th>
                      <th className="py-2.5 px-4 text-right">Size</th>
                      <th className="py-2.5 px-4">Drive Storage</th>
                      <th className="py-2.5 px-4">Review Status</th>
                      <th className="py-2.5 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-sm">
                    {filteredSubmissions.map((sub) => {
                      const safeDriveLink = safeExternalUrl(sub.driveWebViewLink);
                      const matchedSem = semesters.find((s) => s.id === sub.semesterId);
                      const academicLevelLabel = sub.academicLevel || matchedSem?.academicLevel || '';
                      const ugTrackLabel =
                        academicLevelLabel === 'PG' ? '' : sub.ugTrack || matchedSem?.ugTrack || '';
                      return (
                      <tr key={sub.id} className="hover:bg-slate-50/70">
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900">{sub.studentName}</div>
                          <div className="text-xs font-mono tabular-nums text-slate-500">
                            Col: {sub.collegeRollNo} · Uni: {sub.universityRollNo}
                          </div>
                        </td>
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900 flex items-center gap-1.5">
                            {safeDriveLink ? (
                              <a
                                href={safeDriveLink}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-blue-700 hover:underline truncate max-w-[260px]"
                                title={sub.fileName}
                              >
                                {sub.fileName}
                              </a>
                            ) : (
                              <span className="truncate max-w-[260px]" title={sub.fileName}>
                                {sub.fileName}
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-slate-500">
                            {sub.subject} · {sub.courseType ? `${sub.courseType} · ` : ''}
                            {sub.professorName}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-700">
                          <div>{sub.sessionName}</div>
                          <div className="text-slate-500">
                            {sub.semesterName}
                            {sub.semesterParity ? ` (${sub.semesterParity})` : ''}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-xs font-medium text-slate-700 whitespace-nowrap">
                          {academicLevelLabel || '—'}
                        </td>
                        <td className="py-3 px-4 text-xs font-medium text-slate-700 whitespace-nowrap">
                          {ugTrackLabel || '—'}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-xs">
                          <div className="text-slate-900">{formatBytes(sub.compressedSizeBytes)}</div>
                          {sub.wasCompressed && (
                            <div className="text-slate-400">from {formatBytes(sub.originalSizeBytes)}</div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-xs">
                          {sub.driveSyncStatus === 'synced' ? (
                            <span className="text-emerald-700 font-medium">Synced</span>
                          ) : (
                            <button
                              type="button"
                              disabled={!driveConnected}
                              onClick={async () => {
                                try {
                                  await syncSingleSubmissionToDrive(sub);
                                  setFeedback({ kind: 'success', text: `Synced "${sub.fileName}" to Google Drive.` });
                                } catch (err: unknown) {
                                  if (err instanceof ApiError && (err.status === 409 || err.code === 'FILE_ALREADY_EXISTS')) {
                                    setFeedback({
                                      kind: 'warning',
                                      text: `Warning: file already exist ("${sub.fileName}") in this folder.`,
                                    });
                                  } else {
                                    setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Sync failed.' });
                                  }
                                }
                              }}
                              className="inline-flex items-center gap-1 text-amber-700 hover:text-amber-900 font-medium cursor-pointer disabled:opacity-50"
                            >
                              <CloudUpload className="w-3.5 h-3.5" />
                              Push to Drive
                            </button>
                          )}
                        </td>
                        <td className="py-3 px-4">
                          <select
                            value={sub.status}
                            onChange={(e) => {
                              const nextStatus = e.target.value as SubmissionStatus;
                              setConfirmState({
                                open: true,
                                title: 'Update Submission Status?',
                                description: `Change "${sub.studentName}" (${sub.subject}) status from "${sub.status}" to "${nextStatus}"? Finalized submissions cannot be edited by students.`,
                                confirmLabel: 'Update Status',
                                onConfirm: async () => {
                                  try {
                                    await updateDoc(doc(db, 'submissions', sub.id), {
                                      status: nextStatus,
                                      updatedAt: serverTimestamp(),
                                    });
                                  } catch (err) {
                                    handleFirestoreError(err, OperationType.UPDATE, `submissions/${sub.id}`);
                                  }
                                },
                              });
                            }}
                            className="h-8 px-2 text-xs bg-white border border-slate-300 rounded-md capitalize"
                          >
                            <option value="submitted">Submitted</option>
                            <option value="reviewed">Reviewed</option>
                            <option value="finalized">Finalized</option>
                          </select>
                        </td>
                        <td className="py-3 px-4 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            {safeDriveLink && (
                              <a
                                href={safeDriveLink}
                                target="_blank"
                                rel="noopener noreferrer"
                                title="Open in Google Drive"
                                className="p-1.5 text-slate-600 hover:text-blue-700 hover:bg-blue-50 rounded-md"
                              >
                                <ExternalLink className="w-4 h-4" />
                              </a>
                            )}
                            <button
                              type="button"
                              onClick={() => setPreviewSubmission(sub)}
                              title="View PDF"
                              className="p-1.5 text-slate-600 hover:text-blue-700 hover:bg-blue-50 rounded-md cursor-pointer"
                            >
                              <Eye className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setConfirmState({
                                  open: true,
                                  title: 'Delete Submission?',
                                  description: `Permanently delete "${sub.fileName}" submitted by ${sub.studentName} from Firestore and Google Drive?`,
                                  confirmLabel: 'Delete Permanently',
                                  destructive: true,
                                  onConfirm: async () => {
                                    if (sub.driveFileId && driveConnected) {
                                      await deleteDriveFile(sub.driveFileId, adminToken).catch(() => undefined);
                                    }
                                    if (sub.stagedFileId) {
                                      await deleteVaultFile(sub.stagedFileId, adminToken).catch(() => undefined);
                                      await deleteDoc(doc(db, 'stagedPdfs', sub.stagedFileId)).catch(() => undefined);
                                    }
                                    try {
                                      await deleteDoc(doc(db, 'submissions', sub.id));
                                    } catch (err) {
                                      handleFirestoreError(err, OperationType.DELETE, `submissions/${sub.id}`);
                                    }
                                  },
                                })
                              }
                              title="Delete Submission"
                              className="p-1.5 text-slate-600 hover:text-red-700 hover:bg-red-50 rounded-md cursor-pointer"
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
        </div>
      )}

      {activeTab === 'professors' && (
        <div className="space-y-6">
          <form onSubmit={handleCreateProfessor} className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Add Professor</h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Register professors for department assignments and student portal selection.
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="prof-name">
                  Professor Name *
                </label>
                <input
                  id="prof-name"
                  type="text"
                  required
                  maxLength={120}
                  value={newProfName}
                  onChange={(e) => setNewProfName(e.target.value)}
                  placeholder="e.g. Dr. R. K. Verma"
                  className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="prof-dept">
                  Department *
                </label>
                <input
                  id="prof-dept"
                  type="text"
                  required
                  maxLength={100}
                  value={newProfDept}
                  onChange={(e) => setNewProfDept(e.target.value)}
                  placeholder="e.g. Mathematics & PCB"
                  className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                />
              </div>
              <div className="flex items-center gap-3">
                <div className="flex-1">
                  <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="prof-email">
                    Email (Optional)
                  </label>
                  <input
                    id="prof-email"
                    type="email"
                    maxLength={256}
                    value={newProfEmail}
                    onChange={(e) => setNewProfEmail(e.target.value)}
                    placeholder="e.g. rkverma@example.com"
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700/20 focus:border-blue-700"
                  />
                </div>
                <button
                  type="submit"
                  disabled={creatingProf}
                  className="inline-flex items-center gap-1.5 px-4 h-9 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 cursor-pointer disabled:opacity-60 whitespace-nowrap self-end"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {creatingProf ? 'Adding...' : 'Add Professor'}
                </button>
              </div>
            </div>
          </form>

          {/* Professors Ledger */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4 flex-wrap">
              <h3 className="text-sm font-semibold text-slate-900">Registered Professors ({professors.length})</h3>
              <div className="relative w-64">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={profSearch}
                  onChange={(e) => setProfSearch(e.target.value)}
                  placeholder="Search professors..."
                  className="w-full h-9 pl-9 pr-3 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-700"
                />
              </div>
            </div>
            {professors.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                No professors registered yet. Add a professor above.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-600">
                      <th className="py-2.5 px-4">Name</th>
                      <th className="py-2.5 px-4">Department</th>
                      <th className="py-2.5 px-4">Email</th>
                      <th className="py-2.5 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-sm">
                    {professors
                      .filter((p) => {
                        const q = profSearch.trim().toLowerCase();
                        if (!q) return true;
                        return p.name.toLowerCase().includes(q) || p.department.toLowerCase().includes(q) || (p.email || '').toLowerCase().includes(q);
                      })
                      .map((p) => (
                        <tr key={p.id} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4 font-medium text-slate-900">{p.name}</td>
                          <td className="py-3 px-4 text-slate-700">{p.department}</td>
                          <td className="py-3 px-4 text-slate-600 font-mono text-xs">{p.email || '—'}</td>
                          <td className="py-3 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => handleDeleteProfessor(p)}
                              title="Delete professor"
                              className="p-1.5 text-slate-600 hover:text-red-700 hover:bg-red-50 rounded-md cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      <PdfPreviewModal
        submission={previewSubmission}
        adminToken={adminToken}
        onClose={() => setPreviewSubmission(null)}
      />

      {confirmState && (
        <ConfirmDialog
          open={confirmState.open}
          title={confirmState.title}
          description={confirmState.description}
          confirmLabel={confirmState.confirmLabel}
          destructive={confirmState.destructive}
          busy={confirmBusy}
          onConfirm={runConfirmed}
          onCancel={() => setConfirmState(null)}
        />
      )}
    </div>
  );
}
