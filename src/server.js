import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import multer from 'multer';
import { PaymentStore, formatRemaining, DATA_DIR } from './store.js';
import { WhatsAppPayBot } from './bot.js';

const PORT = Number(process.env.PORT) || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const upload = multer({
  dest: UPLOADS_DIR,
  limits: { fileSize: 5 * 1024 * 1024 },
});

const app = express();
const server = http.createServer(app);
const io = new SocketIOServer(server);

app.use(express.json());
app.use('/uploads', express.static(UPLOADS_DIR));
app.use(express.static(path.resolve('public')));

const store = new PaymentStore();
const bot = new WhatsAppPayBot({ store, io, baseUrl: BASE_URL });

io.on('connection', (socket) => {
  socket.emit('bot:status', {
    status: bot.status,
    loginQrDataUrl: bot.loginQrDataUrl,
    me: bot.me,
  });
  socket.emit('sessions:update', store.listSessions());
  socket.emit('chats:update', bot.listChats());
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, status: bot.status, uptime: Math.floor(process.uptime()) });
});

app.get('/api/export-auth', (_req, res) => {
  res.json({ authStateB64: bot.exportAuthBase64() });
});

app.get('/api/state', (_req, res) => {
  res.json({
    bot: {
      status: bot.status,
      loginQrDataUrl: bot.loginQrDataUrl,
      me: bot.me,
    },
    settings: store.settings,
    sessions: store.listSessions(),
    chats: bot.listChats(),
  });
});

app.get('/api/chats/:jid/messages', (req, res) => {
  const jid = decodeURIComponent(req.params.jid);
  res.json({
    jid,
    messages: bot.getChatMessages(jid),
    session: store.getSession(jid),
  });
});

app.post('/api/chats/:jid/send-qr', async (req, res) => {
  try {
    const jid = decodeURIComponent(req.params.jid);
    const { amount = '' } = req.body || {};
    const cleanAmt = String(amount).replace(/[^\d.]/g, '');
    const session = await bot.sendPaymentQR(jid, {
      amount: cleanAmt ? `Rs. ${cleanAmt}` : '',
      rawAmount: cleanAmt,
    });
    res.json({ ok: true, session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/timer/:id', (req, res) => {
  const session = store.getSessionById(req.params.id);
  if (!session) {
    return res.status(404).json({ error: 'Timer session not found' });
  }
  const remainingMs =
    session.status === 'AWAITING_PAYMENT' ? Math.max(0, session.expiresAt - Date.now()) : 0;
  res.json({
    id: session.id,
    name: session.name,
    amount: session.amount,
    status: session.status,
    locked: session.locked,
    qrRemoved: session.qrRemoved,
    expiresAt: session.expiresAt,
    remainingMs,
    remainingFormatted: formatRemaining(remainingMs),
    businessName: store.settings.businessName,
  });
});

app.get('/timer/:id', (_req, res) => {
  res.sendFile(path.resolve('public/timer.html'));
});

app.post('/api/send-qr', async (req, res) => {
  try {
    const { phone, name, amount } = req.body || {};
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    if (!cleanPhone) {
      return res.status(400).json({ error: 'Valid phone number with country code is required.' });
    }
    const jid = `${cleanPhone}@s.whatsapp.net`;
    const session = await bot.sendPaymentQR(jid, { name, amount });
    res.json({ ok: true, session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sessions/:jid/verify', async (req, res) => {
  try {
    const jid = decodeURIComponent(req.params.jid);
    const { note } = req.body || {};
    const session = await bot.verifyCustomer(jid, note);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json({ ok: true, session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sessions/:jid/reject', async (req, res) => {
  try {
    const jid = decodeURIComponent(req.params.jid);
    const { reason } = req.body || {};
    const session = await bot.rejectCustomer(jid, reason);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json({ ok: true, session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/settings', (req, res) => {
  const { businessName, accountName, iban, paymentInstructions, qrPayload, adminPhone, timerMinutes } = req.body || {};
  const updated = store.updateSettings({
    ...(businessName !== undefined ? { businessName } : {}),
    ...(accountName !== undefined ? { accountName } : {}),
    ...(iban !== undefined ? { iban } : {}),
    ...(paymentInstructions !== undefined ? { paymentInstructions } : {}),
    ...(qrPayload !== undefined ? { qrPayload } : {}),
    ...(adminPhone !== undefined ? { adminPhone } : {}),
    ...(timerMinutes !== undefined ? { timerMinutes: Number(timerMinutes) || 20 } : {}),
  });
  res.json({ ok: true, settings: updated });
});

app.post('/api/upload-qr', upload.single('qrImage'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No image uploaded' });
  }
  const ext = path.extname(req.file.originalname || '.png') || '.png';
  const finalPath = path.join(UPLOADS_DIR, `custom-qr${ext}`);
  fs.renameSync(req.file.path, finalPath);
  const updated = store.updateSettings({ customQrImagePath: finalPath });
  res.json({ ok: true, settings: updated, previewUrl: `/uploads/custom-qr${ext}?t=${Date.now()}` });
});

app.post('/api/clear-custom-qr', (_req, res) => {
  const updated = store.updateSettings({ customQrImagePath: null });
  res.json({ ok: true, settings: updated });
});

app.post('/api/logout', async (_req, res) => {
  await bot.logout();
  res.json({ ok: true });
});

if (!process.env.VERCEL) {
  server.listen(PORT, () => {
    console.log(`🚀 WhatsApp PayBot Dashboard running at ${BASE_URL}`);
    bot.start().catch((err) => console.error('[WhatsApp] Startup error:', err));

    // Keep-alive self-ping for Render when RENDER_EXTERNAL_URL is present
    if (process.env.RENDER_EXTERNAL_URL) {
      setInterval(() => {
        fetch(`${process.env.RENDER_EXTERNAL_URL}/health`).catch(() => {});
      }, 9 * 60 * 1000);
    }
  });
}

export default app;

