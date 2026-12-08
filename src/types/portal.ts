export const BOOTSTRAPPED_ADMIN_EMAILS = [
  'malikmrutyunjay016@gmail.com',
  'assignmentmathspcb@gmail.com',
] as const;

export const CENTRAL_DRIVE_EMAIL = 'assignmentmathspcb@gmail.com';
export const CENTRAL_DRIVE_ROOT_FOLDER = 'Maths PCB Academic Repository';
export const MAX_COMPRESSED_PDF_BYTES = 716_800; // 700 KB

export const LIMITS = {
  ID_MAX: 128,
  ID_PATTERN: /^[a-zA-Z0-9_-]+$/,
  SESSION_NAME_MIN: 2,
  SESSION_NAME_MAX: 80,
  SESSION_CODE_MIN: 2,
  SESSION_CODE_MAX: 32,
  SEMESTER_NAME_MIN: 2,
  SEMESTER_NAME_MAX: 80,
  STUDENT_NAME_MIN: 2,
  STUDENT_NAME_MAX: 120,
  ROLL_MIN: 1,
  ROLL_MAX: 60,
  EMAIL_MAX: 256,
  DEPARTMENT_MAX: 100,
  SUBJECT_MIN: 2,
  SUBJECT_MAX: 210,
  PAPER_CODE_MIN: 1,
  PAPER_CODE_MAX: 40,
  PAPER_NAME_MIN: 2,
  PAPER_NAME_MAX: 160,
  PAPER_COMBINED_MIN: 3,
  PAPER_COMBINED_MAX: 210,
  PROFESSOR_MIN: 2,
  PROFESSOR_MAX: 120,
  FILE_NAME_MAX: 200,
  URL_MAX: 512,
} as const;

export type DocumentType = 'Assignment' | 'Lab Report' | 'Project Report' | 'Term Paper';
export type SubmissionStatus = 'submitted' | 'reviewed' | 'finalized';
export type DriveSyncStatus = 'synced' | 'pending_drive_sync';
export type SemesterParity = 'Odd' | 'Even';
export type CourseType = 'MAJOR' | 'MINOR' | 'SEC' | 'MDC';
export type AcademicLevel = 'UG' | 'PG';

export const SEMESTER_PARITIES: SemesterParity[] = ['Odd', 'Even'];
export const SEMESTER_NAME_OPTIONS = [
  '1st SEM',
  '2nd SEM',
  '3rd SEM',
  '4th SEM',
  '5th SEM',
  '6th SEM',
  '7th SEM',
  '8th SEM',
] as const;
export const COURSE_TYPES: CourseType[] = ['MAJOR', 'MINOR', 'SEC', 'MDC'];
export const ACADEMIC_LEVELS: AcademicLevel[] = ['UG', 'PG'];

export interface AcademicSession {
  id: string;
  name: string;
  code: string;
  status: 'active' | 'archived';
  driveFolderId: string;
  driveFolderUrl: string;
  createdByUid: string;
  createdAt: unknown;
  updatedAt: unknown;
}

export type UgTrack = 'NEP' | 'AEDP';
export const UG_TRACKS: UgTrack[] = ['NEP', 'AEDP'];

export interface AcademicSemester {
  id: string;
  sessionId: string;
  sessionName: string;
  name: string;
  semesterParity?: SemesterParity;
  academicLevel?: AcademicLevel;
  ugTrack?: UgTrack | '';
  status: 'active' | 'closed';
  driveFolderId: string;
  driveFolderUrl: string;
  createdByUid: string;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface AcademicPaper {
  id: string;
  sessionId: string;
  semesterId: string;
  sessionName: string;
  semesterName: string;
  semesterParity: SemesterParity;
  academicLevel?: AcademicLevel;
  ugTrack?: UgTrack | '';
  courseType: CourseType | '';
  paperCode: string;
  paperName: string;
  paperCodeAndName: string;
  driveFolderId?: string;
  driveFolderUrl?: string;
  status: 'active' | 'archived';
  createdByUid: string;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface StudentRosterEntry {
  id: string;
  name: string;
  collegeRollNo: string;
  universityRollNo: string;
  email: string;
  sessionId: string;
  semesterId: string;
  sessionName: string;
  semesterName: string;
  academicLevel?: AcademicLevel;
  ugTrack?: UgTrack | '';
  department: string;
  createdByUid: string;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface AssignmentSubmission {
  id: string;
  ownerUid: string;
  ownerEmail: string;
  studentName: string;
  collegeRollNo: string;
  universityRollNo: string;
  subject: string;
  courseType?: CourseType | '';
  paperCode?: string;
  semesterParity?: SemesterParity | '';
  academicLevel?: AcademicLevel | '';
  ugTrack?: UgTrack | '';
  professorName: string;
  documentType: DocumentType;
  sessionId: string;
  semesterId: string;
  sessionName: string;
  semesterName: string;
  fileName: string;
  originalSizeBytes: number;
  compressedSizeBytes: number;
  wasCompressed: boolean;
  stagedFileId: string;
  driveFileId: string;
  driveFolderId: string;
  driveWebViewLink: string;
  driveSyncStatus: DriveSyncStatus;
  status: SubmissionStatus;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface AcademicProfessor {
  id: string;
  name: string;
  department: string;
  email?: string;
  createdByUid: string;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface DriveConfiguration {
  rootFolderId: string;
  rootFolderName: string;
  rootFolderUrl: string;
  connectedEmail: string;
  updatedByUid: string;
  updatedAt: unknown;
}

export function isBootstrappedAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  return BOOTSTRAPPED_ADMIN_EMAILS.includes(email.trim().toLowerCase() as (typeof BOOTSTRAPPED_ADMIN_EMAILS)[number]);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export function safeExternalUrl(url: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function buildDriveFileName(
  universityRollNo: string,
  studentName: string,
  fallbackFileName = 'submission.pdf'
): string {
  const cleanUniRoll = universityRollNo
    .trim()
    .replace(/[^a-zA-Z0-9-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const cleanStudentName = studentName
    .trim()
    .replace(/[^a-zA-Z0-9-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const parts = [cleanUniRoll, cleanStudentName].filter(Boolean);
  const extMatch = fallbackFileName.trim().match(/(\.[a-zA-Z0-9]{1,8})$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : '.pdf';
  const fallbackStem = fallbackFileName.trim().replace(/\.[^.]+$/, '') || 'submission';
  const stem = parts.length > 0 ? parts.join('_') : fallbackStem;
  const maxStemLen = Math.max(1, LIMITS.FILE_NAME_MAX - ext.length);
  return `${stem.slice(0, maxStemLen)}${ext}`;
}
