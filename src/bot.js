import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import { formatRemaining, jidToPhone } from './store.js';
import { generateRaastQrBuffer, parseOwnerPayCommand } from './raastQr.js';

const AUTH_DIR = process.env.VERCEL
  ? path.join(os.tmpdir(), 'goshop-auth')
  : path.resolve('auth_info');

const PAY_TRIGGERS = ['pay', 'qr', 'payment', 'buy', 'order', 'send qr', 'fees', 'price'];
const PAID_TRIGGERS = ['paid', 'done', 'payment done', 'sent', 'pay done', 'transfer done', 'bhej diya'];

export class WhatsAppPayBot {
  constructor({ store, io, baseUrl = 'http://localhost:3000' }) {
    this.store = store;
    this.io = io;
    this.baseUrl = baseUrl;
    this.sock = null;
    this.status = 'disconnected'; // disconnected | connecting | qr | open
    this.loginQrDataUrl = null;
    this.me = null;
    this.ticker = null;
    this.lastChatEditAt = new Map();
    this.sentFreshUnder5Min = new Set();
    this.processedMsgIds = new Set();
    this.chats = new Map(); // jid -> { jid, name, phone, lastMessage, lastTimestamp }
    this.chatMessages = new Map(); // jid -> [{ id, fromMe, text, hasImage, timestamp }]
  }

  recordChat(jid, { name, lastMessage, timestamp } = {}) {
    if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') return;
    const existing = this.chats.get(jid) || {
      jid,
      name: jidToPhone(jid),
      phone: jidToPhone(jid),
      lastMessage: '',
      lastTimestamp: 0,
    };
    const updated = {
      ...existing,
      ...(name && name !== existing.phone ? { name } : {}),
      ...(lastMessage !== undefined ? { lastMessage } : {}),
      ...(timestamp ? { lastTimestamp: Math.max(existing.lastTimestamp || 0, timestamp) } : {}),
    };
    this.chats.set(jid, updated);
  }

  recordMessage(jid, { id, fromMe, text, hasImage, timestamp }) {
    if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') return;
    const list = this.chatMessages.get(jid) || [];
    if (id && list.some((m) => m.id === id)) return;
    list.push({
      id: id || `${Date.now()}-${Math.random()}`,
      fromMe: Boolean(fromMe),
      text: text || (hasImage ? '📷 Image' : ''),
      hasImage: Boolean(hasImage),
      timestamp: timestamp || Date.now(),
    });
    if (list.length > 60) list.shift();
    this.chatMessages.set(jid, list);
    this.io.emit('chat:message', { jid, messages: list });
  }

  listChats() {
    const sessionsByJid = new Map(this.store.listSessions().map((s) => [s.jid, s]));
    const allJids = new Set([...this.chats.keys(), ...sessionsByJid.keys()]);
    return Array.from(allJids)
      .map((jid) => {
        const c = this.chats.get(jid) || {
          jid,
          name: jidToPhone(jid),
          phone: jidToPhone(jid),
          lastMessage: '',
          lastTimestamp: 0,
        };
        const session = sessionsByJid.get(jid) || null;
        return {
          ...c,
          session,
        };
      })
      .sort((a, b) => {
        const ta = Math.max(a.lastTimestamp || 0, a.session?.updatedAt || 0);
        const tb = Math.max(b.lastTimestamp || 0, b.session?.updatedAt || 0);
        return tb - ta;
      });
  }

  getChatMessages(jid) {
    return this.chatMessages.get(jid) || [];
  }

  emitState() {
    this.io.emit('bot:status', {
      status: this.status,
      loginQrDataUrl: this.loginQrDataUrl,
      me: this.me,
    });
    this.io.emit('sessions:update', this.store.listSessions());
    this.io.emit('chats:update', this.listChats());
  }

  restoreAuthFromEnv() {
    const b64 = process.env.AUTH_STATE_B64;
    if (!b64) return;
    const credsPath = path.join(AUTH_DIR, 'creds.json');
    if (fs.existsSync(credsPath)) return;
    try {
      const files = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
      if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
      for (const [name, contentB64] of Object.entries(files)) {
        fs.writeFileSync(path.join(AUTH_DIR, path.basename(name)), Buffer.from(contentB64, 'base64'));
      }
      console.log('[WhatsApp] Restored auth_info from AUTH_STATE_B64');
    } catch (err) {
      console.error('[WhatsApp] Failed to restore AUTH_STATE_B64:', err.message);
    }
  }

  exportAuthBase64() {
    if (!fs.existsSync(AUTH_DIR)) return '';
    const files = {};
    for (const name of fs.readdirSync(AUTH_DIR)) {
      const full = path.join(AUTH_DIR, name);
      if (fs.statSync(full).isFile()) {
        files[name] = fs.readFileSync(full).toString('base64');
      }
    }
    return Buffer.from(JSON.stringify(files), 'utf8').toString('base64');
  }

  async start() {
    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }
    this.restoreAuthFromEnv();

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    this.status = 'connecting';
    this.emitState();

    this.sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['PayBot Dashboard', 'Chrome', '1.0.0'],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      keepAliveIntervalMs: 25000,
    });

    this.sock.ev.on('creds.update', saveCreds);

    this.sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.status = 'qr';
        this.loginQrDataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
        this.emitState();
      }

      if (connection === 'open') {
        this.status = 'open';
        this.loginQrDataUrl = null;
        this.me = this.sock.user || null;
        console.log('[WhatsApp] Connected as:', this.me?.id || 'Unknown');
        this.emitState();
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        console.log('[WhatsApp] Connection closed. Code:', statusCode, 'Reconnect:', shouldReconnect);
        this.status = 'disconnected';
        this.loginQrDataUrl = null;
        this.emitState();

        if (shouldReconnect) {
          setTimeout(() => this.start().catch(console.error), 3000);
        }
      }
    });

    this.sock.ev.on('chats.upsert', (chats) => {
      for (const c of chats) {
        this.recordChat(c.id, {
          name: c.name || c.notify,
          timestamp: c.conversationTimestamp ? Number(c.conversationTimestamp) * 1000 : undefined,
        });
      }
      this.io.emit('chats:update', this.listChats());
    });

    this.sock.ev.on('chats.update', (updates) => {
      for (const c of updates) {
        this.recordChat(c.id, {
          name: c.name || c.notify,
          timestamp: c.conversationTimestamp ? Number(c.conversationTimestamp) * 1000 : undefined,
        });
      }
      this.io.emit('chats:update', this.listChats());
    });

    this.sock.ev.on('contacts.upsert', (contacts) => {
      for (const c of contacts) {
        this.recordChat(c.id, { name: c.notify || c.name || c.verifiedName });
      }
      this.io.emit('chats:update', this.listChats());
    });

    this.sock.ev.on('messaging-history.set', ({ chats = [], contacts = [], messages = [] }) => {
      for (const c of contacts) {
        this.recordChat(c.id, { name: c.notify || c.name || c.verifiedName });
      }
      for (const c of chats) {
        this.recordChat(c.id, {
          name: c.name || c.notify,
          timestamp: c.conversationTimestamp ? Number(c.conversationTimestamp) * 1000 : undefined,
        });
      }
      for (const m of messages) {
        const jid = m.key?.remoteJid;
        if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') continue;
        const text = this.extractText(m);
        const isImg = this.hasImage(m);
        const ts = Number(m.messageTimestamp || 0) * 1000;
        this.recordChat(jid, {
          name: !m.key.fromMe ? m.pushName : undefined,
          lastMessage: text || (isImg ? '📷 Image' : ''),
          timestamp: ts,
        });
        this.recordMessage(jid, {
          id: m.key?.id,
          fromMe: m.key?.fromMe,
          text,
          hasImage: isImg,
          timestamp: ts,
        });
      }
      this.io.emit('chats:update', this.listChats());
    });

    this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      for (const msg of messages) {
        if (!msg.message) continue;
        const msgId = msg.key?.id;
        if (msgId && this.processedMsgIds.has(msgId)) continue;

        const jid = msg.key.remoteJid;
        if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') continue;

        const text = this.extractText(msg);
        const isImg = this.hasImage(msg);
        const ts = Number(msg.messageTimestamp || 0) * 1000 || Date.now();

        this.recordChat(jid, {
          name: !msg.key.fromMe ? msg.pushName : undefined,
          lastMessage: text || (isImg ? '📷 Image' : ''),
          timestamp: ts,
        });
        this.recordMessage(jid, {
          id: msgId,
          fromMe: msg.key.fromMe,
          text,
          hasImage: isImg,
          timestamp: ts,
        });
        this.io.emit('chats:update', this.listChats());

        // Ignore old history sync messages on 'append'; allow recent phone-sent fromMe commands
        if (type === 'append') {
          const ageMs = Date.now() - ts;
          if (!msg.key.fromMe || ageMs > 30000) continue;
        }

        if (msgId) {
          this.processedMsgIds.add(msgId);
          if (this.processedMsgIds.size > 1000) {
            const first = this.processedMsgIds.values().next().value;
            this.processedMsgIds.delete(first);
          }
        }

        try {
          if (msg.key.fromMe) {
            await this.handleOwnerOutgoingMessage(msg);
          } else {
            await this.handleIncomingMessage(msg);
          }
        } catch (err) {
          console.error('[WhatsApp] Error handling message:', err);
        }
      }
    });

    this.startTimerLoop();
  }

  async logout() {
    try {
      if (this.sock) {
        await this.sock.logout();
      }
    } catch {
      // ignore
    }
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
    this.status = 'disconnected';
    this.loginQrDataUrl = null;
    this.me = null;
    this.emitState();
    setTimeout(() => this.start().catch(console.error), 1000);
  }

  extractText(msg) {
    let m = msg.message;
    if (!m) return '';
    if (m.deviceSentMessage?.message) m = m.deviceSentMessage.message;
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    return (
      m.conversation ||
      m.extendedTextMessage?.text ||
      m.imageMessage?.caption ||
      m.documentMessage?.caption ||
      ''
    ).trim();
  }

  hasImage(msg) {
    return Boolean(msg.message?.imageMessage);
  }

  async handleIncomingMessage(msg) {
    const jid = msg.key.remoteJid;
    const phone = jidToPhone(jid);
    const pushName = msg.pushName || phone;
    const text = this.extractText(msg);
    const lower = text.toLowerCase();
    const isImage = this.hasImage(msg);

    // 1. Check if sender is configured Admin running WhatsApp commands
    const adminPhone = String(this.store.settings.adminPhone || '').replace(/\D/g, '');
    if (adminPhone && phone === adminPhone && lower.startsWith('/')) {
      await this.handleAdminCommand(jid, text);
      return;
    }

    const session = this.store.getSession(jid);

    // 2. If customer chat is LOCKED, block all normal interactions until admin verifies/rejects
    if (session?.locked) {
      const now = Date.now();
      if (now - (session.lastLockNoticeAt || 0) > 8000) {
        session.lastLockNoticeAt = now;
        this.store.saveSessions();
        await this.sock.sendMessage(jid, {
          text:
            '🔒 *Aapki chat abhi LOCKED hai.*\n\n' +
            'Aapki payment verification pending hai. Jab tak Admin payment *Verify* ya *Reject* nahi karta, yeh chat locked rahegi.',
        });
      }
      return;
    }

    // 3. If customer is currently AWAITING_PAYMENT and sends "paid" or a payment screenshot
    if (session?.status === 'AWAITING_PAYMENT') {
      const isPaidKeyword = PAID_TRIGGERS.some((kw) => lower === kw || lower.includes(kw));
      if (isPaidKeyword || isImage) {
        let proofImageBase64 = null;
        if (isImage) {
          try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {});
            proofImageBase64 = `data:image/jpeg;base64,${buffer.toString('base64')}`;
          } catch (e) {
            console.error('[WhatsApp] Could not download proof image:', e.message);
          }
        }
        await this.processCustomerPaid(jid, {
          proofText: text || (isImage ? 'Payment screenshot sent' : 'Customer marked as paid'),
          proofImageBase64,
        });
        return;
      }

      if (PAY_TRIGGERS.some((kw) => lower === kw)) {
        const remaining = formatRemaining(session.expiresAt - Date.now());
        await this.sock.sendMessage(jid, {
          text:
            `⏱️ Aapka payment timer pehle se chal raha hai: *${remaining}* remaining.\n` +
            `Payment karne ke baad screenshot bhejein.`,
        });
        return;
      }
    }

    // No auto-QR or auto-welcome when owner hasn't issued /payment or /easypasia
  }

  async handleOwnerOutgoingMessage(msg) {
    const jid = msg.key.remoteJid;
    const text = this.extractText(msg);
    if (!text.startsWith('/')) return;

    const lower = text.toLowerCase();

    // 1. Owner types /paybot <amount> or /payment <amount> or /pay <amount> inside a customer's chat
    const payCmd = parseOwnerPayCommand(text);
    if (payCmd) {
      // Delete the owner's slash command immediately so the customer never sees it
      try {
        await this.sock.sendMessage(jid, { delete: msg.key });
      } catch {
        // ignore if delete fails
      }
      const formattedAmount = payCmd.amount ? `Rs. ${payCmd.amount}` : '';
      await this.sendPaymentQR(jid, {
        amount: formattedAmount,
        rawAmount: payCmd.amount,
        description: payCmd.description,
      });
      return;
    }

    // 1b. Owner types /easypasia or /easypaisa [amount] to send Easypaisa number
    const epMatch = text.trim().match(/^\/easypa[is]{2}a(?:\s+(.+))?$/i);
    if (epMatch) {
      try {
        await this.sock.sendMessage(jid, { delete: msg.key });
      } catch {
        // ignore
      }
      const extraAmt = (epMatch[1] || '').trim().replace(/[^\d.]/g, '');
      const amtLine = extraAmt ? `💰 *Amount:* Rs. ${extraAmt}\n` : '';
      await this.sock.sendMessage(jid, {
        text:
          `🛍️ *${this.store.settings.businessName} — Easypaisa*\n` +
          `📱 *Number:* ${this.store.settings.easypaisaNumber || '03305789505'}\n` +
          `👤 *Name:* ${this.store.settings.accountName || 'Nazeer Mai'}\n` +
          amtLine +
          `\nPayment karne ke baad screenshot bhejein.`,
      });
      return;
    }

    // 1c. Owner types /seteasypaisa <number> to update Easypaisa number
    const setEpMatch = text.trim().match(/^\/seteasypa[is]{2}a\s+([\d+\-\s]+)$/i);
    if (setEpMatch) {
      try {
        await this.sock.sendMessage(jid, { delete: msg.key });
      } catch {
        // ignore
      }
      const newNum = setEpMatch[1].replace(/\s+/g, '');
      this.store.updateSettings({ easypaisaNumber: newNum });
      return;
    }

    // 2. Owner types /verify or /reject directly inside the customer's chat
    if (lower.startsWith('/verify')) {
      try {
        await this.sock.sendMessage(jid, { delete: msg.key });
      } catch {
        // ignore
      }
      const note = text.slice('/verify'.length).trim();
      await this.verifyCustomer(jid, note);
      return;
    }

    if (lower.startsWith('/reject')) {
      try {
        await this.sock.sendMessage(jid, { delete: msg.key });
      } catch {
        // ignore
      }
      const reason = text.slice('/reject'.length).trim();
      await this.rejectCustomer(jid, reason);
    }
  }

  async handleAdminCommand(adminJid, text) {
    const parts = text.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const targetPhone = (parts[1] || '').replace(/\D/g, '');
    const note = parts.slice(2).join(' ');

    if (cmd === '/verify' && targetPhone) {
      const target = this.store.getSessionByPhone(targetPhone);
      if (!target) {
        await this.sock.sendMessage(adminJid, { text: `❌ No session found for ${targetPhone}` });
        return;
      }
      await this.verifyCustomer(target.jid, note);
      await this.sock.sendMessage(adminJid, {
        text: `✅ Verified ${target.name} (${target.phone}). Chat unlocked!`,
      });
      return;
    }

    if (cmd === '/reject' && targetPhone) {
      const target = this.store.getSessionByPhone(targetPhone);
      if (!target) {
        await this.sock.sendMessage(adminJid, { text: `❌ No session found for ${targetPhone}` });
        return;
      }
      await this.rejectCustomer(target.jid, note);
      await this.sock.sendMessage(adminJid, {
        text: `❌ Rejected ${target.name} (${target.phone}). Chat unlocked!`,
      });
      return;
    }

    await this.sock.sendMessage(adminJid, {
      text: 'Admin Commands:\n• `/verify <phone> [note]`\n• `/reject <phone> [reason]`',
    });
  }

  async getQrBuffer({ amount = '', description = '' } = {}) {
    const customPath = this.store.settings.customQrImagePath;
    if (customPath && fs.existsSync(customPath)) {
      return { buffer: fs.readFileSync(customPath), isDynamic: false, amountFormatted: null };
    }
    if (this.store.settings.iban) {
      return generateRaastQrBuffer({
        iban: this.store.settings.iban,
        amount,
        description,
      });
    }
    const payload = this.store.settings.qrPayload || 'PAYBOT-PAYMENT';
    const buffer = await QRCode.toBuffer(payload, { width: 512, margin: 2 });
    return { buffer, isDynamic: false, amountFormatted: null };
  }

  async sendPaymentQR(jid, { name = '', amount = '', rawAmount = '', description = '' } = {}) {
    if (this.status !== 'open' || !this.sock) {
      throw new Error('WhatsApp bot is not connected yet.');
    }

    // If an old QR message exists, remove it first
    const prev = this.store.getSession(jid);
    if (prev?.qrMessageKey) {
      try {
        await this.sock.sendMessage(jid, { delete: prev.qrMessageKey });
      } catch {
        // ignore if already deleted
      }
    }

    const numericForQr = rawAmount || amount;
    const qrResult = await this.getQrBuffer({ amount: numericForQr, description });
    const displayAmount =
      amount || (qrResult.amountFormatted ? `Rs. ${qrResult.amountFormatted}` : '');

    const session = this.store.startPaymentSession(jid, { name, amount: displayAmount });
    this.sentFreshUnder5Min.delete(jid);

    const amountLine = session.amount ? `💰 *Amount:* ${session.amount}\n` : '';

    const qrMsg = await this.sock.sendMessage(jid, {
      image: qrResult.buffer,
      caption:
        `🛍️ *${this.store.settings.businessName}*\n` +
        amountLine +
        `\nQR code scan karke payment karein, phir screenshot bhejein.`,
    });

    const expiryTimeStr = new Date(session.expiresAt).toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
    });

    const timerMsg = await this.sock.sendMessage(jid, {
      text: this.buildTimerText(session, expiryTimeStr),
    });

    this.store.attachMessageKeys(jid, {
      qrMessageKey: qrMsg?.key || null,
      timerMessageKey: timerMsg?.key || null,
    });

    this.lastChatEditAt.set(jid, Date.now());
    this.emitState();
    return this.store.getSession(jid);
  }

  buildTimerText(session) {
    const remaining = formatRemaining(session.expiresAt - Date.now());
    const mins = Math.ceil((session.expiresAt - Date.now()) / 60000);
    const barTotal = 10;
    const filled = Math.max(0, Math.min(barTotal, Math.round((mins / 20) * barTotal)));
    const bar = '🟩'.repeat(filled) + '⬜'.repeat(barTotal - filled);

    return (
      `⏱️ *${this.store.settings.businessName} — Payment Timer*\n` +
      `⏳ Time Left: *${remaining}*\n` +
      `${bar}\n` +
      `🟡 Waiting for Payment`
    );
  }

  async processCustomerPaid(jid, { proofText = '', proofImageBase64 = null } = {}) {
    const session = this.store.getSession(jid);
    if (!session) return null;

    // 1. Delete the QR code message from WhatsApp chat for everyone
    if (session.qrMessageKey && this.sock && this.status === 'open') {
      try {
        await this.sock.sendMessage(jid, { delete: session.qrMessageKey });
        this.store.markQrRemoved(jid);
      } catch (err) {
        console.error('[WhatsApp] Failed to delete QR message:', err.message);
      }
    } else {
      this.store.markQrRemoved(jid);
    }

    // 2. Edit timer message to show Payment Submitted & Chat Locked
    if (session.timerMessageKey && this.sock && this.status === 'open') {
      try {
        await this.sock.sendMessage(jid, {
          text:
            `⏳ *PAYMENT SUBMITTED*\n\n` +
            `✅ QR Code chat se remove kar diya gaya hai.\n` +
            `🔒 Status: *CHAT LOCKED* — Admin verification pending.`,
          edit: session.timerMessageKey,
        });
      } catch {
        // ignore edit errors if message is older than 15m
      }
    }

    // 3. Lock the customer chat in store
    const updated = this.store.markCustomerPaid(jid, { proofText, proofImageBase64 });

    // 4. Notify customer in WhatsApp
    if (this.sock && this.status === 'open') {
      await this.sock.sendMessage(jid, {
        text:
          `🔒 *Payment Received — Chat Locked!*\n\n` +
          `QR code remove kar diya gaya hai. Aapki chat lock kar di gayi hai jab tak Admin aapki payment *Verify* ya *Reject* nahi karta.`,
      });

      // 5. Alert Admin on WhatsApp if adminPhone is configured
      const adminPhone = String(this.store.settings.adminPhone || '').replace(/\D/g, '');
      if (adminPhone) {
        const adminJid = `${adminPhone}@s.whatsapp.net`;
        await this.sock.sendMessage(adminJid, {
          text:
            `🔔 *New Payment to Verify!*\n\n` +
            `👤 Customer: ${updated.name} (${updated.phone})\n` +
            `📝 Proof: ${proofText}\n\n` +
            `Reply with:\n• \`/verify ${updated.phone}\`\n• \`/reject ${updated.phone}\``,
        });
      }
    }

    this.emitState();
    return updated;
  }

  cleanupCustomerData(jid) {
    this.store.removeSession(jid);
    this.chatMessages.delete(jid);
    this.lastChatEditAt.delete(jid);
    this.sentFreshUnder5Min.delete(jid);
    this.io.emit('chat:message', { jid, messages: [] });
  }

  async verifyCustomer(jid, note = '') {
    const session = this.store.verifyPayment(jid, note);
    if (!session) return null;

    // Ensure QR is deleted if still present
    if (session.qrMessageKey && this.sock && this.status === 'open') {
      try {
        await this.sock.sendMessage(jid, { delete: session.qrMessageKey });
        this.store.markQrRemoved(jid);
      } catch {
        // ignore
      }
    }

    if (this.sock && this.status === 'open') {
      await this.sock.sendMessage(jid, {
        text:
          `✅ *Payment Verified!*\n\n` +
          `Shukriya! Admin ne aapki payment verify kar di hai aur aapki chat *unlock* ho gayi hai.` +
          (note ? `\n📝 Note: ${note}` : ''),
      });
    }

    this.cleanupCustomerData(jid);
    this.emitState();
    return session;
  }

  async rejectCustomer(jid, reason = '') {
    const session = this.store.rejectPayment(jid, reason);
    if (!session) return null;

    if (session.qrMessageKey && this.sock && this.status === 'open') {
      try {
        await this.sock.sendMessage(jid, { delete: session.qrMessageKey });
        this.store.markQrRemoved(jid);
      } catch {
        // ignore
      }
    }

    if (this.sock && this.status === 'open') {
      await this.sock.sendMessage(jid, {
        text:
          `❌ *Payment Rejected!*\n\n` +
          `Admin ne aapki payment reject kar di hai aur aapki chat *unlock* ho gayi hai.` +
          (reason ? `\n📝 Reason: ${reason}` : ''),
      });
    }

    this.cleanupCustomerData(jid);
    this.emitState();
    return session;
  }

  startTimerLoop() {
    if (this.ticker) clearInterval(this.ticker);

    this.ticker = setInterval(async () => {
      const now = Date.now();
      const sessions = this.store.listSessions();

      // Broadcast live 1-second tick to Admin Dashboard & Customer Timer Pages
      const activeTimers = sessions
        .filter((s) => s.status === 'AWAITING_PAYMENT')
        .map((s) => ({
          id: s.id,
          jid: s.jid,
          remainingMs: s.remainingMs,
          remainingFormatted: s.remainingFormatted,
        }));

      if (activeTimers.length > 0) {
        this.io.emit('timers:tick', activeTimers);
      }

      for (const s of sessions) {
        if (s.status !== 'AWAITING_PAYMENT') continue;

        const remainingMs = s.expiresAt - now;

        // Expired!
        if (remainingMs <= 0) {
          await this.handleSessionExpired(s);
          continue;
        }

        // WhatsApp allows editing a message for 15 minutes after it's sent.
        // When remaining time drops below 5m30s (meaning ~14.5 mins elapsed), send a fresh timer message so live edits continue smoothly until 00:00!
        if (remainingMs <= 5.5 * 60 * 1000 && !this.sentFreshUnder5Min.has(s.jid)) {
          this.sentFreshUnder5Min.add(s.jid);
          if (this.sock && this.status === 'open') {
            try {
              const expiryTimeStr = new Date(s.expiresAt).toLocaleTimeString('en-US', {
                hour: '2-digit',
                minute: '2-digit',
              });
              const fresh = await this.sock.sendMessage(s.jid, {
                text: this.buildTimerText(s, expiryTimeStr),
              });
              this.store.attachMessageKeys(s.jid, { timerMessageKey: fresh?.key || null });
              this.lastChatEditAt.set(s.jid, now);
            } catch {
              // ignore
            }
          }
          continue;
        }

        // Live-edit the WhatsApp chat timer message every 15 seconds
        const lastEdit = this.lastChatEditAt.get(s.jid) || 0;
        if (now - lastEdit >= 15000 && s.timerMessageKey && this.sock && this.status === 'open') {
          this.lastChatEditAt.set(s.jid, now);
          const expiryTimeStr = new Date(s.expiresAt).toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
          });
          try {
            await this.sock.sendMessage(s.jid, {
              text: this.buildTimerText(s, expiryTimeStr),
              edit: s.timerMessageKey,
            });
          } catch {
            // ignore edit error
          }
        }
      }
    }, 1000);
  }

  async handleSessionExpired(s) {
    if (s.qrMessageKey && this.sock && this.status === 'open') {
      try {
        await this.sock.sendMessage(s.jid, { delete: s.qrMessageKey });
        this.store.markQrRemoved(s.jid);
      } catch {
        // ignore
      }
    }

    if (s.timerMessageKey && this.sock && this.status === 'open') {
      try {
        await this.sock.sendMessage(s.jid, { delete: s.timerMessageKey });
      } catch {
        // ignore
      }
    }

    this.cleanupCustomerData(s.jid);
    this.emitState();
  }
}

