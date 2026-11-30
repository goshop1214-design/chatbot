import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const PAYMENT_DURATION_MS = 20 * 60 * 1000; // 20 minutes

export const DATA_DIR = process.env.VERCEL
  ? path.join(os.tmpdir(), 'goshop-data')
  : path.resolve('data');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const DEFAULT_SETTINGS = {
  businessName: 'Go Shop',
  accountName: 'Nazeer Mai',
  easypaisaNumber: '03305789505',
  iban: 'PK96TMFB0000000102386862',
  paymentInstructions: 'QR code scan karke payment karein, phir screenshot bhejein.',
  qrPayload: '',
  customQrImagePath: null, // optional override if admin uploads a custom static QR image
  adminPhone: '', // optional: digits only e.g. 923001234567 to receive WhatsApp alerts & use /verify
  timerMinutes: 20,
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function formatRemaining(ms) {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function jidToPhone(jid = '') {
  return jid.split('@')[0].split(':')[0];
}

export class PaymentStore {
  constructor() {
    ensureDataDir();
    this.sessions = new Map();
    this.settings = { ...DEFAULT_SETTINGS };
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(SESSIONS_FILE)) {
        const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
        for (const [jid, session] of Object.entries(raw)) {
          this.sessions.set(jid, session);
        }
      }
    } catch {
      this.sessions = new Map();
    }

    try {
      if (fs.existsSync(SETTINGS_FILE)) {
        const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
        this.settings = { ...DEFAULT_SETTINGS, ...raw };
      }
    } catch {
      this.settings = { ...DEFAULT_SETTINGS };
    }
  }

  saveSessions() {
    ensureDataDir();
    if (this.sessions.size === 0) {
      if (fs.existsSync(SESSIONS_FILE)) {
        fs.unlinkSync(SESSIONS_FILE);
      }
      return;
    }
    const obj = Object.fromEntries(this.sessions.entries());
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  }

  saveSettings() {
    ensureDataDir();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(this.settings, null, 2), 'utf8');
  }

  updateSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    this.saveSettings();
    return this.settings;
  }

  getSession(jid) {
    return this.sessions.get(jid) || null;
  }

  getSessionById(id) {
    for (const s of this.sessions.values()) {
      if (s.id === id) return s;
    }
    return null;
  }

  getSessionByPhone(phone) {
    const clean = String(phone).replace(/\D/g, '');
    for (const s of this.sessions.values()) {
      if (s.phone === clean) return s;
    }
    return null;
  }

  listSessions() {
    const now = Date.now();
    return Array.from(this.sessions.values())
      .map((s) => ({
        ...s,
        remainingMs: s.status === 'AWAITING_PAYMENT' ? Math.max(0, s.expiresAt - now) : 0,
        remainingFormatted:
          s.status === 'AWAITING_PAYMENT' ? formatRemaining(s.expiresAt - now) : '00:00',
      }))
      .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  }

  startPaymentSession(jid, { name = '', amount = '' } = {}) {
    const now = Date.now();
    const durationMs = (Number(this.settings.timerMinutes) || 20) * 60 * 1000;
    const existing = this.sessions.get(jid);

    const session = {
      id: existing?.id || crypto.randomBytes(6).toString('hex'),
      jid,
      phone: jidToPhone(jid),
      name: name || existing?.name || jidToPhone(jid),
      amount: amount || existing?.amount || '',
      status: 'AWAITING_PAYMENT',
      locked: false,
      qrRemoved: false,
      qrMessageKey: null,
      timerMessageKey: null,
      proofText: '',
      proofImageBase64: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + durationMs,
      lastLockNoticeAt: 0,
      history: [
        ...(existing?.history || []).slice(-19),
        { at: now, event: 'QR_SENT', detail: `20-min timer started${amount ? ` (${amount})` : ''}` },
      ],
    };

    this.sessions.set(jid, session);
    this.saveSessions();
    return session;
  }

  attachMessageKeys(jid, { qrMessageKey, timerMessageKey }) {
    const s = this.sessions.get(jid);
    if (!s) return null;
    if (qrMessageKey) s.qrMessageKey = qrMessageKey;
    if (timerMessageKey) s.timerMessageKey = timerMessageKey;
    s.updatedAt = Date.now();
    this.saveSessions();
    return s;
  }

  markCustomerPaid(jid, { proofText = '', proofImageBase64 = null } = {}) {
    const s = this.sessions.get(jid);
    if (!s) return null;
    const now = Date.now();
    s.status = 'LOCKED_PENDING_VERIFICATION';
    s.locked = true;
    s.proofText = proofText;
    if (proofImageBase64) s.proofImageBase64 = proofImageBase64;
    s.updatedAt = now;
    s.history.push({
      at: now,
      event: 'CUSTOMER_PAID_LOCKED',
      detail: proofText || 'Payment submitted; chat locked pending verification',
    });
    this.saveSessions();
    return s;
  }

  markQrRemoved(jid) {
    const s = this.sessions.get(jid);
    if (!s) return null;
    s.qrRemoved = true;
    s.qrMessageKey = null;
    s.updatedAt = Date.now();
    this.saveSessions();
    return s;
  }

  verifyPayment(jid, note = '') {
    const s = this.sessions.get(jid);
    if (!s) return null;
    const now = Date.now();
    s.status = 'VERIFIED';
    s.locked = false;
    s.updatedAt = now;
    s.history.push({
      at: now,
      event: 'ADMIN_VERIFIED',
      detail: note || 'Payment verified by admin; chat unlocked',
    });
    this.saveSessions();
    return s;
  }

  rejectPayment(jid, reason = '') {
    const s = this.sessions.get(jid);
    if (!s) return null;
    const now = Date.now();
    s.status = 'REJECTED';
    s.locked = false;
    s.updatedAt = now;
    s.history.push({
      at: now,
      event: 'ADMIN_REJECTED',
      detail: reason || 'Payment rejected by admin; chat unlocked',
    });
    this.saveSessions();
    return s;
  }

  expireSession(jid) {
    const s = this.sessions.get(jid);
    if (!s || s.status !== 'AWAITING_PAYMENT') return null;
    const now = Date.now();
    s.status = 'EXPIRED';
    s.locked = false;
    s.updatedAt = now;
    s.history.push({
      at: now,
      event: 'TIMER_EXPIRED',
      detail: '20-minute payment timer expired',
    });
    this.saveSessions();
    return s;
  }

  unlockChat(jid) {
    const s = this.sessions.get(jid);
    if (!s) return null;
    const now = Date.now();
    s.locked = false;
    if (s.status === 'LOCKED_PENDING_VERIFICATION') {
      s.status = 'IDLE';
    }
    s.updatedAt = now;
    s.history.push({ at: now, event: 'ADMIN_UNLOCKED', detail: 'Chat manually unlocked' });
    this.saveSessions();
    return s;
  }

  removeSession(jid) {
    const existed = this.sessions.delete(jid);
    if (existed) {
      this.saveSessions();
    }
    return existed;
  }
}

