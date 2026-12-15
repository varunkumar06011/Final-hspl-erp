import { Router, Request, Response } from 'express';
import { handleWebhook, isCloudConfigured, isValidSignature, isValidVerifyToken } from '../services/whatsapp-cloud.service';
import { logger } from '../utils/logger';

/** Option A: Meta's webhook for the WhatsApp Business number (mounted at /integrations/whatsapp, no login: signed instead). */
const router = Router();

// Meta calls this once when the webhook is saved in the app dashboard.
router.get('/webhook', (req: Request, res: Response) => {
  if (!isCloudConfigured()) return res.status(503).json({ error: 'WhatsApp is not configured', code: 'WHATSAPP_NOT_CONFIGURED' });
  if (req.query['hub.mode'] === 'subscribe' && isValidVerifyToken(req.query['hub.verify_token'])) {
    return res.status(200).type('text/plain').send(String(req.query['hub.challenge'] ?? ''));
  }
  res.status(403).json({ error: 'Forbidden' });
});

router.post('/webhook', (req: Request, res: Response) => {
  if (!isCloudConfigured()) return res.status(503).json({ error: 'WhatsApp is not configured', code: 'WHATSAPP_NOT_CONFIGURED' });
  const raw = (req as unknown as { rawBody?: Buffer }).rawBody;
  if (!isValidSignature(raw, req.headers['x-hub-signature-256'])) return res.status(401).json({ error: 'Bad signature' });
  // Answer at once (Meta retries slow answers), read the photos behind it.
  res.sendStatus(200);
  handleWebhook(req.body).catch((err) => logger.warn({ msg: `[whatsapp] webhook failed: ${(err as Error).message}` }));
});

export default router;
