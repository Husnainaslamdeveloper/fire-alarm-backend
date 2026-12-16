// ============================================================================
// Smart Fire Alarm System — Hardware, Voltage & PKT Time Utilities
// Covers SYS-08 (Voltage-to-Percentage), SYS-09 (32-bit Address), SYS-17 (PKT)
// ============================================================================

const crypto = require('node:crypto');

// SYS-08: Voltage-to-percentage conversion (9V Battery System: 0V..9V -> 0%..100%)
// • Hardware RF sensors send integer volts (e.g. 8 for 8V, 9 for 9V). Older V3 firmware
//   divided that byte by 100.0f (producing 0.05..0.12). normalizeBatteryVoltage() recovers
//   real volts seamlessly for both old and updated firmware!
// • Out of 9.0V: percentage = round((voltage / 9.0) * 100)
// • Any reading >= 9.0V (or > 9.0V) is clamped/rounded to 100%
// • Any reading <= 0V is clamped to 0%
function normalizeBatteryVoltage(voltage) {
  if (voltage === null || voltage === undefined || Number.isNaN(Number(voltage))) {
    return null;
  }
  const raw = Number(voltage);
  if (raw > 0 && raw <= 0.15) {
    // Recover integer volts from firmware that did rawVoltage / 100.0f (e.g. 0.08 -> 8.0V)
    return Number((raw * 100).toFixed(2));
  }
  return Number(raw.toFixed(2));
}

function voltageToPercentage(voltage) {
  const v = normalizeBatteryVoltage(voltage);
  if (v === null) {
    return null; // US-FLR-06: Battery shows a dash until first reading
  }
  if (v >= 9.0) return 100;
  if (v <= 0) return 0;
  // Real 9V alkaline battery discharge curve (<= 6.5V is Low Battery <= 20%, <= 6.0V is Critical 5%)
  if (v <= 6.0) return Math.max(1, Math.min(10, Math.round((v / 6.0) * 10)));
  if (v <= 7.0) return Math.round(10 + ((v - 6.0) / 1.0) * 20); // 6.0V->10%, 6.5V->20%, 7.0V->30%
  if (v <= 8.0) return Math.round(30 + ((v - 7.0) / 1.0) * 40); // 7.5V->50%, 8.0V->70%
  return Math.min(100, Math.round(70 + ((v - 8.0) / 1.0) * 30)); // 8.5V->85%, 9.0V->100%
}

const EMOJI_REGEX = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/u;

function hasEmoji(str) {
  return EMOJI_REGEX.test(String(str || ''));
}

function validateEmailAddress(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean) return { ok: false, error: 'Email address is required.' };
  if (/\s/.test(clean)) return { ok: false, error: 'Email address cannot contain spaces.' };
  if (clean.endsWith('.') || clean.includes('..')) {
    return { ok: false, error: 'Please enter a valid email address.' };
  }
  // Strict RFC-style email regex requiring valid domain & >=2 char TLD
  const re = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
  const parts = clean.split('@');
  if (parts.length !== 2 || !re.test(clean) || !parts[1].includes('.')) {
    return { ok: false, error: 'Please enter a valid email address.' };
  }
  const tld = parts[1].split('.').pop();
  if (!tld || tld.length < 2 || !/^[a-z]{2,}$/i.test(tld)) {
    return { ok: false, error: 'Please enter a valid email domain.' };
  }
  return { ok: true, value: clean };
}

function validateFullName(raw, maxLen = 20) {
  const clean = String(raw || '').trim();
  if (!clean) return { ok: false, error: 'Full Name is required.' };
  if (hasEmoji(clean)) return { ok: false, error: 'Full Name cannot contain emojis.' };
  if (clean.length < 2) return { ok: false, error: 'Full Name must be at least 2 characters.' };
  if (clean.length > maxLen) return { ok: false, error: `Full Name cannot exceed ${maxLen} characters.` };
  if (/^\d+$/.test(clean)) return { ok: false, error: 'Full Name cannot be numbers only.' };
  return { ok: true, value: clean };
}

function validatePasswordRule(raw) {
  const str = String(raw ?? '');
  if (!str) return { ok: false, error: 'Password is required.' };
  if (/\s/.test(str)) return { ok: false, error: 'Password cannot contain spaces.' };
  if (str.length < 8) return { ok: false, error: 'Password must be at least 8 characters.' };
  if (str.length > 64) return { ok: false, error: 'Password cannot exceed 64 characters.' };
  return { ok: true, value: str };
}

function normalizePakistaniPhone(raw) {
  const stripped = String(raw || '').trim().replace(/[\s\-().]/g, '');
  if (!stripped) return '';
  if (stripped.startsWith('00') && stripped.length >= 12) return '+' + stripped.slice(2);
  if (stripped.startsWith('+')) return stripped;
  if (stripped.startsWith('92') && stripped.length === 12) return '+' + stripped;
  if (stripped.startsWith('03') && stripped.length === 11) return '+92' + stripped.slice(1);
  if (stripped.startsWith('3') && stripped.length === 10) return '+92' + stripped;
  return stripped;
}

function validatePakistaniPhone(raw, { required = true, label = 'Phone Number' } = {}) {
  const rawStr = String(raw || '').trim();
  if (!rawStr) {
    return required ? { ok: false, error: `${label} is required.` } : { ok: true, value: '' };
  }
  if (/[a-zA-Z]/.test(rawStr) || hasEmoji(rawStr)) {
    return { ok: false, error: `${label} must contain digits only (with optional + country code).` };
  }
  const norm = normalizePakistaniPhone(rawStr);
  // Accept valid international E.164 numbers (+ followed by 10-15 digits, including +923XXXXXXXXX)
  // OR valid 10-15 digit local/international numeric strings
  const digitsOnly = norm.replace(/^\+/, '');
  if (!/^\+?\d{10,15}$/.test(norm) || /^0+$/.test(digitsOnly)) {
    return { ok: false, error: `${label} must be a valid phone number with country code (10–15 digits, e.g. +92 300 1234567 or +1 415 5552671).` };
  }
  if (norm.startsWith('+92') && !/^\+923\d{9}$/.test(norm)) {
    return { ok: false, error: `${label} for Pakistan (+92) must be a valid 10-digit mobile number after +92 (e.g. +92 300 1234567).` };
  }
  return { ok: true, value: norm };
}

function validateCleanLabel(raw, { label = 'Field', minLen = 2, maxLen = 30, required = true } = {}) {
  const clean = String(raw || '').trim();
  if (!clean) {
    return required ? { ok: false, error: `${label} is required.` } : { ok: true, value: '' };
  }
  if (hasEmoji(clean)) return { ok: false, error: `${label} cannot contain emojis.` };
  if (clean.length < minLen) return { ok: false, error: `${label} must be at least ${minLen} characters.` };
  if (clean.length > maxLen) return { ok: false, error: `${label} cannot exceed ${maxLen} characters.` };
  return { ok: true, value: clean };
}

function isRealExpoPushToken(tok) {
  const s = String(tok || '').trim();
  if (!/^ExponentPushToken\[[A-Za-z0-9_-]{12,}\]$/.test(s)) return false;
  if (/^ExponentPushToken\[(pri|sec|demo|test)-/i.test(s)) return false;
  return true;
}

// SYS-09: Assign unique 32-bit hex link address when linking a panel to the app
function generate32BitLinkAddress() {
  return '0x' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

// PRD Section 2 & US-SNS-07: 8-bit hex addresses 01 to FE (max 254 sensors per panel)
function getNextAvailableHexAddress(usedAddresses = []) {
  const usedSet = new Set(usedAddresses.map((a) => String(a).toUpperCase().padStart(2, '0')));
  for (let i = 1; i <= 254; i++) {
    const hex = i.toString(16).toUpperCase().padStart(2, '0');
    if (!usedSet.has(hex)) {
      return hex;
    }
  }
  return null; // All 254 addresses (01..FE) are exhausted
}

// SYS-17: Format UTC ISO timestamp to Pakistan Standard Time (PKT, UTC+5)
function formatPKT(isoString) {
  if (!isoString) return '—';
  try {
    const d = new Date(isoString.endsWith('Z') ? isoString : isoString + 'Z');
    if (Number.isNaN(d.getTime())) return String(isoString);
    return d.toLocaleString('en-PK', {
      timeZone: 'Asia/Karachi',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }) + ' PKT';
  } catch {
    return String(isoString);
  }
}

module.exports = {
  normalizeBatteryVoltage,
  voltageToPercentage,
  generate32BitLinkAddress,
  getNextAvailableHexAddress,
  formatPKT,
  hasEmoji,
  validateEmailAddress,
  validateFullName,
  validatePasswordRule,
  normalizePakistaniPhone,
  validatePakistaniPhone,
  validateCleanLabel,
  isRealExpoPushToken,
};
