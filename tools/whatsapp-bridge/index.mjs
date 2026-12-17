// Option B bridge: runs on any always-on machine (not inside the ERP server).
// Setup: npm install; set the variables below; npm start; scan the QR code once with the SPARE
// number's WhatsApp (Linked devices) that is a member of the construction group.
//
//   ERP_URL       https://<erp backend>/api/integrations/progress-intake/photo   (shown in the ERP: Photo intake > Settings)
//   INTAKE_TOKEN  the token made in the ERP (Photo intake > Settings > New bridge token)
//   GROUP_NAME    exact name of the WhatsApp group to read (or GROUP_JID=1203...@g.us)
//
// Only photos of that one group are sent; no other chat is read, nothing is stored here.
import baileys from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';

const { default: makeWASocket, useMultiFileAuthState, downloadMediaMessage, DisconnectReason, fetchLatestBaileysVersion } = baileys;
const { ERP_URL, INTAKE_TOKEN, GROUP_NAME, GROUP_JID } = process.env;
if (!ERP_URL || !INTAKE_TOKEN || !(GROUP_NAME || GROUP_JID)) {
  console.error('Set ERP_URL, INTAKE_TOKEN and GROUP_NAME (or GROUP_JID).');
  process.exit(1);
}
const logger = pino({ level: 'warn' });
const groupIds = new Map(); // jid -> is the chosen group

async function isChosenGroup(sock, jid) {
  if (!jid?.endsWith('@g.us')) return false;
  if (GROUP_JID) return jid === GROUP_JID;
  if (!groupIds.has(jid)) groupIds.set(jid, (await sock.groupMetadata(jid)).subject === GROUP_NAME);
  return groupIds.get(jid);
}

async function send(buffer, msg, caption) {
  const form = new FormData();
  form.set('file', new Blob([buffer], { type: msg.message.imageMessage.mimetype || 'image/jpeg' }), `${msg.key.id}.jpg`);
  form.set('externalId', msg.key.id);
  form.set('sender', msg.pushName || '');
  form.set('caption', caption || '');
  form.set('takenAt', new Date(Number(msg.messageTimestamp) * 1000).toISOString());
  const res = await fetch(ERP_URL, { method: 'POST', headers: { 'x-intake-token': INTAKE_TOKEN }, body: form });
  const body = await res.json().catch(() => ({}));
  console.log(new Date().toISOString(), msg.key.id, res.status, body.verdict || body.status || '');
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('auth');
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({ version, auth: state, logger, syncFullHistory: false });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) qrcode.generate(qr, { small: true });
    if (connection === 'open') console.log('Connected. Watching the group for photos.');
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.error('Logged out (or banned). Delete the auth folder and scan the QR code again, or use another number.');
        process.exit(2);
      }
      setTimeout(start, 3000);
    }
  });
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        const image = msg.message?.imageMessage;
        if (!image || msg.key.fromMe || !(await isChosenGroup(sock, msg.key.remoteJid))) continue;
        const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
        await send(buffer, msg, image.caption);
      } catch (err) {
        console.error('Photo failed:', err.message);
      }
    }
  });
}
start();
