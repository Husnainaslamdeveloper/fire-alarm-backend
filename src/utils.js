// ============================================================================
// Smart Fire Alarm System — Hardware, Voltage & PKT Time Utilities
// Covers SYS-08 (Voltage-to-Percentage), SYS-09 (32-bit Address), SYS-17 (PKT)
// ============================================================================

const crypto = require('node:crypto');

// SYS-08: Voltage-to-percentage conversion table (3.3V Li-MnO2 CR123A / 3V Cell)
const VOLTAGE_TABLE = [
  { v: 3.30, pct: 100 },
  { v: 3.25, pct: 94 },
  { v: 3.20, pct: 90 },
  { v: 3.15, pct: 85 },
  { v: 3.10, pct: 78 },
  { v: 3.00, pct: 65 },
  { v: 2.90, pct: 50 },
  { v: 2.80, pct: 35 },
  { v: 2.70, pct: 20 },
  { v: 2.65, pct: 15 },
  { v: 2.55, pct: 8 },
  { v: 2.45, pct: 2 },
  { v: 0.00, pct: 0 },
];

function voltageToPercentage(voltage) {
  if (voltage === null || voltage === undefined || Number.isNaN(Number(voltage))) {
    return null; // US-FLR-06: Battery shows a dash until first reading
  }
  const v = Number(voltage);
  if (v >= 3.30) return 100;
  if (v <= 2.40) return 1;
  for (let i = 0; i < VOLTAGE_TABLE.length - 1; i++) {
    const upper = VOLTAGE_TABLE[i];
    const lower = VOLTAGE_TABLE[i + 1];
    if (v <= upper.v && v >= lower.v) {
      const ratio = (v - lower.v) / (upper.v - lower.v || 1);
      return Math.round(lower.pct + ratio * (upper.pct - lower.pct));
    }
  }
  return 50;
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
  voltageToPercentage,
  generate32BitLinkAddress,
  getNextAvailableHexAddress,
  formatPKT,
};
