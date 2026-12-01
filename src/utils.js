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
  return Math.max(0, Math.min(100, Math.round((v / 9.0) * 100)));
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
};
