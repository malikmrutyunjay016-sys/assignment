import { sendJson, type VercelRequest, type VercelResponse } from '../lib/adminAuth.js';

export default function handler(req: VercelRequest, res: VercelResponse): void {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }
  sendJson(res, 200, { ok: true });
}
