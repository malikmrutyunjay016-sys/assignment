import crypto from 'node:crypto';
import fs from 'node:fs';
import multer from 'multer';
import {
  confinePath,
  MAX_UPLOAD_BYTES,
  sanitizeFilename,
  sendJson,
  VAULT_DIR,
  verifyFirebaseCaller,
  type VaultMetadata,
  type VercelRequest,
  type VercelResponse,
} from '../../lib/adminAuth.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const MAX_VERCEL_PDF_BYTES = 716_800; // 700 KiB ceiling

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
});

interface MulterRequest extends VercelRequest {
  file?: Express.Multer.File;
}

function parseSinglePdfUpload(req: MulterRequest, res: VercelResponse): Promise<Express.Multer.File | null> {
  return new Promise((resolve, reject) => {
    upload.single('file')(req as unknown as Parameters<ReturnType<typeof upload.single>>[0], res as unknown as Parameters<ReturnType<typeof upload.single>>[1], (err?: unknown) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(req.file || null);
    });
  });
}

export default async function handler(req: MulterRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  let file: Express.Multer.File | null = null;
  try {
    file = await parseSinglePdfUpload(req, res);
  } catch (err: unknown) {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      sendJson(res, 413, { error: 'PDF upload exceeds maximum input size limit.' });
      return;
    }
    sendJson(res, 400, { error: err instanceof Error ? err.message : 'Unable to read uploaded file.' });
    return;
  }

  if (!file) {
    sendJson(res, 400, { error: 'No PDF file was uploaded.' });
    return;
  }

  const originalName = sanitizeFilename(file.originalname || 'document.pdf');
  const isPdfMagic = file.buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'));
  if (!isPdfMagic) {
    sendJson(res, 400, { error: 'Only valid PDF documents are accepted.' });
    return;
  }

  if (file.buffer.length > MAX_VERCEL_PDF_BYTES) {
    const sizeKb = Math.ceil(file.buffer.length / 1024);
    sendJson(res, 422, {
      error: `This PDF is ${sizeKb} KB, which exceeds the 700 KB limit. Automatic Ghostscript compression is not available on Vercel serverless deployments—please compress the PDF to 700 KB or less and upload again.`,
    });
    return;
  }

  const caller = await verifyFirebaseCaller(req);
  const stagedFileId = crypto.randomUUID().replace(/-/g, '');
  fs.mkdirSync(VAULT_DIR, { recursive: true });

  const vaultOutput = confinePath(VAULT_DIR, `${stagedFileId}.pdf`);
  const vaultMetaPath = confinePath(VAULT_DIR, `${stagedFileId}.meta.json`);

  try {
    fs.writeFileSync(vaultOutput, file.buffer);
    const vaultSecret = crypto.randomBytes(24).toString('hex');
    const meta: VaultMetadata = {
      stagedFileId,
      vaultSecret,
      ownerUid: caller?.uid || 'student_portal',
      ownerEmail: (caller?.email || '').toLowerCase(),
      fileName: originalName,
      originalSizeBytes: file.buffer.length,
      compressedSizeBytes: file.buffer.length,
      wasCompressed: false,
      profile: 'original-under-limit',
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(vaultMetaPath, JSON.stringify(meta, null, 2));

    sendJson(res, 200, {
      stagedFileId,
      vaultToken: vaultSecret,
      fileName: originalName,
      originalSizeBytes: file.buffer.length,
      compressedSizeBytes: file.buffer.length,
      wasCompressed: false,
      profile: 'original-under-limit',
      pdfBase64: file.buffer.toString('base64'),
    });
  } catch (err: unknown) {
    if (fs.existsSync(vaultOutput)) {
      try {
        fs.unlinkSync(vaultOutput);
      } catch {
        // ignore cleanup error
      }
    }
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'PDF processing failed.' });
  }
}
