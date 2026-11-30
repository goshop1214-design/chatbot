import QRCode from 'qrcode';

export function crc16CCITT(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function tlv(tag, value) {
  const len = value.length.toString().padStart(2, '0');
  return tag + len + value;
}

function formatExpiryTag(hoursFromNow = 24) {
  const d = new Date(Date.now() + hoursFromNow * 3600 * 1000);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = String(d.getFullYear()).padStart(4, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return {
    tlv: '0712' + dd + mm + yyyy + hh + min,
    readable: d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }),
  };
}

/**
 * Generates the exact Easypaisa / Raast P2P EMVCo QR payload
 * matching https://qr-code-ivory-alpha.vercel.app/
 */
export function buildRaastPayload({ iban, amount, description = '', expiryHours = 24 }) {
  const cleanIban = String(iban || 'PK96TMFB0000000102386862').trim().toUpperCase();
  const numericOnly = String(amount || '').replace(/[^\d.]/g, '');
  const numAmount = parseFloat(numericOnly);
  const isDynamic = !isNaN(numAmount) && numAmount > 0;

  const tag00 = '000202'; // Raast P2P Payload Format Indicator
  const tag01 = '0102' + (isDynamic ? '12' : '11'); // 11 = Static, 12 = Dynamic
  const tag02 = '020200'; // Scheme identifier
  const tag04 = tlv('04', cleanIban);

  let tag05 = '';
  let tag06 = '';
  let tag07 = '';
  let expiryReadable = 'No expiry (Static QR)';

  if (isDynamic) {
    const amtStr = Number.isInteger(numAmount)
      ? String(numAmount)
      : numAmount.toFixed(2).replace(/\.?0+$/, '');
    tag05 = tlv('05', amtStr);

    const cleanDesc = String(description || '').trim();
    if (cleanDesc.length > 0) {
      tag06 = tlv('06', cleanDesc.slice(0, 99));
    }

    const exp = formatExpiryTag(expiryHours);
    tag07 = exp.tlv;
    expiryReadable = 'Expires: ' + exp.readable;
  }

  const bodyWithoutCrc = tag00 + tag01 + tag02 + tag04 + tag05 + tag06 + tag07 + '1004';
  const crc = crc16CCITT(bodyWithoutCrc);
  return {
    payload: bodyWithoutCrc + crc,
    isDynamic,
    amountNumber: isDynamic ? numAmount : 0,
    amountFormatted: isDynamic
      ? numAmount.toLocaleString('en-PK', { maximumFractionDigits: 2 })
      : null,
    expiryReadable,
  };
}

export async function generateRaastQrBuffer({ iban, amount, description = '' }) {
  const res = buildRaastPayload({ iban, amount, description, expiryHours: 24 });
  const buffer = await QRCode.toBuffer(res.payload, { width: 512, margin: 2 });
  return { buffer, ...res };
}

/**
 * Parses owner slash commands typed inside a customer chat:
 * e.g. "/paybot 1500", "/payment 2500", "/paybot\n1500", "/pay 500 order note"
 */
export function parseOwnerPayCommand(text) {
  const trimmed = String(text || '').trim();
  const match = trimmed.match(/^\/(?:paybot|payment|pay|qr)(?:[\s\n:=-]*(.+))?$/is);
  if (!match) return null;

  const rest = (match[1] || '').trim();
  if (!rest) return { amount: '', description: '' };

  const amtMatch = rest.match(/^(?:rs\.?|pkr)?\s*([\d,]+(?:\.\d{1,2})?)(?:\s+([\s\S]+))?$/i);
  if (amtMatch) {
    return {
      amount: amtMatch[1].replace(/,/g, ''),
      description: (amtMatch[2] || '').trim(),
    };
  }

  return { amount: '', description: rest };
}

