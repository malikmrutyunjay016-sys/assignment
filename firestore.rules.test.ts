/**
 * Adversarial Security Specification Verification Vectors ("Dirty Dozen")
 * Documents expected PERMISSION_DENIED invariants verified against firestore.rules.
 */

export interface SecurityTestCase {
  id: string;
  name: string;
  collection: string;
  operation: 'create' | 'update' | 'get' | 'list' | 'delete';
  expected: 'PERMISSION_DENIED';
  rationale: string;
}

export const DIRTY_DOZEN_CASES: SecurityTestCase[] = [
  {
    id: 'DD-01',
    name: 'Unverified Admin Email Spoof',
    collection: 'sessions',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    rationale: 'isAdmin() requires request.auth.token.email_verified == true before checking email.',
  },
  {
    id: 'DD-02',
    name: 'Shadow Field Injection on Submission',
    collection: 'submissions',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    rationale: 'isValidSubmission enforces data.keys().hasOnly([...]) rejecting unknown keys.',
  },
  {
    id: 'DD-03',
    name: 'Privilege Escalation via /admins Write',
    collection: 'admins',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    rationale: 'Only existing verified admins may write /admins/{uid}.',
  },
  {
    id: 'DD-04',
    name: 'PDF Exceeding 700 KB Limit',
    collection: 'submissions',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    rationale: 'isValidSubmission enforces compressedSizeBytes <= 716800.',
  },
  {
    id: 'DD-05',
    name: 'Owner UID Spoofing on Create',
    collection: 'submissions',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    rationale: 'Create rule enforces incoming().ownerUid == request.auth.uid.',
  },
  {
    id: 'DD-06',
    name: 'Cross-Student Submission Update',
    collection: 'submissions',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    rationale: 'Update rule enforces resource.data.ownerUid == request.auth.uid.',
  },
  {
    id: 'DD-07',
    name: 'Editing Finalized Submission',
    collection: 'submissions',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    rationale: 'Non-admin update requires resource.data.status != "finalized".',
  },
  {
    id: 'DD-08',
    name: 'Student Self-Finalizing Submission',
    collection: 'submissions',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    rationale: 'Non-admin update requires incoming().status == "submitted" and blocks status key mutation.',
  },
  {
    id: 'DD-09',
    name: 'Oversized / Malformed Document ID Poisoning',
    collection: 'submissions',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    rationale: 'isValidId enforces ^[a-zA-Z0-9_\\-]+$ and size <= 128.',
  },
  {
    id: 'DD-10',
    name: 'Orphaned Submission Without Valid Session/Semester',
    collection: 'submissions',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    rationale: 'Create enforces exists() on both /sessions/$(sessionId) and /semesters/$(semesterId).',
  },
  {
    id: 'DD-11',
    name: 'Client Timestamp Forgery',
    collection: 'submissions',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    rationale: 'Create and update enforce incoming().createdAt/updatedAt == request.time.',
  },
  {
    id: 'DD-12',
    name: 'Student Scraping Full /students Roster',
    collection: 'students',
    operation: 'list',
    expected: 'PERMISSION_DENIED',
    rationale: 'List rule requires resource.data.email == request.auth.token.email or isAdmin().',
  },
];
