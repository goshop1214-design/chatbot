import test from 'node:test';
import assert from 'node:assert/strict';
import { PaymentStore, formatRemaining, PAYMENT_DURATION_MS } from '../src/store.js';
import { buildRaastPayload, parseOwnerPayCommand } from '../src/raastQr.js';

test('formatRemaining formats MM:SS properly', () => {
  assert.equal(formatRemaining(20 * 60 * 1000), '20:00');
  assert.equal(formatRemaining(65 * 1000), '01:05');
  assert.equal(formatRemaining(-500), '00:00');
});

test('payment lifecycle: QR -> 20m timer -> customer paid (locked) -> verify/reject (unlocked)', () => {
  const store = new PaymentStore();
  const jid = '923001112233@s.whatsapp.net';

  const s1 = store.startPaymentSession(jid, { name: 'Test User', amount: 'PKR 1000' });
  assert.equal(s1.status, 'AWAITING_PAYMENT');
  assert.equal(s1.locked, false);
  assert.equal(s1.expiresAt - s1.createdAt, PAYMENT_DURATION_MS);

  store.attachMessageKeys(jid, {
    qrMessageKey: { id: 'qr1', remoteJid: jid, fromMe: true },
    timerMessageKey: { id: 'tm1', remoteJid: jid, fromMe: true },
  });

  // Customer pays -> QR removed & chat locked
  store.markQrRemoved(jid);
  const s2 = store.markCustomerPaid(jid, { proofText: 'paid' });
  assert.equal(s2.qrRemoved, true);
  assert.equal(s2.qrMessageKey, null);
  assert.equal(s2.status, 'LOCKED_PENDING_VERIFICATION');
  assert.equal(s2.locked, true);

  // Admin verifies -> chat unlocked
  const s3 = store.verifyPayment(jid, 'Received in bank');
  assert.equal(s3.status, 'VERIFIED');
  assert.equal(s3.locked, false);

  // New session -> Admin rejects -> chat unlocked
  store.startPaymentSession(jid, { name: 'Test User', amount: 'PKR 500' });
  store.markCustomerPaid(jid, { proofText: 'screenshot' });
  const s4 = store.rejectPayment(jid, 'Invalid receipt');
  assert.equal(s4.status, 'REJECTED');
  assert.equal(s4.locked, false);

  // Cleanup removes customer session data completely
  assert.equal(store.removeSession(jid), true);
  assert.equal(store.getSession(jid), null);
});

test('buildRaastPayload generates valid Easypaisa dynamic QR payload', () => {
  const res = buildRaastPayload({
    iban: 'PK96TMFB0000000102386862',
    amount: '1500',
    description: 'Order 1',
  });
  assert.equal(res.isDynamic, true);
  assert.equal(res.amountNumber, 1500);
  assert.ok(res.payload.startsWith('0002020102120202000424PK96TMFB0000000102386862'));
  assert.ok(res.payload.includes('05041500'));
});

test('parseOwnerPayCommand parses /paybot and /payment with spaces or newlines', () => {
  assert.deepEqual(parseOwnerPayCommand('/paybot 1500'), { amount: '1500', description: '' });
  assert.deepEqual(parseOwnerPayCommand('/payment\n2500'), { amount: '2500', description: '' });
  assert.deepEqual(parseOwnerPayCommand('/payment1500'), { amount: '1500', description: '' });
  assert.deepEqual(parseOwnerPayCommand('/qr 750'), { amount: '750', description: '' });
  assert.deepEqual(parseOwnerPayCommand('/pay Rs. 500 Shirt'), { amount: '500', description: 'Shirt' });
  assert.equal(parseOwnerPayCommand('hello world'), null);
});

