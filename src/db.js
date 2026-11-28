// ============================================================================
// Smart Fire Alarm System — SQL Database Layer (Node Built-in SQLite + SQL DDL)
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { voltageToPercentage, formatPKT } = require('./utils');

const DB_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DB_DIR, 'firealarm.sqlite');
const SCHEMA_PATH = path.join(__dirname, '..', 'sql', 'schema.sql');
const SEED_PATH = path.join(__dirname, '..', 'sql', 'seed.sql');

if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

const db = new DatabaseSync(DB_PATH);

function initDatabase(forceReset = false) {
  if (forceReset) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TRIGGER IF EXISTS trg_incident_notes_no_update;
      DROP TRIGGER IF EXISTS trg_incident_notes_no_delete;
      DROP TRIGGER IF EXISTS trg_audit_logs_no_update;
      DROP TRIGGER IF EXISTS trg_audit_logs_no_delete;
      DROP TABLE IF EXISTS admin_settings;
      DROP TABLE IF EXISTS admin_notifications;
      DROP TABLE IF EXISTS audit_logs;
      DROP TABLE IF EXISTS history_events;
      DROP TABLE IF EXISTS incident_notes;
      DROP TABLE IF EXISTS incident_timeline;
      DROP TABLE IF EXISTS incident_sensors;
      DROP TABLE IF EXISTS incidents;
      DROP TABLE IF EXISTS sensors;
      DROP TABLE IF EXISTS floors;
      DROP TABLE IF EXISTS panels;
      DROP TABLE IF EXISTS user_devices;
      DROP TABLE IF EXISTS otp_codes;
      DROP TABLE IF EXISTS users;
      PRAGMA foreign_keys = ON;
    `);
  }

  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schemaSql);

  // Safe non-destructive migrations for existing SQLite files (Alert Shepherd FD-01..FD-41)
  const safeAlters = [
    "ALTER TABLE user_devices ADD COLUMN phone_number TEXT DEFAULT '+92 301 7654321'",
    "ALTER TABLE user_devices ADD COLUMN access_role TEXT NOT NULL DEFAULT 'primary'",
    "ALTER TABLE panels ADD COLUMN street_address TEXT DEFAULT 'House 12, Street 5, DHA'",
    "ALTER TABLE panels ADD COLUMN city TEXT DEFAULT 'Lahore'",
    "ALTER TABLE panels ADD COLUMN latitude REAL DEFAULT 31.4697",
    "ALTER TABLE panels ADD COLUMN longitude REAL DEFAULT 74.4111",
    "ALTER TABLE sensors ADD COLUMN device_type TEXT NOT NULL DEFAULT 'smoke'",
  ];
  for (const sql of safeAlters) {
    try {
      db.exec(sql);
    } catch {
      // Column already exists
    }
  }

  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
  if (!countRow || countRow.cnt === 0) {
    const seedSql = fs.readFileSync(SEED_PATH, 'utf8');
    db.exec(seedSql);
    console.log('[SQL] Initialized schema.sql and populated seed.sql into firealarm.sqlite');
  }

  // Ensure official 3rd-Step QR Factory Panels (ASPNL000000..ASPNL000005) exist in hardware registry
  const factoryPanelUids = [
    'ASPNL000000',
    'ASPNL000001',
    'ASPNL000002',
    'ASPNL000003',
    'ASPNL000004',
    'ASPNL000005',
  ];
  const checkPanelStmt = db.prepare('SELECT id FROM panels WHERE UPPER(panel_uid) = ?');
  const insertFactoryStmt = db.prepare(`
    INSERT INTO panels (panel_uid, user_id, panel_name, street_address, city, latitude, longitude, link_address_32bit, status, wifi_ssid, firmware_version, last_seen_at, created_at)
    VALUES (?, NULL, ?, 'Factory Provisioned', 'Lahore', 31.4697, 74.4111, NULL, 'Working', 'Alert Shephard', 'v2.5.0-RF', ?, ?)
  `);
  const nowIso = new Date().toISOString();
  for (let i = 0; i < factoryPanelUids.length; i++) {
    const uid = factoryPanelUids[i];
    if (!checkPanelStmt.get(uid)) {
      insertFactoryStmt.run(uid, `Alert Shepherd Panel #${i}`, nowIso, nowIso);
    }
  }

  // Ensure panel_members table exists & backfill Primary Owners for all linked panels
  db.exec(`
    CREATE TABLE IF NOT EXISTS panel_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      panel_id INTEGER NOT NULL,
      user_id INTEGER DEFAULT NULL,
      member_email TEXT NOT NULL,
      member_name TEXT NOT NULL DEFAULT '',
      member_phone TEXT DEFAULT '',
      access_role TEXT NOT NULL DEFAULT 'secondary' CHECK (access_role IN ('primary', 'secondary', 'guest')),
      added_by_user_id INTEGER DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(panel_id, member_email),
      FOREIGN KEY (panel_id) REFERENCES panels(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
    );
  `);

  const linkedPanels = db
    .prepare(`
      SELECT p.id AS panel_id, p.user_id, u.email, u.full_name, u.primary_phone
      FROM panels p
      JOIN users u ON u.id = p.user_id
      WHERE p.user_id IS NOT NULL AND p.status != 'Deleted'
    `)
    .all();

  const upsertPrimaryStmt = db.prepare(`
    INSERT OR IGNORE INTO panel_members (panel_id, user_id, member_email, member_name, member_phone, access_role, added_by_user_id, created_at)
    VALUES (?, ?, ?, ?, ?, 'primary', ?, ?)
  `);
  for (const lp of linkedPanels) {
    upsertPrimaryStmt.run(
      lp.panel_id,
      lp.user_id,
      String(lp.email || '').trim().toLowerCase(),
      lp.full_name || 'Primary Owner',
      lp.primary_phone || '',
      lp.user_id,
      nowIso
    );
  }
}

// SYS-11 / US-ADM-20: Permanent, non-editable server-side legal audit logger
function writeAuditLog({ actorName = 'System', actorRole = 'System', actionType, incidentCode = '—', panelUid = '—', details }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO audit_logs (actor_name, actor_role, action_type, incident_code, panel_uid, details, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(actorName, actorRole, actionType, incidentCode, panelUid, details, now);
}

// Helper to append a user/panel history event (US-HIS-01)
function writeHistoryEvent({ panelId = null, userId = null, eventType, title, locationText = '', outcomeText = '', durationText = '', detailsObj = {} }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO history_events (panel_id, user_id, event_type, title, location_text, outcome_text, duration_text, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(panelId, userId, eventType, title, locationText, outcomeText, durationText, JSON.stringify(detailsObj || {}), now);
}

// Helper to create an admin notification (W-17 / US-ADM-21)
function createAdminNotification({ category, title, body, incidentId = null, panelId = null, targetScreen = 'W-09' }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO admin_notifications (category, title, body, incident_id, panel_id, target_screen, is_read, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).run(category, title, body, incidentId, panelId, targetScreen, now);
}

// Enrich sensor rows with recalculated SYS-08 battery percentage, combined Panel-Sensor ID (e.g. ASPNL000000-S01), device type label & PKT time
function enrichSensor(s, panelUidOverride = null) {
  if (!s) return null;
  const computedPct = s.battery_voltage !== null && s.battery_voltage !== undefined
    ? voltageToPercentage(s.battery_voltage)
    : (s.battery_percent ?? 92);
  const rawType = String(s.device_type || 'smoke').toLowerCase();
  const normType = rawType.includes('call') ? 'call' : rawType.includes('gas') ? 'gas' : 'smoke';
  const typeLabel = normType === 'call' ? 'Call Point' : normType === 'gas' ? 'Gas Sensor' : 'Smoke Sensor';
  const hex2 = String(s.hex_address || '01').toUpperCase().padStart(2, '0');
  let pUid = panelUidOverride || s.panel_uid || null;
  if (!pUid && s.panel_id) {
    const pRow = db.prepare('SELECT panel_uid FROM panels WHERE id = ?').get(s.panel_id);
    pUid = pRow ? pRow.panel_uid : `PNL-${s.panel_id}`;
  }
  const combinedSensorUid = `${pUid || 'PANEL'}-S${hex2}`;
  return {
    ...s,
    panel_uid: pUid,
    hex_address: hex2,
    rf_slot_hex: `0x${hex2}`,
    sensor_uid: combinedSensorUid,
    device_type: normType,
    device_type_label: typeLabel,
    battery_percent: computedPct,
    display_name: s.room_name && s.room_name.trim() ? s.room_name : `${typeLabel} (${combinedSensorUid})`,
    is_unnamed: !s.room_name || !s.room_name.trim(),
    last_updated_pkt: formatPKT(s.last_updated_at),
  };
}

// Get a user's access role ('primary' | 'secondary' | 'guest' | null) on a specific panel
function getUserRoleForPanel(panelId, userId) {
  if (!panelId || !userId) return null;
  const panel = db.prepare('SELECT id, user_id FROM panels WHERE id = ?').get(Number(panelId));
  if (!panel) return null;
  if (Number(panel.user_id) === Number(userId)) return 'primary';
  const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(Number(userId));
  const emailLower = user && user.email ? String(user.email).trim().toLowerCase() : '';
  const member = db
    .prepare('SELECT access_role FROM panel_members WHERE panel_id = ? AND (user_id = ? OR LOWER(member_email) = ?)')
    .get(Number(panelId), Number(userId), emailLower);
  return member ? member.access_role : null;
}

// Get all user IDs (Primary + Secondary + Guest) linked to a specific panel (for real-time WebSocket broadcasts)
function getPanelMemberUserIds(panelId) {
  if (!panelId) return [];
  const ids = new Set();
  const panel = db.prepare('SELECT user_id FROM panels WHERE id = ?').get(Number(panelId));
  if (panel && panel.user_id) ids.add(Number(panel.user_id));
  const rows = db.prepare('SELECT user_id, member_email FROM panel_members WHERE panel_id = ?').all(Number(panelId));
  for (const r of rows) {
    if (r.user_id) {
      ids.add(Number(r.user_id));
    } else if (r.member_email) {
      const u = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(String(r.member_email).trim().toLowerCase());
      if (u && u.id) ids.add(Number(u.id));
    }
  }
  return Array.from(ids);
}

module.exports = {
  db,
  initDatabase,
  writeAuditLog,
  writeHistoryEvent,
  createAdminNotification,
  enrichSensor,
  getUserRoleForPanel,
  getPanelMemberUserIds,
};
