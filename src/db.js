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

  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
  if (!countRow || countRow.cnt === 0) {
    const seedSql = fs.readFileSync(SEED_PATH, 'utf8');
    db.exec(seedSql);
    console.log('[SQL] Initialized schema.sql and populated seed.sql into firealarm.sqlite');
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

// Enrich sensor rows with recalculated SYS-08 battery percentage & PKT time
function enrichSensor(s) {
  if (!s) return null;
  const computedPct = s.battery_voltage !== null && s.battery_voltage !== undefined
    ? voltageToPercentage(s.battery_voltage)
    : s.battery_percent;
  return {
    ...s,
    battery_percent: computedPct,
    display_name: s.room_name && s.room_name.trim() ? s.room_name : `Unnamed (Addr ${s.hex_address})`,
    is_unnamed: !s.room_name || !s.room_name.trim(),
    last_updated_pkt: formatPKT(s.last_updated_at),
  };
}

module.exports = {
  db,
  initDatabase,
  writeAuditLog,
  writeHistoryEvent,
  createAdminNotification,
  enrichSensor,
};
