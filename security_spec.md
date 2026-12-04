# Firestore Security Specification

## 1. Data Invariants

1. **Verified Identity**: All database writes and private reads require `request.auth != null && request.auth.token.email_verified == true`.
2. **Admin Isolation**: Administrative operations (sessions, semesters, student Excel roster imports, Drive configuration, submission status finalization) are strictly restricted to verified bootstrapped administrators (`malikmrutyunjay016@gmail.com`, `assignmentmathspcb@gmail.com`) or explicit UIDs in `/admins/{uid}`.
3. **Referential Integrity**: Every semester must reference an existing session (`/sessions/$(incoming().sessionId)`). Every submission must reference an existing session and semester.
4. **Student PII Isolation**: Student roster documents (`/students/{studentId}`) contain PII (`email`, `collegeRollNo`, `universityRollNo`) and can only be read by admins or the verified user whose email matches `resource.data.email`.
5. **700 KB PDF Size Ceiling**: Every submission record enforces `compressedSizeBytes >= 1 && compressedSizeBytes <= 716800` at the rule boundary.
6. **Immutable Ownership & Timestamps**: `ownerUid`, `ownerEmail`, and `createdAt` are immutable after creation; timestamps must match `request.time`.
7. **Terminal State Locking**: Once a submission reaches `status == 'finalized'`, students cannot modify or delete it; only admins can override.

## 2. The "Dirty Dozen" Adversarial Payloads

1. **Unverified Email Spoof**: Request with `email: "assignmentmathspcb@gmail.com"` and `email_verified: false` creating a session -> DENIED.
2. **Shadow / Ghost Field Injection**: Student submission containing an extra `isVerified: true` field -> DENIED via `keys().hasOnly(...)`.
3. **Role Self-Escalation**: Non-admin student attempting to create `/admins/{uid}` -> DENIED.
4. **Oversized Compressed File**: Submission payload with `compressedSizeBytes: 850000` (> 716,800 bytes) -> DENIED.
5. **Owner Spoofing on Create**: Student A creating a submission with `ownerUid: "student-B-uid"` -> DENIED.
6. **Owner Hijack on Update**: Student A updating Student B's submission or changing `ownerUid` -> DENIED.
7. **Terminal State Bypass**: Student editing a submission whose `status` is `'finalized'` -> DENIED.
8. **Status Shortcutting**: Student creating or updating a submission directly with `status: 'finalized'` -> DENIED.
9. **ID Poisoning**: Document ID with 500 characters or invalid characters (`../admin`) -> DENIED via `isValidId()`.
10. **Orphaned Submission**: Submission referencing a non-existent `sessionId` or `semesterId` -> DENIED via `exists(...)`.
11. **Timestamp Forgery**: Create/update payload with backdated `createdAt` / `updatedAt != request.time` -> DENIED.
12. **Blanket Roster Scraping**: Unprivileged student executing `list` on `/students` without matching `email == request.auth.token.email` -> DENIED.
