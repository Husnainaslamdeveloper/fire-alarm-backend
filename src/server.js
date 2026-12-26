// ============================================================================
// Smart Fire Alarm System — Node.js + SQL Backend API Server
// Implements REST APIs, Real-Time SSE Stream & Hardware Telemetry Simulator
// ============================================================================

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const {
  db,
  initDatabase,
  writeAuditLog,
  writeHistoryEvent,
  createAdminNotification,
  createUserNotification,
  createNotificationsForPanelMembers,
  enrichSensor,
  getUserRoleForPanel,
  getPanelMemberUserIds,
} = require('./db');
const {
  normalizeBatteryVoltage,
  voltageToPercentage,
  generate32BitLinkAddress,
  getNextAvailableHexAddress,
  formatPKT,
  validateEmailAddress,
  validateFullName,
  validatePasswordRule,
  normalizePakistaniPhone,
  validatePakistaniPhone,
  validateCleanLabel,
  isRealExpoPushToken,
} = require('./utils');
const {
  sendOtpEmail,
  sendPanelActivityEmail,
  sendPanelInviteEmail,
  sendOperatorWelcomeEmail,
  sendPanelStatusEmail,
  isGmailConfigured,
} = require('./mailer');
const { attachWebSocketBridge, formatHexPrefixed } = require('./wsBridge');
const { sendPushToPanelMembers, sendPushToAllUsers } = require('./pushNotifier');

function generate6DigitOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

// Will be initialized right after httpServer is created
let wsBridge = null;

// Initialize SQL schema & seed data on boot
initDatabase(false);

const PORT = process.env.PORT || 4000;

// Connected SSE clients for instant real-time updates (SYS-15)
const sseClients = new Set();
// Active 60-second hardware sensor pairing windows: panelId -> expiresAt timestamp
const activePairingWindows = new Map();
// Pending HTTP FIFO command queue for event-driven / heartbeat ESP32 panels so UNPAIR_SENSOR / SILENCE_SIREN / ENTER_PAIRING_MODE never overwrite each other
const panelCommandQueues = new Map();
// Persistent 18s silence window per panel: keeps returning SILENCE_SIREN on every alarm heartbeat until ESP32 confirms SIREN_SILENCED (Issue #2)
const activeSilenceUntil = new Map();
// Post-rejection 15s cooldown per panel: suppresses trailing RF retransmissions after SENSOR_PAIR_REJECTED (Issue #4)
const lastPairRejectedAt = new Map();

function normalizeCmdEntry(cmdEntry) {
  if (!cmdEntry) return null;
  if (typeof cmdEntry === 'string') return { cmd: cmdEntry };
  if (typeof cmdEntry === 'object' && cmdEntry.cmd) return cmdEntry;
  return null;
}

function enqueuePanelCommand(panelId, cmdEntry, opts = {}) {
  const entry = normalizeCmdEntry(cmdEntry);
  if (!entry) return;
  const pid = Number(panelId);
  let q = opts.clearAll ? [] : (panelCommandQueues.get(pid) || []);
  // Deduplicate identical consecutive or already-queued non-UNPAIR commands
  if (entry.cmd === 'UNPAIR_SENSOR') {
    const exists = q.some((c) => c.cmd === 'UNPAIR_SENSOR' && c.sensor_address === entry.sensor_address);
    if (!exists) q.push(entry);
  } else {
    q = q.filter((c) => c.cmd !== entry.cmd);
    if (opts.priority) {
      q.unshift(entry);
    } else {
      q.push(entry);
    }
  }
  panelCommandQueues.set(pid, q);
}

function peekPanelCommand(panelId) {
  const q = panelCommandQueues.get(Number(panelId));
  return q && q.length > 0 ? q[0] : null;
}

function shiftPanelCommand(panelId) {
  const pid = Number(panelId);
  const q = panelCommandQueues.get(pid);
  if (!q || q.length === 0) return null;
  const first = q.shift();
  if (q.length === 0) panelCommandQueues.delete(pid);
  else panelCommandQueues.set(pid, q);
  return first;
}

function clearPanelCommandsOfType(panelId, cmdTypes = []) {
  const pid = Number(panelId);
  const q = panelCommandQueues.get(pid);
  if (!q || q.length === 0) return;
  const typeSet = new Set(cmdTypes);
  const next = q.filter((c) => !typeSet.has(c.cmd));
  if (next.length === 0) panelCommandQueues.delete(pid);
  else panelCommandQueues.set(pid, next);
}

function getPanelActiveSensorsCsv(panelId) {
  try {
    const rows = db.prepare(`
      SELECT hex_address
      FROM sensors
      WHERE panel_id = ?
        AND room_name IS NOT NULL
        AND TRIM(room_name) != ''
      ORDER BY hex_address ASC
    `).all(Number(panelId));
    const addrs = [];
    for (const r of rows) {
      const h = String(r.hex_address || '').replace(/^0x/i, '').trim().toUpperCase().padStart(2, '0');
      if (/^[0-9A-F]{2}$/.test(h)) addrs.push(h);
    }
    return addrs.length > 0 ? addrs.join(',') : 'NONE';
  } catch {
    return '';
  }
}

function isAnyUserPanelPairing(panel) {
  const nowMs = Date.now();
  if (activePairingWindows.has(panel.id) && activePairingWindows.get(panel.id) > nowMs) {
    return true;
  }
  if (panel.user_id) {
    const siblings = db
      .prepare("SELECT id FROM panels WHERE user_id = ? AND status != 'Deleted'")
      .all(panel.user_id);
    for (const s of siblings) {
      if (activePairingWindows.has(s.id) && activePairingWindows.get(s.id) > nowMs) {
        return true;
      }
    }
  }
  return false;
}

function getForeignBlockedSensorsCsv(panelId) {
  try {
    const rows = db.prepare(`
      SELECT p.main_address, s.hex_address
      FROM sensors s
      JOIN panels p ON p.id = s.panel_id
      WHERE p.id != ?
        AND p.user_id IS NOT NULL
        AND p.status != 'Deleted'
        AND s.room_name IS NOT NULL
        AND TRIM(s.room_name) != ''
    `).all(panelId);
    const seen = new Set();
    const pairs = [];
    for (const r of rows) {
      const mHex = String(r.main_address || '').replace(/^0x/i, '').trim().toUpperCase().padStart(2, '0');
      const dHex = String(r.hex_address || '').replace(/^0x/i, '').trim().toUpperCase().padStart(2, '0');
      if (!/^[0-9A-F]{2}$/.test(mHex) || !/^[0-9A-F]{2}$/.test(dHex)) continue;
      const key = `${mHex}:${dHex}`;
      if (!seen.has(key)) {
        seen.add(key);
        pairs.push(key);
      }
    }
    return pairs.slice(0, 64).join(',');
  } catch {
    return '';
  }
}
// Track when an unlinked panel was last announced over WebSocket (prevents 15s banner spam)
const unlinkedPanelAnnouncedAt = new Map();
// Suppress auto-detect banner briefly after user manually removes a panel
const panelRemovedSuppressUntil = new Map();
// Debounce duplicate SELF_TEST_RESULT events per panel+sensor (3s window)
const lastSelfTestEventAt = new Map();
// Boot timestamp so watchdog never emits false Offline during first 25s after server restart
const SERVER_BOOT_MS = Date.now();

function broadcastUpdate(eventType = 'state_changed', payload = {}) {
  const msg = `data: ${JSON.stringify({ type: eventType, timestamp: new Date().toISOString(), payload })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

// Helper to parse JSON body
function parseBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(JSON.stringify(data));
}

// Assemble full incident detail card (W-09 & M-36..M-38)
function getFullIncident(incidentIdOrCode) {
  const row = typeof incidentIdOrCode === 'number' || /^\d+$/.test(String(incidentIdOrCode))
    ? db.prepare('SELECT * FROM incidents WHERE id = ?').get(Number(incidentIdOrCode))
    : db.prepare('SELECT * FROM incidents WHERE incident_code = ?').get(String(incidentIdOrCode));

  if (!row) return null;

  const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(row.panel_id);
  const customer = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  const alarmSensors = db.prepare('SELECT * FROM incident_sensors WHERE incident_id = ? ORDER BY id DESC').all(row.id);
  const timeline = db.prepare('SELECT * FROM incident_timeline WHERE incident_id = ? ORDER BY id ASC').all(row.id).map((t) => ({
    ...t,
    created_pkt: formatPKT(t.created_at),
  }));
  const notes = db.prepare('SELECT * FROM incident_notes WHERE incident_id = ? ORDER BY id ASC').all(row.id).map((n) => ({
    ...n,
    created_pkt: formatPKT(n.created_at),
  }));

  // Floor sensors for the primary floor in alarm
  const panelFloors = db.prepare('SELECT * FROM floors WHERE panel_id = ? ORDER BY sort_order ASC').all(row.panel_id);
  const panelSensors = db.prepare('SELECT * FROM sensors WHERE panel_id = ? ORDER BY hex_address ASC').all(row.panel_id).map((s) => {
    const fl = panelFloors.find((f) => f.id === s.floor_id);
    return {
      ...enrichSensor(s),
      floor_name: fl ? fl.floor_name : 'Unassigned Floor',
    };
  });

  const primaryAlarm = alarmSensors[0] || { floor_name: 'Ground Floor', room_name: 'Kitchen', hex_address: '01' };

  return {
    ...row,
    raised_pkt: formatPKT(row.raised_at),
    acknowledged_pkt: formatPKT(row.acknowledged_at),
    closed_pkt: formatPKT(row.closed_at),
    panel_uid: panel ? panel.panel_uid : 'PNL-PK-8F2A',
    panel_name: panel ? panel.panel_name : 'Residence',
    panel_status: panel ? panel.status : 'Working',
    customer_name: customer ? customer.full_name : 'Homeowner',
    customer_email: customer ? customer.email : '',
    location_name: customer && customer.location_name ? customer.location_name : (panel ? panel.panel_name : 'Residence'),
    street_address: customer ? customer.street_address : '',
    unit_number: customer ? customer.unit_number : '',
    city: customer ? customer.city : 'Lahore',
    postal_code: customer ? customer.postal_code : '',
    full_address: customer ? `${customer.street_address}${customer.unit_number ? ' (' + customer.unit_number + ')' : ''}, ${customer.city}` : '',
    primary_phone: customer ? customer.primary_phone : '+92 300 1234567',
    secondary_phone: customer ? customer.secondary_phone : '+92 321 7654321',
    latitude: customer ? customer.latitude : 31.4697,
    longitude: customer ? customer.longitude : 74.4111,
    primary_floor: primaryAlarm.floor_name,
    primary_room: primaryAlarm.room_name,
    primary_hex_address: primaryAlarm.hex_address,
    alarm_sensors: alarmSensors.map((as) => ({
      ...as,
      triggered_pkt: formatPKT(as.triggered_at),
    })),
    panel_sensors: panelSensors,
    timeline,
    notes,
  };
}

// Notify a Panel's Primary Owner via Gmail SMTP + Real-Time WebSocket whenever any operation is performed on the panel
async function notifyPanelPrimaryOwner({ panelId, actorUserId, actionTitle, targetDetails = '' }) {
  try {
    const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(Number(panelId));
    if (!panel || !panel.user_id) return;
    const primaryOwner = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(panel.user_id));
    if (!primaryOwner || !primaryOwner.email) return;

    const actor = actorUserId ? db.prepare('SELECT * FROM users WHERE id = ?').get(Number(actorUserId)) : null;
    const actorRole = actor ? (getUserRoleForPanel(panel.id, actor.id) || 'secondary') : 'system';
    const actorName = actor ? actor.full_name : 'System / Hardware';
    const actorEmail = actor ? actor.email : '';
    const nowPkt = formatPKT(new Date().toISOString());

    // Push real-time WebSocket activity banner to Primary Owner when a Secondary user modifies the panel
    if (wsBridge && actor && Number(actor.id) !== Number(primaryOwner.id)) {
      wsBridge.pushToUserApps(primaryOwner.id, {
        event: 'PANEL_ACTIVITY_ALERT',
        panel_id: panel.panel_uid,
        panel_db_id: panel.id,
        panel_name: panel.panel_name,
        title: `${actionTitle} (${panel.panel_name})`,
        body: `${targetDetails} • By ${actorName} (${actorRole.toUpperCase()})`,
        actor_name: actorName,
        actor_role: actorRole,
      });
    }

    // Send real Gmail SMTP notification to the Panel's Primary Owner
    await sendPanelActivityEmail({
      to: primaryOwner.email,
      primaryName: primaryOwner.full_name || 'Primary Owner',
      panelUid: panel.panel_uid,
      panelName: panel.panel_name,
      actorName,
      actorEmail,
      actorRole,
      actionTitle,
      targetDetails,
      timestampPkt: nowPkt,
    });
  } catch (err) {
    console.error('[NOTIFY-PRIMARY] Error:', err.message);
  }
}

// Assemble full Homeowner mobile state for a user & selected panel (Per-Panel Primary/Secondary/Guest Architecture)
function getHomeownerBootstrap(userId = 2, requestedPanelId = null) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) return null;

  const cleanUserEmail = String(user.email || '').trim().toLowerCase();

  // Auto-link any invited panel_members rows matching this user's email
  if (cleanUserEmail) {
    db.prepare(`
      UPDATE panel_members
      SET user_id = ?,
          member_name = CASE WHEN member_name = '' OR member_name IS NULL THEN ? ELSE member_name END,
          member_phone = CASE WHEN member_phone = '' OR member_phone IS NULL THEN ? ELSE member_phone END
      WHERE LOWER(member_email) = ? AND (user_id IS NULL OR user_id != ?)
    `).run(user.id, user.full_name || '', user.primary_phone || '', cleanUserEmail, user.id);
  }

  // Ensure all panels where user is panels.user_id also have a 'primary' row in panel_members
  const ownedPanels = db.prepare("SELECT id FROM panels WHERE user_id = ? AND status != 'Deleted'").all(user.id);
  for (const op of ownedPanels) {
    db.prepare(`
      INSERT OR IGNORE INTO panel_members (panel_id, user_id, member_email, member_name, member_phone, access_role, added_by_user_id, created_at)
      VALUES (?, ?, ?, ?, ?, 'primary', ?, ?)
    `).run(op.id, user.id, cleanUserEmail, user.full_name || 'Primary Owner', user.primary_phone || '', user.id, new Date().toISOString());
  }

  // Fetch all panels where user is Primary Owner OR listed in panel_members (Secondary / Guest)
  const rawPanels = db.prepare(`
    SELECT DISTINCT p.*
    FROM panels p
    LEFT JOIN panel_members pm ON pm.panel_id = p.id
    WHERE p.status != 'Deleted'
      AND (p.user_id = ? OR pm.user_id = ? OR LOWER(pm.member_email) = ?)
    ORDER BY p.id ASC
  `).all(user.id, user.id, cleanUserEmail);

  const panels = rawPanels.map((p) => {
    const floorCount = db.prepare('SELECT COUNT(*) AS cnt FROM floors WHERE panel_id = ?').get(p.id).cnt;
    const sensorCount = db.prepare("SELECT COUNT(*) AS cnt FROM sensors WHERE panel_id = ? AND room_name IS NOT NULL AND TRIM(room_name) != ''").get(p.id).cnt;
    const offlineSensorCount = db.prepare("SELECT COUNT(*) AS cnt FROM sensors WHERE panel_id = ? AND room_name IS NOT NULL AND TRIM(room_name) != '' AND status = 'Offline'").get(p.id).cnt;
    const alarmSensorCount = db.prepare("SELECT COUNT(*) AS cnt FROM sensors WHERE panel_id = ? AND room_name IS NOT NULL AND TRIM(room_name) != '' AND status = 'In Alarm'").get(p.id).cnt;
    const myRole = getUserRoleForPanel(p.id, user.id) || (Number(p.user_id) === Number(user.id) ? 'primary' : 'guest');
    const normRole = myRole === 'primary' ? 'primary' : 'guest';
    const primaryOwner = p.user_id ? db.prepare('SELECT id, full_name, email, primary_phone FROM users WHERE id = ?').get(p.user_id) : null;
    const memberCount = db.prepare('SELECT COUNT(*) AS cnt FROM panel_members WHERE panel_id = ?').get(p.id).cnt;
    const isOnline = wsBridge ? wsBridge.isPanelConnected(p.id) : p.status !== 'Offline';
    const unsilencedInc = db
      .prepare("SELECT id FROM incidents WHERE panel_id = ? AND status != 'Closed' AND siren_silenced = 0 LIMIT 1")
      .get(p.id);
    const liveStatus = !isOnline ? 'Offline' : (p.status === 'In Alarm' && unsilencedInc) ? 'In Alarm' : 'Working';

    return {
      ...p,
      status: liveStatus,
      is_online: isOnline,
      my_role: normRole,
      primary_owner_id: p.user_id,
      primary_owner_name: primaryOwner ? primaryOwner.full_name : user.full_name,
      primary_owner_email: primaryOwner ? primaryOwner.email : user.email,
      member_count: Math.max(1, memberCount),
      floor_count: floorCount,
      sensor_count: sensorCount,
      offline_sensor_count: offlineSensorCount,
      alarm_sensor_count: alarmSensorCount,
      last_seen_pkt: formatPKT(p.last_seen_at),
    };
  });

  const activePanel = (requestedPanelId && panels.find((p) => p.id === Number(requestedPanelId))) || panels[0] || null;
  const activePanelRole = activePanel ? activePanel.my_role : 'primary';

  let floors = [];
  let sensors = [];
  let allFloors = [];
  let allSensors = [];
  let panelMembers = [];
  let activeIncident = null;
  let recentClearedIncident = null;

  // Build per-panel scoped floors & sensors across all panels of this user
  // so switching between panels in Mobile App NEVER flashes stale data from the previous panel (Issue #5)
  for (const p of panels) {
    const pFloors = db.prepare('SELECT * FROM floors WHERE panel_id = ? ORDER BY sort_order ASC, id ASC').all(p.id);
    const pSensors = db
      .prepare('SELECT * FROM sensors WHERE panel_id = ? ORDER BY hex_address ASC')
      .all(p.id)
      .map((s) => enrichSensor(s, p.panel_uid));

    const enrichedPFloors = pFloors.map((f) => {
      const flSensors = pSensors.filter((s) => s.floor_id === f.id && s.room_name && String(s.room_name).trim());
      return {
        ...f,
        sensor_count: flSensors.length,
        offline_count: flSensors.filter((s) => s.status === 'Offline').length,
        has_offline: flSensors.some((s) => s.status === 'Offline'),
        has_alarm: flSensors.some((s) => s.status === 'In Alarm'),
        sensors: flSensors,
      };
    });
    const enrichedPSensors = pSensors.map((s) => {
      const fl = pFloors.find((f) => f.id === s.floor_id);
      return {
        ...s,
        floor_name: fl ? fl.floor_name : 'Unassigned Floor',
      };
    });

    allFloors.push(...enrichedPFloors);
    allSensors.push(...enrichedPSensors);

    if (activePanel && Number(p.id) === Number(activePanel.id)) {
      floors = enrichedPFloors;
      sensors = enrichedPSensors;
    }
  }

  if (activePanel) {

    panelMembers = db
      .prepare(`
        SELECT pm.*, u.full_name AS registered_name, u.primary_phone AS registered_phone
        FROM panel_members pm
        LEFT JOIN users u ON u.id = pm.user_id OR LOWER(u.email) = LOWER(pm.member_email)
        WHERE pm.panel_id = ?
        ORDER BY CASE pm.access_role WHEN 'primary' THEN 1 WHEN 'secondary' THEN 2 ELSE 3 END, pm.id ASC
      `)
      .all(activePanel.id)
      .map((m) => ({
        id: m.id,
        panel_id: m.panel_id,
        user_id: m.user_id,
        member_email: m.member_email,
        member_name: m.registered_name || m.member_name || m.member_email,
        member_phone: m.registered_phone || m.member_phone || '',
        access_role: m.access_role,
        is_self: Number(m.user_id) === Number(user.id) || String(m.member_email || '').toLowerCase() === cleanUserEmail,
        created_pkt: formatPKT(m.created_at),
      }));

    const closedInc = db.prepare("SELECT id FROM incidents WHERE panel_id = ? AND status = 'Closed' ORDER BY id DESC LIMIT 1").get(activePanel.id);
    if (closedInc) {
      recentClearedIncident = getFullIncident(closedInc.id);
    }
  }

  // Always detect an active unsilenced Fire Alarm across ANY of the user's panels (Issue #3)
  const userPanelIds = panels.map((p) => Number(p.id)).filter(Boolean);
  if (userPanelIds.length > 0) {
    const placeholders = userPanelIds.map(() => '?').join(',');
    const liveAlarmInc = db
      .prepare(
        `SELECT id FROM incidents WHERE panel_id IN (${placeholders}) AND status != 'Closed' AND siren_silenced = 0 ORDER BY raised_at DESC, id DESC LIMIT 1`
      )
      .get(...userPanelIds);
    if (liveAlarmInc) {
      activeIncident = getFullIncident(liveAlarmInc.id);
    } else if (activePanel) {
      const openInc = db
        .prepare("SELECT id FROM incidents WHERE panel_id = ? AND status != 'Closed' ORDER BY id DESC LIMIT 1")
        .get(activePanel.id);
      if (openInc) activeIncident = getFullIncident(openInc.id);
    }
  }

  // Never cap history or notifications at 40/60 — compute exact SQL totals & support full pagination (Issue #1)
  const historyTotalRow = userPanelIds.length > 0
    ? db
        .prepare(`SELECT COUNT(*) AS cnt FROM history_events WHERE user_id = ? OR panel_id IN (${userPanelIds.map(() => '?').join(',')})`)
        .get(user.id, ...userPanelIds)
    : db.prepare('SELECT COUNT(*) AS cnt FROM history_events WHERE user_id = ?').get(user.id);
  const totalHistoryCount = historyTotalRow ? historyTotalRow.cnt : 0;

  const history = (userPanelIds.length > 0
    ? db
        .prepare(`SELECT * FROM history_events WHERE user_id = ? OR panel_id IN (${userPanelIds.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 100`)
        .all(user.id, ...userPanelIds)
    : db.prepare('SELECT * FROM history_events WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(user.id)
  ).map((h) => {
      let parsed = {};
      try {
        parsed = JSON.parse(h.details_json || '{}');
      } catch {
        parsed = {};
      }
      return {
        ...h,
        details: parsed,
        created_pkt: formatPKT(h.created_at),
      };
    });

  const devices = db.prepare('SELECT * FROM user_devices WHERE user_id = ? ORDER BY is_current DESC, id ASC').all(user.id).map((d) => ({
    ...d,
    last_active_pkt: formatPKT(d.last_active_at),
  }));

  const unreadNotificationCount = db
    .prepare('SELECT COUNT(*) AS cnt FROM user_notifications WHERE user_id = ? AND is_read = 0')
    .get(user.id).cnt;
  const readNotificationCount = db
    .prepare('SELECT COUNT(*) AS cnt FROM user_notifications WHERE user_id = ? AND is_read = 1')
    .get(user.id).cnt;
  const totalNotificationCount = unreadNotificationCount + readNotificationCount;

  const userNotifications = db
    .prepare('SELECT * FROM user_notifications WHERE user_id = ? ORDER BY id DESC LIMIT 100')
    .all(user.id)
    .map((n) => {
      let meta = {};
      try {
        meta = JSON.parse(n.meta_json || '{}');
      } catch {
        meta = {};
      }
      return {
        ...n,
        is_read: Boolean(n.is_read),
        meta,
        created_pkt: formatPKT(n.created_at),
      };
    });

  const unlinkedPanels = db
    .prepare('SELECT id, panel_uid, panel_name, main_address, status, wifi_ssid, last_seen_at FROM panels WHERE user_id IS NULL')
    .all()
    .map((up) => ({
      ...up,
      online: wsBridge ? wsBridge.isPanelConnected(up.id) : false,
      suppressed: (panelRemovedSuppressUntil.get(up.id) || 0) > Date.now(),
      last_seen_pkt: formatPKT(up.last_seen_at),
    }));

  return {
    user: {
      id: user.id,
      full_name: user.full_name,
      email: user.email,
      role: user.role,
      location_name: user.location_name,
      street_address: user.street_address,
      unit_number: user.unit_number,
      city: user.city,
      postal_code: user.postal_code,
      primary_phone: user.primary_phone,
      secondary_phone: user.secondary_phone,
      latitude: user.latitude,
      longitude: user.longitude,
      account_status: user.account_status,
      created_pkt: formatPKT(user.created_at),
    },
    panels,
    activePanel,
    activePanelRole,
    panelMembers,
    floors,
    sensors,
    allFloors,
    allSensors,
    activeIncident,
    recentClearedIncident,
    history,
    totalHistoryCount,
    hasMoreHistory: totalHistoryCount > history.length,
    devices,
    notifications: userNotifications,
    unreadNotificationCount,
    readNotificationCount,
    totalNotificationCount,
    hasMoreNotifications: totalNotificationCount > userNotifications.length,
    unlinkedPanels,
  };
}

// Assemble full Admin Web Console state (W-01 to W-21)
function getAdminBootstrap() {
  const allPanels = db.prepare('SELECT * FROM panels WHERE user_id IS NOT NULL ORDER BY id ASC').all().map((p) => {
    const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(p.user_id);
    const floors = db.prepare('SELECT * FROM floors WHERE panel_id = ? ORDER BY sort_order ASC').all(p.id);
    const sensors = db
      .prepare("SELECT * FROM sensors WHERE panel_id = ? AND room_name IS NOT NULL AND TRIM(room_name) != '' ORDER BY hex_address ASC")
      .all(p.id)
      .map((s) => {
      const fl = floors.find((f) => f.id === s.floor_id);
      return {
        ...enrichSensor(s, p.panel_uid),
        floor_name: fl ? fl.floor_name : 'Unassigned Floor',
      };
    });
    const openInc = db.prepare("SELECT incident_code, status, siren_silenced FROM incidents WHERE panel_id = ? AND status != 'Closed' ORDER BY id DESC LIMIT 1").get(p.id);
    const isOnline = wsBridge ? wsBridge.isPanelConnected(p.id) : p.status !== 'Offline';
    const hasUnsilencedAlarm = Boolean(openInc && !openInc.siren_silenced);
    const liveStatus = p.status === 'Deleted'
      ? 'Deleted'
      : !isOnline
        ? 'Offline'
        : (p.status === 'In Alarm' && hasUnsilencedAlarm)
          ? 'In Alarm'
          : 'Working';
    const pStreet = p.manual_address
      ? `${p.manual_address}${p.street_address ? ', ' + p.street_address : ''}`
      : (p.street_address || (owner ? owner.street_address : ''));
    const pCity = p.city || (owner ? owner.city : 'Lahore');
    const members = db
      .prepare(`
        SELECT pm.*, u.full_name AS registered_name, u.primary_phone AS registered_phone
        FROM panel_members pm
        LEFT JOIN users u ON u.id = pm.user_id OR LOWER(u.email) = LOWER(pm.member_email)
        WHERE pm.panel_id = ?
        ORDER BY CASE pm.access_role WHEN 'primary' THEN 1 ELSE 2 END, pm.id ASC
      `)
      .all(p.id)
      .map((m) => ({
        id: m.id,
        user_id: m.user_id,
        member_email: m.member_email,
        member_name: m.registered_name || m.member_name || m.member_email,
        member_phone: m.registered_phone || m.member_phone || '',
        access_role: m.access_role === 'primary' ? 'primary' : 'guest',
      }));

    return {
      ...p,
      status: liveStatus,
      is_online: isOnline,
      last_seen_pkt: formatPKT(p.last_seen_at),
      offline_since_pkt: formatPKT(p.offline_since),
      customer_name: owner ? owner.full_name : 'Unassigned',
      customer_email: owner ? owner.email : '—',
      customer_status: owner ? owner.account_status : 'Inactive',
      location_name: p.panel_name || (owner && owner.location_name) || p.panel_uid,
      street_address: pStreet,
      unit_number: owner ? owner.unit_number : '',
      city: pCity,
      postal_code: owner ? owner.postal_code : '',
      full_address: pStreet ? `${pStreet}, ${pCity}` : pCity,
      primary_phone: owner ? owner.primary_phone : '—',
      secondary_phone: owner ? owner.secondary_phone : '—',
      latitude: p.latitude || (owner ? owner.latitude : 31.4697),
      longitude: p.longitude || (owner ? owner.longitude : 74.4111),
      registered_pkt: formatPKT(p.created_at),
      floor_count: floors.length,
      sensor_count: sensors.length,
      offline_sensor_count: sensors.filter((s) => s.status === 'Offline').length,
      active_incident_code: openInc ? openInc.incident_code : null,
      floors: (() => {
        const mapped = floors.map((f) => ({
          ...f,
          sensors: sensors.filter((s) => s.floor_id === f.id),
        }));
        const floorIds = new Set(floors.map((f) => f.id));
        const unassigned = sensors.filter((s) => !s.floor_id || !floorIds.has(s.floor_id));
        if (unassigned.length > 0) {
          mapped.push({
            id: 'unassigned',
            panel_id: p.id,
            floor_name: 'Unassigned Floor',
            sort_order: 999,
            sensors: unassigned,
          });
        }
        return mapped;
      })(),
      sensors,
      members,
    };
  });

  const deletedPanelRows = db.prepare('SELECT * FROM deleted_panels ORDER BY id DESC LIMIT 100').all().map((dp) => ({
    id: `del-${dp.id}`,
    panel_uid: dp.panel_uid,
    panel_name: dp.panel_name || dp.panel_uid,
    location_name: dp.panel_name || dp.panel_uid,
    status: 'Deleted',
    is_online: false,
    customer_name: dp.owner_name || 'Former Owner',
    customer_email: dp.owner_email || '—',
    primary_phone: dp.owner_phone || '—',
    city: dp.city || 'Lahore',
    street_address: dp.street_address || '',
    full_address: dp.street_address ? `${dp.street_address}, ${dp.city || 'Lahore'}` : (dp.city || 'Lahore'),
    main_address: dp.main_address || '—',
    floor_count: dp.floor_count || 0,
    sensor_count: dp.sensor_count || 0,
    deleted_by_name: dp.deleted_by_name || 'Primary Owner',
    deleted_at: dp.deleted_at,
    deleted_pkt: formatPKT(dp.deleted_at),
    last_seen_pkt: formatPKT(dp.deleted_at),
    floors: [],
    sensors: [],
    members: [],
  }));

  const allIncidents = db.prepare('SELECT id FROM incidents ORDER BY id DESC').all().map((r) => getFullIncident(r.id));
  const activeIncidents = allIncidents.filter((inc) => inc.status !== 'Closed');
  const closedIncidents = allIncidents.filter((inc) => inc.status === 'Closed');

  const customers = db.prepare("SELECT * FROM users WHERE role = 'user' AND verified = 1 ORDER BY id ASC").all().map((u) => {
    const cleanEmail = String(u.email || '').trim().toLowerCase();
    const memberPanelIds = new Set(
      db
        .prepare('SELECT panel_id FROM panel_members WHERE user_id = ? OR LOWER(member_email) = ?')
        .all(u.id, cleanEmail)
        .map((r) => Number(r.panel_id))
    );
    const userPanels = allPanels.filter((p) => p.user_id === u.id || memberPanelIds.has(Number(p.id)));
    const isGuestOnly = userPanels.length > 0 && !userPanels.some((p) => p.user_id === u.id);
    return {
      id: u.id,
      full_name: u.full_name,
      email: u.account_status === 'Deleted' && u.deleted_original_email ? u.deleted_original_email : u.email,
      location_name: u.location_name,
      street_address: u.street_address,
      unit_number: u.unit_number,
      city: u.city,
      postal_code: u.postal_code,
      primary_phone: u.primary_phone,
      secondary_phone: u.secondary_phone,
      latitude: u.latitude,
      longitude: u.longitude,
      account_status: u.account_status,
      member_type: isGuestOnly ? 'Guest Member' : 'Primary Owner',
      panel_count: userPanels.length,
      panels: userPanels,
      registered_pkt: formatPKT(u.created_at),
    };
  });

  const operators = db.prepare("SELECT id, full_name, email, role, account_status, shift_label, primary_phone, created_at FROM users WHERE role IN ('admin', 'operator', 'supervisor') AND account_status != 'Deleted' ORDER BY id ASC").all().map((op) => ({
    ...op,
    created_pkt: formatPKT(op.created_at),
  }));

  const offlinePanels = allPanels.filter((p) => p.status === 'Offline');
  const offlineSensors = [];
  for (const p of allPanels) {
    for (const s of p.sensors) {
      if (s.status === 'Offline') {
        offlineSensors.push({
          ...s,
          panel_uid: p.panel_uid,
          panel_id: p.id,
          customer_name: p.customer_name,
          location_name: p.location_name,
          city: p.city,
          primary_phone: p.primary_phone,
          offline_since_pkt: formatPKT(s.offline_since || s.last_updated_at),
        });
      }
    }
  }

  const auditLogs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 500').all().map((a) => ({
    ...a,
    created_pkt: formatPKT(a.created_at),
  }));

  const notifications = db.prepare('SELECT * FROM admin_notifications ORDER BY id DESC LIMIT 500').all().map((n) => ({
    ...n,
    created_pkt: formatPKT(n.created_at),
  }));
  const adminUnreadNotifCount = db.prepare('SELECT COUNT(*) AS cnt FROM admin_notifications WHERE is_read = 0').get().cnt;

  const settingsRows = db.prepare('SELECT * FROM admin_settings').all();
  const settings = {};
  for (const r of settingsRows) {
    settings[r.setting_key] = r.setting_value;
  }

  const recentActivity = db
    .prepare(
      "SELECT * FROM history_events WHERE event_type IN ('fire_alarm', 'siren_silenced', 'panel_offline', 'panel_online', 'self_test', 'sensor_offline', 'sensor_online', 'account') ORDER BY id DESC LIMIT 10"
    )
    .all()
    .map((h) => ({
      ...h,
      created_pkt: formatPKT(h.created_at),
    }));

  const activePanelsOnly = allPanels.filter((p) => p.status !== 'Deleted');
  const inAlarmCount = activePanelsOnly.filter((p) => p.status === 'In Alarm').length;

  return {
    kpis: {
      total_panels: activePanelsOnly.length,
      online_panels: activePanelsOnly.filter((p) => p.status === 'Working').length,
      offline_panels: offlinePanels.length,
      deleted_panels: deletedPanelRows.length,
      in_alarm_panels: inAlarmCount,
      active_incidents: activeIncidents.length,
      incidents_today: allIncidents.length,
      closed_today: closedIncidents.length,
      unread_notifications: adminUnreadNotifCount,
      offline_total_faults: offlinePanels.length + offlineSensors.length,
    },
    activeIncidents,
    allIncidents,
    panels: allPanels,
    deletedPanels: deletedPanelRows,
    customers,
    offlinePanels,
    offlineSensors,
    auditLogs,
    notifications,
    operators,
    settings,
    recentActivity,
    serverTimePkt: formatPKT(new Date().toISOString()),
  };
}

// ============================================================================
// HTTP SERVER & ROUTE DISPATCHER
// ============================================================================
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    return res.end();
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;
  const method = req.method;

  try {
    // 0. Serve Built-in SQL Database Workbench GUI on http://localhost:4000/ and /workbench
    if ((pathname === '/' || pathname === '/workbench' || pathname === '/index.html') && method === 'GET') {
      const wbPath = path.join(__dirname, 'workbench.html');
      if (fs.existsSync(wbPath)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(wbPath, 'utf8'));
      }
    }

    if (pathname.startsWith('/frontend/') && method === 'GET') {
      const rel = pathname.replace(/^\/frontend\//, '');
      const safePath = path.normalize(path.join(__dirname, '..', '..', 'frontend', rel));
      const frontendRoot = path.normalize(path.join(__dirname, '..', '..', 'frontend'));
      if (safePath.startsWith(frontendRoot) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
        const ext = path.extname(safePath).toLowerCase();
        const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.json' ? 'application/json' : 'application/javascript; charset=utf-8';
        res.writeHead(200, {
          'Content-Type': mime,
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(fs.readFileSync(safePath));
      }
    }

    // 1. SSE Real-Time Stream (SYS-15)
    if (pathname === '/api/stream' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // 2. Health Check & SQL Database Schema Inspector
    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        service: 'Smart Fire Alarm System SQL Backend',
        databaseName: 'firealarm.sqlite',
        databasePath: path.join(__dirname, '..', 'data', 'firealarm.sqlite'),
        serverTimePkt: formatPKT(new Date().toISOString()),
      });
    }

    if (pathname === '/api/db/inspect' && method === 'GET') {
      const tableNames = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid ASC")
        .all()
        .map((r) => r.name);

      const tables = tableNames.map((tName) => {
        const columns = db.prepare(`PRAGMA table_info(${tName})`).all();
        const rows = db.prepare(`SELECT * FROM ${tName} LIMIT 50`).all();
        const count = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tName}`).get().cnt;
        return {
          name: tName,
          rowCount: count,
          columns,
          rows,
        };
      });

      const triggers = db
        .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='trigger'")
        .all();

      return sendJson(res, 200, {
        databaseName: 'firealarm.sqlite',
        databasePath: path.join(__dirname, '..', 'data', 'firealarm.sqlite'),
        schemaFile: path.join(__dirname, '..', 'sql', 'schema.sql'),
        seedFile: path.join(__dirname, '..', 'sql', 'seed.sql'),
        engine: 'SQLite 3 (Node.js built-in node:sqlite)',
        tableCount: tables.length,
        tables,
        triggers,
      });
    }

    // 3. Unified Bootstrap Endpoints
    if (pathname === '/api/mobile/bootstrap' && method === 'GET') {
      const userId = Number(parsedUrl.searchParams.get('userId') || 2);
      const panelId = parsedUrl.searchParams.get('panelId');
      const data = getHomeownerBootstrap(userId, panelId);
      if (!data) return sendJson(res, 404, { error: 'User not found' });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/admin/bootstrap' && method === 'GET') {
      return sendJson(res, 200, getAdminBootstrap());
    }

    // ========================================================================
    // AUTHENTICATION ROUTES (US-AUTH-01..14)
    // ========================================================================
    if (pathname === '/api/auth/login' && method === 'POST') {
      const { email = '', password = '', platform = 'mobile', deviceName = 'Mobile Device' } = await parseBody(req);
      const rawIdentifier = String(email || '').trim();
      const cleanEmail = rawIdentifier.toLowerCase();
      if (!rawIdentifier || !password) {
        return sendJson(res, 400, { error: 'Email/Phone and password are required.' });
      }
      if (rawIdentifier.includes('@') && /\s/.test(rawIdentifier)) {
        return sendJson(res, 400, { error: 'Email address cannot contain spaces.' });
      }

      let user = db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(cleanEmail);
      // Support Primary Phone Number login (UA-009)
      if (!user && !rawIdentifier.includes('@')) {
        const normPhone = normalizePakistaniPhone(rawIdentifier);
        if (normPhone) {
          const allCandidates = db.prepare("SELECT * FROM users WHERE account_status != 'Deleted'").all();
          user = allCandidates.find((u) => normalizePakistaniPhone(u.primary_phone) === normPhone) || null;
        }
      }

      // Check if an account with this email was previously deleted (Manual #8)
      if (!user && rawIdentifier.includes('@')) {
        const deletedMatch = db
          .prepare("SELECT id FROM users WHERE account_status = 'Deleted' AND (LOWER(deleted_original_email) = ? OR LOWER(email) = ?)")
          .get(cleanEmail, cleanEmail);
        if (deletedMatch) {
          return sendJson(res, 403, {
            error: 'This account has been deleted. You can create a new account using this email.',
            accountDeleted: true,
          });
        }
      }

      if (!user) {
        return sendJson(res, 401, { error: 'Invalid email or password.' });
      }

      if (user.account_status === 'Deleted') {
        return sendJson(res, 403, {
          error: 'This account has been deleted. You can create a new account using this email.',
          accountDeleted: true,
        });
      }

      // Role check for Admin Web vs Mobile
      if (platform === 'web' && user.role === 'user') {
        return sendJson(res, 403, { error: 'Access denied. Only authorised Admin/Operator staff may sign in to the Web Console.' });
      }

      // Block deactivated Admin/Operator staff from logging in (AD-005)
      if (user.role !== 'user' && user.account_status !== 'Active') {
        return sendJson(res, 403, { error: 'Your operator account has been deactivated by an Administrator.' });
      }

      if (user.failed_login_attempts >= 5) {
        return sendJson(res, 429, {
          error: 'Account temporarily locked after 5 failed attempts. Please reset your password or wait 15 minutes.',
          locked: true,
        });
      }

      if (user.password_hash !== password) {
        const nextAttempts = (user.failed_login_attempts || 0) + 1;
        db.prepare('UPDATE users SET failed_login_attempts = ? WHERE id = ?').run(nextAttempts, user.id);
        const remaining = Math.max(0, 5 - nextAttempts);
        return sendJson(res, 401, {
          error: remaining > 0
            ? `Invalid email or password (${remaining} attempt${remaining === 1 ? '' : 's'} left)`
            : 'Locked temporarily after 5 failed attempts.',
          attemptsLeft: remaining,
        });
      }

      db.prepare('UPDATE users SET failed_login_attempts = 0 WHERE id = ?').run(user.id);

      // Strictly block unverified accounts from logging in without OTP verification (Manual #10)
      if (!user.verified) {
        const targetEmail = String(user.email || '').trim().toLowerCase();
        db.prepare("DELETE FROM otp_codes WHERE LOWER(email) = ? AND purpose = 'signup'").run(targetEmail);
        const otpCode = generate6DigitOtp();
        db.prepare('INSERT INTO otp_codes (email, code, purpose, expires_at) VALUES (?, ?, ?, ?)').run(
          targetEmail,
          otpCode,
          'signup',
          new Date(Date.now() + 60 * 1000).toISOString()
        );
        const mailRes = await sendOtpEmail({
          to: targetEmail,
          code: otpCode,
          purpose: 'signup',
          fullName: user.full_name || '',
        });
        return sendJson(res, 200, {
          ok: false,
          requiresOtp: true,
          email: user.email,
          userId: user.id,
          emailSent: mailRes.sent,
          error: 'Please verify your 6-digit email OTP before logging in.',
        });
      }

      const assignedDeviceRole = 'primary';

      writeAuditLog({
        actorName: `${user.full_name} (${user.role})`,
        actorRole: user.role === 'user' ? 'Homeowner' : user.role === 'operator' ? 'Operator' : 'Admin',
        actionType: platform === 'web' ? 'ADMIN_LOGIN' : 'USER_LOGIN',
        details: `${user.full_name} logged in via ${platform.toUpperCase()} (${deviceName}).`,
      });

      broadcastUpdate('auth_login', { userId: user.id });
      return sendJson(res, 200, { ok: true, user, deviceRole: assignedDeviceRole });
    }

    if (pathname === '/api/auth/signup' && method === 'POST') {
      const { fullName, email, mobileNumber, secondaryPhone = '', password } = await parseBody(req);

      const nameCheck = validateFullName(fullName, 20);
      if (!nameCheck.ok) return sendJson(res, 400, { error: nameCheck.error });

      const emailCheck = validateEmailAddress(email);
      if (!emailCheck.ok) return sendJson(res, 400, { error: emailCheck.error });
      const cleanEmail = emailCheck.value;

      const passCheck = validatePasswordRule(password);
      if (!passCheck.ok) return sendJson(res, 400, { error: passCheck.error });

      const phone1Check = validatePakistaniPhone(mobileNumber, { required: true, label: 'Primary Phone Number' });
      if (!phone1Check.ok) return sendJson(res, 400, { error: phone1Check.error });

      const phone2Check = validatePakistaniPhone(secondaryPhone, { required: false, label: 'Secondary Phone Number' });
      if (!phone2Check.ok) return sendJson(res, 400, { error: phone2Check.error });
      if (phone2Check.value && phone2Check.value === phone1Check.value) {
        return sendJson(res, 400, { error: 'Secondary Phone Number cannot be the same as Primary Phone Number.' });
      }

      // Check existing active/unverified users (deleted users have archived emails so re-registration works cleanly!)
      const existing = db
        .prepare("SELECT id, verified, account_status FROM users WHERE LOWER(email) = ? AND account_status != 'Deleted'")
        .get(cleanEmail);
      if (existing && existing.verified) {
        return sendJson(res, 409, { error: 'This email is already registered. Please log in instead.' });
      }

      const now = new Date().toISOString();
      if (existing && !existing.verified) {
        db.prepare(`
          UPDATE users
          SET full_name = ?, password_hash = ?, primary_phone = ?, secondary_phone = ?, updated_at = ?
          WHERE id = ?
        `).run(nameCheck.value, passCheck.value, phone1Check.value, phone2Check.value, now, existing.id);

        db.prepare("DELETE FROM otp_codes WHERE LOWER(email) = ? AND purpose = 'signup'").run(cleanEmail);
        const otpCode = generate6DigitOtp();
        db.prepare('INSERT INTO otp_codes (email, code, purpose, expires_at) VALUES (?, ?, ?, ?)').run(
          cleanEmail,
          otpCode,
          'signup',
          new Date(Date.now() + 60 * 1000).toISOString()
        );

        const mailResult = await sendOtpEmail({
          to: cleanEmail,
          code: otpCode,
          purpose: 'signup',
          fullName: nameCheck.value,
        });

        return sendJson(res, 200, {
          ok: true,
          userId: existing.id,
          email: cleanEmail,
          emailSent: mailResult.sent,
          emailError: mailResult.sent ? null : mailResult.reason,
          resentUnverified: true,
        });
      }

      // Archive any legacy Deleted row still holding cleanEmail so re-signup never hits UNIQUE constraint
      const legacyDeleted = db
        .prepare("SELECT id, email FROM users WHERE LOWER(email) = ? AND account_status = 'Deleted'")
        .all(cleanEmail);
      for (const du of legacyDeleted) {
        db.prepare('UPDATE users SET deleted_original_email = COALESCE(deleted_original_email, ?), email = ? WHERE id = ?').run(
          cleanEmail,
          `deleted_${du.id}_${Date.now()}_${cleanEmail}`,
          du.id
        );
      }

      const result = db.prepare(`
        INSERT INTO users (full_name, email, password_hash, role, primary_phone, secondary_phone, account_status, verified, created_at, updated_at)
        VALUES (?, ?, ?, 'user', ?, ?, 'Inactive', 0, ?, ?)
      `).run(nameCheck.value, cleanEmail, passCheck.value, phone1Check.value, phone2Check.value, now, now);

      const newUserId = Number(result.lastInsertRowid);

      db.prepare("DELETE FROM otp_codes WHERE LOWER(email) = ? AND purpose = 'signup'").run(cleanEmail);
      const otpCode = generate6DigitOtp();
      db.prepare('INSERT INTO otp_codes (email, code, purpose, expires_at) VALUES (?, ?, ?, ?)').run(
        cleanEmail,
        otpCode,
        'signup',
        new Date(Date.now() + 60 * 1000).toISOString()
      );

      const mailResult = await sendOtpEmail({
        to: cleanEmail,
        code: otpCode,
        purpose: 'signup',
        fullName: nameCheck.value,
      });

      writeAuditLog({
        actorName: nameCheck.value,
        actorRole: 'Homeowner',
        actionType: 'USER_SIGNUP_PENDING_OTP',
        details: `Pending signup initiated for ${cleanEmail}. Verification OTP ${mailResult.sent ? 'sent via Gmail' : 'failed: ' + (mailResult.reason || 'SMTP error')}.`,
      });

      return sendJson(res, 201, {
        ok: true,
        userId: newUserId,
        email: cleanEmail,
        emailSent: mailResult.sent,
        emailError: mailResult.sent ? null : mailResult.reason,
      });
    }

    if (pathname === '/api/auth/resend-otp' && method === 'POST') {
      const { email, purpose = 'signup' } = await parseBody(req);
      const emailCheck = validateEmailAddress(email);
      if (!emailCheck.ok) {
        return sendJson(res, 400, { error: emailCheck.error });
      }
      const cleanEmail = emailCheck.value;
      const normPurpose = purpose === 'reset' ? 'reset' : 'signup';
      const user = db.prepare("SELECT full_name FROM users WHERE LOWER(email) = ? AND account_status != 'Deleted'").get(cleanEmail);
      if (!user) {
        return sendJson(res, 404, { error: 'No active account found with this email address.' });
      }
      // Invalidate all previous OTP codes for this email & purpose so old codes NEVER work (UA-031)
      db.prepare('DELETE FROM otp_codes WHERE LOWER(email) = ? AND purpose = ?').run(cleanEmail, normPurpose);
      const otpCode = generate6DigitOtp();
      db.prepare('INSERT INTO otp_codes (email, code, purpose, expires_at) VALUES (?, ?, ?, ?)').run(
        cleanEmail,
        otpCode,
        normPurpose,
        new Date(Date.now() + 60 * 1000).toISOString()
      );
      const mailResult = await sendOtpEmail({
        to: cleanEmail,
        code: otpCode,
        purpose: normPurpose,
        fullName: user.full_name || '',
      });
      if (!mailResult.sent) {
        return sendJson(res, 502, {
          ok: false,
          emailSent: false,
          error: `Could not deliver OTP email right now (${mailResult.reason || 'SMTP error'}). Please try again.`,
        });
      }
      return sendJson(res, 200, {
        ok: true,
        emailSent: true,
        emailError: null,
      });
    }

    if (pathname === '/api/auth/verify-otp' && method === 'POST') {
      const { email, code } = await parseBody(req);
      const cleanEmail = String(email || '').trim().toLowerCase();
      const cleanCode = String(code || '').trim();
      if (!cleanCode || !/^\d{6}$/.test(cleanCode)) {
        return sendJson(res, 400, { error: 'Please enter a valid 6-digit numeric verification code.' });
      }
      const latestOtp = db
        .prepare("SELECT * FROM otp_codes WHERE LOWER(email) = ? AND purpose = 'signup' ORDER BY id DESC LIMIT 1")
        .get(cleanEmail);

      if (!latestOtp || latestOtp.code !== cleanCode) {
        return sendJson(res, 400, { error: 'Invalid verification code. Please check your email and try again.' });
      }
      if (new Date(latestOtp.expires_at).getTime() < Date.now()) {
        return sendJson(res, 400, { error: 'Verification code has expired (60s limit). Tap Resend Code to get a new one.' });
      }

      // Consume OTP immediately so it can never be reused
      db.prepare("DELETE FROM otp_codes WHERE LOWER(email) = ? AND purpose = 'signup'").run(cleanEmail);

      const now = new Date().toISOString();
      db.prepare("UPDATE users SET verified = 1, account_status = 'Active', updated_at = ? WHERE LOWER(email) = ? AND account_status != 'Deleted'").run(
        now,
        cleanEmail
      );
      const user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ? AND account_status != 'Deleted'").get(cleanEmail);
      if (user) {
        writeHistoryEvent({
          userId: user.id,
          eventType: 'account',
          title: `Account Verified & Activated (${user.full_name})`,
          locationText: cleanEmail,
        });
        writeAuditLog({
          actorName: user.full_name,
          actorRole: 'Homeowner',
          actionType: 'USER_VERIFIED',
          details: `Homeowner account ${cleanEmail} verified via 6-digit OTP and activated.`,
        });
      }
      broadcastUpdate('user_verified', { userId: user ? user.id : null });
      return sendJson(res, 200, {
        ok: true,
        user,
        bootstrap: user ? getHomeownerBootstrap(user.id) : null,
      });
    }

    if (pathname === '/api/auth/forgot-password' && method === 'POST') {
      const { email, platform = 'mobile' } = await parseBody(req);
      const emailCheck = validateEmailAddress(email);
      if (!emailCheck.ok) {
        return sendJson(res, 400, { error: emailCheck.error });
      }
      const cleanEmail = emailCheck.value;
      const user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ? AND account_status != 'Deleted'").get(cleanEmail);
      if (!user) {
        return sendJson(res, 404, { error: 'No registered account found with this email address.' });
      }
      if (platform === 'web' && user.role === 'user') {
        return sendJson(res, 403, { error: 'This email does not belong to an Admin or Operator account.' });
      }
      if (!user.verified) {
        return sendJson(res, 400, { error: 'This account has not completed email verification yet.' });
      }

      db.prepare("DELETE FROM otp_codes WHERE LOWER(email) = ? AND purpose = 'reset'").run(cleanEmail);
      const otpCode = generate6DigitOtp();
      db.prepare('INSERT INTO otp_codes (email, code, purpose, expires_at) VALUES (?, ?, ?, ?)').run(
        cleanEmail,
        otpCode,
        'reset',
        new Date(Date.now() + 60 * 1000).toISOString()
      );
      const mailResult = await sendOtpEmail({
        to: cleanEmail,
        code: otpCode,
        purpose: 'reset',
        fullName: user.full_name,
      });
      if (!mailResult.sent) {
        return sendJson(res, 502, {
          ok: false,
          emailSent: false,
          error: `Could not send password reset email (${mailResult.reason || 'SMTP error'}).`,
        });
      }
      return sendJson(res, 200, {
        ok: true,
        emailSent: true,
        emailError: null,
        message: `A 6-digit reset code has been sent to ${cleanEmail} (valid for 60 seconds).`,
      });
    }

    if (pathname === '/api/auth/verify-reset-otp' && method === 'POST') {
      const { email, code } = await parseBody(req);
      const cleanEmail = String(email || '').trim().toLowerCase();
      const cleanCode = String(code || '').trim();
      if (!/^\d{6}$/.test(cleanCode)) {
        return sendJson(res, 400, { error: 'Please enter a valid 6-digit numeric reset code.' });
      }
      const latestOtp = db
        .prepare("SELECT * FROM otp_codes WHERE LOWER(email) = ? AND purpose = 'reset' ORDER BY id DESC LIMIT 1")
        .get(cleanEmail);
      if (!latestOtp || latestOtp.code !== cleanCode) {
        return sendJson(res, 400, { error: 'Invalid reset code. Please check your email and try again.' });
      }
      if (new Date(latestOtp.expires_at).getTime() < Date.now()) {
        return sendJson(res, 400, { error: 'Reset code has expired (60s limit). Tap Resend Code to get a new one.' });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/auth/reset-password' && method === 'POST') {
      const { email, code, newPassword } = await parseBody(req);
      const emailCheck = validateEmailAddress(email);
      if (!emailCheck.ok) return sendJson(res, 400, { error: emailCheck.error });
      const cleanEmail = emailCheck.value;

      const passCheck = validatePasswordRule(newPassword);
      if (!passCheck.ok) return sendJson(res, 400, { error: passCheck.error });

      const user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ? AND account_status != 'Deleted'").get(cleanEmail);
      if (!user) return sendJson(res, 404, { error: 'Account not found.' });

      if (user.password_hash === passCheck.value) {
        return sendJson(res, 400, { error: 'New password cannot be the same as your previous password.' });
      }

      const cleanCode = String(code || '').trim();
      if (!/^\d{6}$/.test(cleanCode)) {
        return sendJson(res, 400, { error: 'Valid 6-digit reset code is required.' });
      }
      const latestOtp = db
        .prepare("SELECT * FROM otp_codes WHERE LOWER(email) = ? AND purpose = 'reset' ORDER BY id DESC LIMIT 1")
        .get(cleanEmail);
      if (!latestOtp || latestOtp.code !== cleanCode) {
        return sendJson(res, 400, { error: 'Invalid reset code. Please check your email and try again.' });
      }
      if (new Date(latestOtp.expires_at).getTime() < Date.now()) {
        return sendJson(res, 400, { error: 'Reset code has expired (60s limit). Request a new code.' });
      }

      db.prepare("DELETE FROM otp_codes WHERE LOWER(email) = ? AND purpose = 'reset'").run(cleanEmail);
      db.prepare('UPDATE users SET password_hash = ?, failed_login_attempts = 0, updated_at = ? WHERE id = ?').run(
        passCheck.value,
        new Date().toISOString(),
        user.id
      );
      writeAuditLog({
        actorName: user.full_name || cleanEmail,
        actorRole: user.role === 'user' ? 'Homeowner' : 'Admin',
        actionType: 'PASSWORD_RESET_COMPLETED',
        details: `Password reset completed for ${cleanEmail}; previous sessions invalidated.`,
      });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/auth/change-password' && method === 'POST') {
      const { userId = 2, currentPassword, newPassword } = await parseBody(req);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
      if (!user) return sendJson(res, 404, { error: 'User not found.' });
      if (user.password_hash !== currentPassword) {
        return sendJson(res, 400, { error: 'Current password is incorrect.' });
      }
      const passCheck = validatePasswordRule(newPassword);
      if (!passCheck.ok) return sendJson(res, 400, { error: passCheck.error });
      if (currentPassword === passCheck.value) {
        return sendJson(res, 400, { error: 'New password cannot be the same as your current password.' });
      }
      db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
        passCheck.value,
        new Date().toISOString(),
        user.id
      );
      writeAuditLog({
        actorName: user.full_name,
        actorRole: user.role === 'user' ? 'Homeowner' : 'Admin',
        actionType: 'PASSWORD_CHANGED',
        details: `${user.full_name} changed their account password.`,
      });
      return sendJson(res, 200, { ok: true, message: 'Password updated successfully.' });
    }

    // ========================================================================
    // HOMEOWNER PROFILE, PUSH TOKEN, NOTIFICATIONS, PANELS, FLOORS, SENSORS
    // ========================================================================
    if (pathname === '/api/user/push-token' && method === 'POST') {
      const body = await parseBody(req);
      const userId = Number(body.userId || 0);
      const pushToken = String(body.pushToken || '').trim();
      const platform = String(body.platform || 'Android').trim();
      const deviceName = String(body.deviceName || `${platform} Phone`).trim();
      if (!userId || !isRealExpoPushToken(pushToken)) {
        return sendJson(res, 400, { error: 'Valid userId and real Expo pushToken are required' });
      }
      const now = new Date().toISOString();
      // CRITICAL (UA-081 / BH-016): Detach this physical device's FCM token from ANY other account first!
      db.prepare('DELETE FROM user_devices WHERE push_token = ? AND user_id != ?').run(pushToken, userId);

      const existing = db
        .prepare('SELECT id FROM user_devices WHERE user_id = ? AND push_token = ?')
        .get(userId, pushToken);
      if (existing) {
        db.prepare('UPDATE user_devices SET last_active_at = ?, is_current = 1 WHERE id = ?').run(now, existing.id);
      } else {
        const userRow = db.prepare('SELECT primary_phone FROM users WHERE id = ?').get(userId);
        db.prepare(`
          INSERT INTO user_devices (user_id, device_name, phone_number, access_role, platform, push_token, is_current, critical_alerts_enabled, dnd_override_enabled, battery_unrestricted, last_active_at)
          VALUES (?, ?, ?, 'primary', ?, ?, 1, 1, 1, 1, ?)
        `).run(userId, deviceName, userRow?.primary_phone || '', platform, pushToken, now);
      }
      console.log(`[${formatPKT(now)}] 🔔 PUSH_TOKEN_SAVED | User #${userId} (${platform}) registered (detached from any prior accounts)`);
      return sendJson(res, 200, { ok: true });
    }

    // Detach push token on Logout (UA-101 / BH-017)
    if (pathname === '/api/user/push-token/remove' && method === 'POST') {
      const body = await parseBody(req);
      const userId = Number(body.userId || 0);
      const pushToken = String(body.pushToken || '').trim();
      if (pushToken) {
        db.prepare('DELETE FROM user_devices WHERE push_token = ?').run(pushToken);
      } else if (userId) {
        db.prepare('DELETE FROM user_devices WHERE user_id = ?').run(userId);
      }
      console.log(`[${formatPKT(new Date().toISOString())}] 🔕 PUSH_TOKEN_REMOVED | User #${userId || '—'} logged out`);
      return sendJson(res, 200, { ok: true });
    }

    // Per-User Notifications Read / Mark-All-Read / Delete (UA-090..095 / Manual #4)
    if (pathname.match(/^\/api\/notifications\/\d+\/read$/) && method === 'PUT') {
      const notifId = Number(pathname.split('/')[3]);
      const { userId } = await parseBody(req);
      const row = db.prepare('SELECT * FROM user_notifications WHERE id = ?').get(notifId);
      if (!row) return sendJson(res, 404, { error: 'Notification not found' });
      if (userId && Number(row.user_id) !== Number(userId)) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      db.prepare('UPDATE user_notifications SET is_read = 1 WHERE id = ?').run(notifId);
      return sendJson(res, 200, getHomeownerBootstrap(Number(row.user_id)));
    }

    if (pathname === '/api/notifications/mark-all-read' && method === 'POST') {
      const { userId } = await parseBody(req);
      if (!userId) return sendJson(res, 400, { error: 'userId is required' });
      db.prepare('UPDATE user_notifications SET is_read = 1 WHERE user_id = ?').run(Number(userId));
      return sendJson(res, 200, getHomeownerBootstrap(Number(userId)));
    }

    if (pathname.match(/^\/api\/notifications\/\d+$/) && method === 'DELETE') {
      const notifId = Number(pathname.split('/')[3]);
      const { userId } = await parseBody(req);
      const row = db.prepare('SELECT * FROM user_notifications WHERE id = ?').get(notifId);
      if (!row) return sendJson(res, 404, { error: 'Notification not found' });
      if (userId && Number(row.user_id) !== Number(userId)) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      db.prepare('DELETE FROM user_notifications WHERE id = ?').run(notifId);
      return sendJson(res, 200, getHomeownerBootstrap(Number(row.user_id)));
    }

    if (pathname === '/api/user/profile' && method === 'PUT') {
      const body = await parseBody(req);
      const userId = Number(body.userId || 2);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!user) return sendJson(res, 404, { error: 'User not found' });

      let nextName = user.full_name;
      if (body.full_name !== undefined) {
        const nc = validateFullName(body.full_name, 20);
        if (!nc.ok) return sendJson(res, 400, { error: nc.error });
        nextName = nc.value;
      }
      let nextPhone1 = user.primary_phone;
      if (body.primary_phone !== undefined) {
        const p1 = validatePakistaniPhone(body.primary_phone, { required: true, label: 'Primary Phone Number' });
        if (!p1.ok) return sendJson(res, 400, { error: p1.error });
        nextPhone1 = p1.value;
      }
      let nextPhone2 = user.secondary_phone;
      if (body.secondary_phone !== undefined) {
        const p2 = validatePakistaniPhone(body.secondary_phone, { required: false, label: 'Secondary Phone Number' });
        if (!p2.ok) return sendJson(res, 400, { error: p2.error });
        if (p2.value && p2.value === nextPhone1) {
          return sendJson(res, 400, { error: 'Secondary Phone Number cannot be the same as Primary Phone Number.' });
        }
        nextPhone2 = p2.value;
      }

      const now = new Date().toISOString();
      db.prepare(`
        UPDATE users
        SET full_name = ?,
            location_name = COALESCE(?, location_name),
            street_address = COALESCE(?, street_address),
            unit_number = COALESCE(?, unit_number),
            city = COALESCE(?, city),
            postal_code = COALESCE(?, postal_code),
            primary_phone = ?,
            secondary_phone = ?,
            latitude = COALESCE(?, latitude),
            longitude = COALESCE(?, longitude),
            updated_at = ?
        WHERE id = ?
      `).run(
        nextName,
        body.location_name ?? null,
        body.street_address ?? null,
        body.unit_number ?? null,
        body.city ?? null,
        body.postal_code ?? null,
        nextPhone1,
        nextPhone2,
        body.latitude ?? null,
        body.longitude ?? null,
        now,
        userId
      );

      // Keep panel_members synced with updated name/phone
      db.prepare('UPDATE panel_members SET member_name = ?, member_phone = ? WHERE user_id = ?').run(nextName, nextPhone1, userId);

      writeAuditLog({
        actorName: nextName,
        actorRole: 'Homeowner',
        actionType: 'PROFILE_UPDATED',
        details: `${nextName} updated profile details (${body.city || user.city || 'Lahore'}).`,
      });
      createAdminNotification({
        category: 'system',
        title: `Profile Updated — ${nextName}`,
        body: `Customer ${nextName} (${user.email}) updated their profile details.`,
        targetScreen: 'W-14',
      });

      broadcastUpdate('profile_updated', { userId });
      return sendJson(res, 200, getHomeownerBootstrap(userId));
    }

    // Check Panel Connection Status during 60s Pairing Handshake (FD-12 / US-12..13)
    // Strictly requires the physical hardware panel to be actively connected (WebSocket or recent HTTPS heartbeat)
    if (pathname === '/api/panels/check-connection' && method === 'POST') {
      const { panelUid, userId = null } = await parseBody(req);
      const cleanUid = String(panelUid || '').trim().toUpperCase();
      if (!cleanUid || !/^(ASPNL\d{6,}|(?:AS|PNL)-[A-Z0-9-]+|0X[0-9A-F]{2,8})$/.test(cleanUid)) {
        return sendJson(res, 400, {
          error: 'Invalid Alert Shepherd Panel ID (expected format: ASPNL000000). Please scan the QR code on your panel.',
        });
      }
      let existing = db.prepare('SELECT * FROM panels WHERE UPPER(panel_uid) = ?').get(cleanUid);
      if (!existing && /^ASPNL\d{6,}$/.test(cleanUid)) {
        const nowIso = new Date().toISOString();
        const ins = db
          .prepare(`
            INSERT INTO panels (panel_uid, user_id, panel_name, street_address, city, latitude, longitude, link_address_32bit, status, wifi_ssid, firmware_version, last_seen_at, offline_since, created_at)
            VALUES (?, NULL, ?, 'Factory Provisioned', 'Lahore', 31.4697, 74.4111, NULL, 'Offline', 'Alert Shephard', 'v3.0-RF', ?, ?, ?)
          `)
          .run(cleanUid, `Alert Shepherd (${cleanUid})`, nowIso, nowIso, nowIso);
        existing = db.prepare('SELECT * FROM panels WHERE id = ?').get(ins.lastInsertRowid);
      }
      if (!existing) {
        return sendJson(res, 404, {
          error: `Panel "${cleanUid}" is not a registered Alert Shepherd hardware panel.`,
          notFound: true,
        });
      }
      if (existing.user_id && existing.status !== 'Deleted') {
        const isOwnPanel =
          (userId && Number(existing.user_id) === Number(userId)) ||
          Boolean(userId && db.prepare('SELECT id FROM panel_members WHERE panel_id = ? AND user_id = ?').get(existing.id, Number(userId)));
        if (isOwnPanel) {
          return sendJson(res, 409, {
            error: `Panel "${cleanUid}" is already added to your account.`,
            alreadyAdded: true,
            alreadyRegistered: true,
          });
        }
        return sendJson(res, 409, {
          error: `Panel "${cleanUid}" is already linked to another homeowner account. Ask the Primary Owner to add your email under Users & Access.`,
          alreadyRegistered: true,
        });
      }

      // Strictly require physical hardware panel to be actively connected (WebSocket or recent HTTPS heartbeat/event)
      const hardwareOnline = wsBridge ? wsBridge.isPanelConnected(existing.id) : false;
      if (!hardwareOnline) {
        if (existing.status !== 'Offline') {
          const nowIso = new Date().toISOString();
          db.prepare("UPDATE panels SET status = 'Offline', offline_since = COALESCE(offline_since, ?) WHERE id = ?").run(nowIso, existing.id);
        }
        return sendJson(res, 200, {
          ok: true,
          panelUid: cleanUid,
          online: false,
          hardwareConnected: false,
          status: 'Offline',
        });
      }

      if (existing.status === 'Offline') {
        db.prepare("UPDATE panels SET status = 'Working', offline_since = NULL, last_seen_at = ? WHERE id = ?").run(
          new Date().toISOString(),
          existing.id
        );
      }
      return sendJson(res, 200, {
        ok: true,
        panelUid: cleanUid,
        online: true,
        hardwareConnected: true,
        status: 'Working',
      });
    }

    // Link or Replace Panel (FD-10..FD-14, US-10..14) — Strictly requires real hardware connection
    if (pathname === '/api/panels/link' && method === 'POST') {
      const {
        userId = 2,
        panelUid,
        panelName,
        streetAddress = '',
        manualAddress = '',
        city = 'Lahore',
        latitude = 31.4697,
        longitude = 74.4111,
        replacePanelId = null,
        copyLayout = false,
      } = await parseBody(req);

      const cleanUid = String(panelUid || '').trim().toUpperCase();
      if (!cleanUid || !/^(ASPNL\d{6,}|(?:AS|PNL)-[A-Z0-9-]+|0X[0-9A-F]{2,8})$/.test(cleanUid)) {
        return sendJson(res, 400, { error: 'Invalid Panel ID format. Expected format: ASPNL000000' });
      }

      let panel = db.prepare('SELECT * FROM panels WHERE UPPER(panel_uid) = ?').get(cleanUid);
      if (!panel) {
        return sendJson(res, 404, {
          error: `Panel "${cleanUid}" has not connected to the server yet. Power on the hardware panel first.`,
          notFound: true,
        });
      }
      if (panel.user_id && panel.status !== 'Deleted') {
        const isOwnPanel =
          Number(panel.user_id) === Number(userId) ||
          Boolean(db.prepare('SELECT id FROM panel_members WHERE panel_id = ? AND user_id = ?').get(panel.id, Number(userId)));
        if (isOwnPanel) {
          return sendJson(res, 409, {
            error: `Panel ${cleanUid} is already added to your account.`,
            alreadyAdded: true,
            alreadyRegistered: true,
          });
        }
        return sendJson(res, 409, {
          error: `Panel ${cleanUid} is already registered to another homeowner account.`,
          alreadyRegistered: true,
        });
      }
      const hardwareOnline = wsBridge ? wsBridge.isPanelConnected(panel.id) : false;
      if (!hardwareOnline || panel.status === 'Offline') {
        return sendJson(res, 400, {
          error: `Panel ${cleanUid} is currently offline (hardware not connected to server). Connect the panel to Wi-Fi before pairing.`,
          offline: true,
        });
      }

      const linkAddress32Bit = panel.main_address || generate32BitLinkAddress();
      const now = new Date().toISOString();
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
      const pNameCheck = validateCleanLabel(panelName || (user && user.location_name) || 'My Home', {
        label: 'Panel Name',
        minLen: 2,
        maxLen: 30,
        required: true,
      });
      if (!pNameCheck.ok) return sendJson(res, 400, { error: pNameCheck.error });
      const pStreetCheck = validateCleanLabel(streetAddress || (user && user.street_address) || '', {
        label: 'Street Address',
        minLen: 2,
        maxLen: 120,
        required: false,
      });
      if (!pStreetCheck.ok) return sendJson(res, 400, { error: pStreetCheck.error });
      const pManualCheck = validateCleanLabel(manualAddress || '', {
        label: 'Manual Address',
        minLen: 2,
        maxLen: 120,
        required: false,
      });
      if (!pManualCheck.ok) return sendJson(res, 400, { error: pManualCheck.error });
      const pCityCheck = validateCleanLabel(city || (user && user.city) || 'Lahore', {
        label: 'City',
        minLen: 2,
        maxLen: 40,
        required: true,
      });
      if (!pCityCheck.ok) return sendJson(res, 400, { error: pCityCheck.error });

      const finalName = pNameCheck.value;
      const finalStreet = pStreetCheck.value;
      const finalManual = pManualCheck.value;
      const finalCity = pCityCheck.value;

      db.prepare(`
        UPDATE panels
        SET user_id = ?, panel_name = ?, street_address = ?, manual_address = ?, city = ?, latitude = ?, longitude = ?, link_address_32bit = ?, status = 'Working', last_seen_at = ?
        WHERE id = ?
      `).run(Number(userId), finalName, finalStreet, finalManual, finalCity, Number(latitude), Number(longitude), linkAddress32Bit, now, panel.id);
      panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panel.id);

      // Register the linking user as the Primary Owner of this panel in panel_members
      if (user && user.email) {
        db.prepare("DELETE FROM panel_members WHERE panel_id = ? AND access_role = 'primary'").run(panel.id);
        db.prepare(`
          INSERT OR REPLACE INTO panel_members (panel_id, user_id, member_email, member_name, member_phone, access_role, added_by_user_id, created_at)
          VALUES (?, ?, ?, ?, ?, 'primary', ?, ?)
        `).run(
          panel.id,
          user.id,
          String(user.email).trim().toLowerCase(),
          user.full_name || 'Primary Owner',
          user.primary_phone || '',
          user.id,
          now
        );
      }

      // Ensure user account status is Active & sync address/city to customer record for Admin Console (US-ADM-17)
      db.prepare(`
        UPDATE users
        SET account_status = 'Active',
            location_name = CASE WHEN location_name = '' OR location_name IS NULL THEN ? ELSE location_name END,
            street_address = ?,
            city = ?,
            latitude = ?,
            longitude = ?,
            updated_at = ?
        WHERE id = ?
      `).run(finalName, finalStreet, finalCity, Number(latitude), Number(longitude), now, Number(userId));

      // M-22: Copy floors & sensor room labels from replaced panel if requested
      if (replacePanelId && copyLayout) {
        const oldFloors = db.prepare('SELECT * FROM floors WHERE panel_id = ? ORDER BY sort_order ASC').all(Number(replacePanelId));
        for (const ofl of oldFloors) {
          const insFl = db.prepare('INSERT OR IGNORE INTO floors (panel_id, floor_name, sort_order) VALUES (?, ?, ?)').run(
            panel.id,
            ofl.floor_name,
            ofl.sort_order
          );
          const newFloorId = insFl.lastInsertRowid || db.prepare('SELECT id FROM floors WHERE panel_id = ? AND floor_name = ?').get(panel.id, ofl.floor_name)?.id;
          const oldSensors = db.prepare('SELECT * FROM sensors WHERE panel_id = ? AND floor_id = ?').all(Number(replacePanelId), ofl.id);
          for (const os of oldSensors) {
            db.prepare(`
              INSERT OR IGNORE INTO sensors (panel_id, floor_id, hex_address, room_name, device_type, status, battery_voltage, battery_percent, last_test_result, last_updated_at)
              VALUES (?, ?, ?, ?, ?, 'Online', ?, ?, 'Passed', ?)
            `).run(panel.id, newFloorId, os.hex_address, os.room_name, os.device_type || 'smoke', os.battery_voltage, os.battery_percent, now);
          }
        }
      }
      // Do NOT auto-seed fake floors; floors are created only when the user actually adds or assigns one!
      unlinkedPanelAnnouncedAt.delete(panel.id);
      panelRemovedSuppressUntil.delete(panel.id);

      writeHistoryEvent({
        panelId: panel.id,
        userId: Number(userId),
        eventType: 'account',
        title: `Panel Paired (${finalName} • ${finalCity})`,
        locationText: `${cleanUid} • ${finalStreet}`,
      });

      writeAuditLog({
        actorName: user ? user.full_name : 'Homeowner',
        actorRole: 'Homeowner',
        actionType: 'PANEL_LINKED',
        panelUid: cleanUid,
        details: `Linked panel ${cleanUid} (${finalName}, ${finalCity}) with 32-bit link address ${linkAddress32Bit}.`,
      });
      createAdminNotification({
        category: 'system',
        title: `New Panel Linked — ${finalName} (${cleanUid})`,
        body: `${user ? user.full_name : 'Homeowner'} linked panel ${cleanUid} in ${finalCity}.`,
        panelId: panel.id,
        targetScreen: 'W-13',
      });

      broadcastUpdate('panel_linked', { panelId: panel.id });
      return sendJson(res, 200, {
        ok: true,
        panel,
        linkAddress32Bit,
        bootstrap: getHomeownerBootstrap(Number(userId), panel.id),
      });
    }

    // Factory Reset Panel (FD-18 / US-18 / Manual #6 & #12)
    if (pathname.match(/^\/api\/panels\/\d+\/factory-reset$/) && method === 'POST') {
      const panelId = Number(pathname.split('/')[3]);
      const { userId = 2 } = await parseBody(req);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });

      const callerRole = getUserRoleForPanel(panelId, userId);
      if (callerRole !== 'primary' && Number(panel.user_id) !== Number(userId)) {
        return sendJson(res, 403, { error: 'Only the Primary Owner can factory reset this panel.' });
      }

      const actorUser = db.prepare('SELECT full_name FROM users WHERE id = ?').get(Number(userId));
      const actorName = actorUser ? actorUser.full_name : 'Primary Owner';
      const oldName = panel.panel_name;

      // Reset all sensors, floors, and panel name/address data cleanly
      db.prepare('DELETE FROM sensors WHERE panel_id = ?').run(panelId);
      db.prepare('DELETE FROM floors WHERE panel_id = ?').run(panelId);
      db.prepare(
        "UPDATE panels SET panel_name = ?, street_address = '', manual_address = '', status = CASE WHEN status = 'In Alarm' THEN 'Working' ELSE status END WHERE id = ?"
      ).run(`Alert Shepherd (${panel.panel_uid})`, panelId);

      // Queue hardware FACTORY_RESET_PANEL so ESP32 clears its NVM paired sensor allowlist & unpairs all RF sensors (Manual #12)
      activeSilenceUntil.delete(panel.id);
      enqueuePanelCommand(panel.id, 'FACTORY_RESET_PANEL', { priority: true, clearAll: true });
      if (wsBridge) {
        wsBridge.sendCommandToPanel(panel.id, {
          cmd: 'FACTORY_RESET_PANEL',
          panel_id: panel.panel_uid,
          timestamp: Math.floor(Date.now() / 1000),
        });
      }

      writeHistoryEvent({
        panelId: panel.id,
        userId: Number(userId),
        eventType: 'account',
        title: `Panel Factory Reset (${oldName})`,
        locationText: `${panel.panel_uid} • All paired devices, floors & panel details reset`,
        outcomeText: 'Factory Reset',
      });

      writeAuditLog({
        actorName,
        actorRole: 'Homeowner',
        actionType: 'PANEL_FACTORY_RESET',
        panelUid: panel.panel_uid,
        details: `${actorName} executed Factory Reset on ${panel.panel_uid} (${oldName}); sensors, floors, panel details & hardware RF pairings cleared.`,
      });

      createAdminNotification({
        category: 'system',
        title: `Panel Factory Reset — ${oldName} (${panel.panel_uid})`,
        body: `${actorName} reset all sensors, floors, and hardware pairings on ${panel.panel_uid}.`,
        panelId: panel.id,
        targetScreen: 'W-13',
      });
      createNotificationsForPanelMembers(panel.id, {
        panelUid: panel.panel_uid,
        eventType: 'account',
        title: `Panel Factory Reset — ${oldName}`,
        body: `${actorName} reset all sensors, floors, and panel data on ${panel.panel_uid}.`,
        tone: 'warning',
        targetScreen: 'FD-15',
        meta: { panelId: panel.id, panelUid: panel.panel_uid },
      });

      notifyPanelPrimaryOwner({
        panelId: panel.id,
        actorUserId: Number(userId),
        actionTitle: 'Panel Factory Reset Executed',
        targetDetails: `All paired sensors, floors & panel data on ${oldName} (${panel.panel_uid}) were reset`,
      });

      broadcastUpdate('panel_factory_reset', { panelId });
      return sendJson(res, 200, getHomeownerBootstrap(Number(userId), panelId));
    }

    // Rename, Update Details or Remove Panel (FD-14 / FD-17 / FD-18)
    if (pathname.startsWith('/api/panels/') && !pathname.includes('/members') && (method === 'PUT' || method === 'DELETE')) {
      const parts = pathname.split('/').filter(Boolean);
      const panelId = Number(parts[2]);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });

      if (method === 'PUT' && parts.length === 3) {
        const { panelName, streetAddress, manualAddress, city, latitude, longitude, userId = 2 } = await parseBody(req);
        const callerRole = getUserRoleForPanel(panelId, userId);
        if (callerRole !== 'primary' && Number(panel.user_id) !== Number(userId)) {
          return sendJson(res, 403, { error: 'Only the Primary Owner can update panel settings.' });
        }
        const nameCheck = validateCleanLabel(panelName, { label: 'Panel Name', minLen: 2, maxLen: 30, required: true });
        if (!nameCheck.ok) return sendJson(res, 400, { error: nameCheck.error });
        const streetCheck = validateCleanLabel(streetAddress ?? '', { label: 'Street Address', minLen: 2, maxLen: 120, required: false });
        if (!streetCheck.ok) return sendJson(res, 400, { error: streetCheck.error });
        const manualCheck = validateCleanLabel(manualAddress ?? '', { label: 'Manual Address', minLen: 2, maxLen: 120, required: false });
        if (!manualCheck.ok) return sendJson(res, 400, { error: manualCheck.error });
        const cityCheck = validateCleanLabel(city || panel.city || 'Lahore', { label: 'City', minLen: 2, maxLen: 40, required: true });
        if (!cityCheck.ok) return sendJson(res, 400, { error: cityCheck.error });

        db.prepare(`
          UPDATE panels
          SET panel_name = ?,
              street_address = ?,
              manual_address = ?,
              city = ?,
              latitude = COALESCE(?, latitude),
              longitude = COALESCE(?, longitude)
          WHERE id = ?
        `).run(
          nameCheck.value,
          streetAddress !== undefined ? streetCheck.value : panel.street_address,
          manualAddress !== undefined ? manualCheck.value : (panel.manual_address || ''),
          cityCheck.value,
          latitude !== undefined ? Number(latitude) : null,
          longitude !== undefined ? Number(longitude) : null,
          panelId
        );
        notifyPanelPrimaryOwner({
          panelId,
          actorUserId: Number(userId),
          actionTitle: 'Panel Settings Updated',
          targetDetails: `Name: ${nameCheck.value} • City: ${cityCheck.value}${streetCheck.value ? ' • Address: ' + streetCheck.value : ''}`,
        });
        broadcastUpdate('panel_updated', { panelId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), panelId));
      }

      if (method === 'DELETE' && parts.length === 3) {
        const { userId = 2 } = await parseBody(req);
        const callerRole = getUserRoleForPanel(panelId, userId);
        if (callerRole !== 'primary' && Number(panel.user_id) !== Number(userId)) {
          return sendJson(res, 403, { error: 'Only the Primary Owner can remove this panel.' });
        }

        const now = new Date().toISOString();
        const actorUser = db.prepare('SELECT full_name, email, primary_phone FROM users WHERE id = ?').get(Number(userId));
        const ownerUser = panel.user_id ? db.prepare('SELECT full_name, email, primary_phone FROM users WHERE id = ?').get(panel.user_id) : actorUser;
        const sensorCnt = db.prepare('SELECT COUNT(*) AS cnt FROM sensors WHERE panel_id = ?').get(panelId).cnt;
        const floorCnt = db.prepare('SELECT COUNT(*) AS cnt FROM floors WHERE panel_id = ?').get(panelId).cnt;

        // Notify any Guest members that the Primary Owner removed this panel (UA-058)
        const existingMemberIds = getPanelMemberUserIds(panelId).filter((uid) => Number(uid) !== Number(userId));
        for (const memberUid of existingMemberIds) {
          createUserNotification({
            userId: memberUid,
            panelId: null,
            panelUid: panel.panel_uid,
            eventType: 'account',
            title: `Panel Removed — ${panel.panel_name}`,
            body: `${actorUser ? actorUser.full_name : 'Primary Owner'} removed panel ${panel.panel_uid} at ${formatPKT(now)}.`,
            tone: 'warning',
            targetScreen: 'FD-15',
          });
          if (wsBridge) {
            wsBridge.pushToUserApps(memberUid, {
              event: 'PANEL_ACCESS_REMOVED',
              panel_id: panel.panel_uid,
              panel_db_id: panel.id,
              panel_name: panel.panel_name,
            });
          }
        }

        // Save snapshot in deleted_panels so Admin Panels Directory "Deleted" tab displays it (AD-057)
        db.prepare(`
          INSERT INTO deleted_panels (panel_id, panel_uid, panel_name, owner_user_id, owner_name, owner_email, owner_phone, city, street_address, main_address, sensor_count, floor_count, deleted_by_name, deleted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          panel.id,
          panel.panel_uid,
          panel.panel_name || panel.panel_uid,
          panel.user_id || Number(userId),
          ownerUser ? ownerUser.full_name : 'Homeowner',
          ownerUser ? ownerUser.email : '',
          ownerUser ? ownerUser.primary_phone : '',
          panel.city || 'Lahore',
          panel.street_address || '',
          panel.main_address || '',
          sensorCnt,
          floorCnt,
          actorUser ? actorUser.full_name : 'Primary Owner',
          now
        );

        // US-PNL-08: Unlink from user app & clear membership/sensors/floors; Admin keeps historical audit & incident records
        db.prepare('DELETE FROM panel_members WHERE panel_id = ?').run(panelId);
        db.prepare('DELETE FROM sensors WHERE panel_id = ?').run(panelId);
        db.prepare('DELETE FROM floors WHERE panel_id = ?').run(panelId);
        db.prepare("UPDATE panels SET user_id = NULL, link_address_32bit = NULL, status = CASE WHEN status = 'In Alarm' THEN 'Working' ELSE status END WHERE id = ?").run(panelId);
        activePairingWindows.delete(panelId);
        activeSilenceUntil.delete(panelId);
        // Queue hardware reset so ESP32 also unpairs sensors when/if online
        enqueuePanelCommand(panelId, 'FACTORY_RESET_PANEL', { priority: true, clearAll: true });
        if (wsBridge) {
          wsBridge.sendCommandToPanel(panelId, {
            cmd: 'FACTORY_RESET_PANEL',
            panel_id: panel.panel_uid,
            timestamp: Math.floor(Date.now() / 1000),
          });
        }
        unlinkedPanelAnnouncedAt.delete(panelId);
        // Suppress immediate re-notification banner for 2 minutes after user intentionally removes this panel
        panelRemovedSuppressUntil.set(panelId, Date.now() + 120000);

        writeAuditLog({
          actorName: actorUser ? actorUser.full_name : 'Homeowner',
          actorRole: 'Homeowner',
          actionType: 'PANEL_UNLINKED',
          panelUid: panel.panel_uid,
          details: `${actorUser ? actorUser.full_name : 'Homeowner'} removed panel ${panel.panel_uid} (${panel.panel_name}); membership, sensors & floors cleared. Historical records preserved for Admin.`,
        });
        createAdminNotification({
          category: 'system',
          title: `Panel Removed — ${panel.panel_name} (${panel.panel_uid})`,
          body: `${actorUser ? actorUser.full_name : 'Primary Owner'} removed panel ${panel.panel_uid} (${sensorCnt} sensor(s)).`,
          panelId: panel.id,
          targetScreen: 'W-12',
        });

        broadcastUpdate('panel_removed', { panelId, panelUid: panel.panel_uid });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId)));
      }
    }

    // 3rd QR Pairing URL & Firmware WebSocket / HTTPS Info (GET /pair/:panelUid & /api/panels/:uid/pairing-info)
    if ((pathname.startsWith('/pair/') || pathname.match(/^\/api\/panels\/[^/]+\/pairing-info$/)) && method === 'GET') {
      const uid = pathname.startsWith('/pair/')
        ? decodeURIComponent(pathname.slice('/pair/'.length)).trim().toUpperCase()
        : decodeURIComponent(pathname.split('/')[3]).trim().toUpperCase();
      let panel = db.prepare('SELECT * FROM panels WHERE UPPER(panel_uid) = ?').get(uid);
      if (!panel && /^ASPNL\d{6,}$/.test(uid)) {
        const nowIso = new Date().toISOString();
        const ins = db
          .prepare(`
            INSERT INTO panels (panel_uid, user_id, panel_name, street_address, city, latitude, longitude, link_address_32bit, status, wifi_ssid, firmware_version, last_seen_at, created_at)
            VALUES (?, NULL, ?, 'Factory Provisioned', 'Lahore', 31.4697, 74.4111, NULL, 'Working', 'Alert Shephard', 'v2.5.0-RF', ?, ?)
          `)
          .run(uid, `Alert Shepherd (${uid})`, nowIso, nowIso);
        panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(ins.lastInsertRowid);
      }
      if (!panel) return sendJson(res, 404, { error: `Panel "${uid}" not found in hardware registry.` });
      const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
      const isHttps = forwardedProto === 'https' || /^https:\/\//i.test(process.env.PUBLIC_BASE_URL || '');
      const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
      const httpBase = (process.env.PUBLIC_BASE_URL || `${isHttps ? 'https' : 'http'}://${host}`).replace(/\/+$/, '');
      const wsBase = httpBase.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
      return sendJson(res, 200, {
        ok: true,
        panel_id: panel.panel_uid,
        panel_name: panel.panel_name,
        status: panel.status,
        ws_panel_url: `${wsBase}/ws?role=panel&panel_id=${encodeURIComponent(panel.panel_uid)}`,
        https_firmware_event_url: `${httpBase}/api/firmware/event`,
        pairing_qr_url: `${httpBase}/pair/${encodeURIComponent(panel.panel_uid)}`,
        qr_step3_payload: `${httpBase}/pair/${encodeURIComponent(panel.panel_uid)}`,
        ws_connected: wsBridge ? wsBridge.isPanelConnected(panel.id) : false,
      });
    }

    // HTTPS REST Firmware Event Bridge (Alternative to WebSocket for ESP32 HTTPS POST)
    // Allows panel firmware to POST events (SENSOR_PAIRED, ALARM_TRIGGERED, PAIRING_MODE_ACTIVE, PAIRING_TIMEOUT, HEARTBEAT)
    // to https://<domain>/api/firmware/event with { "panel_id": "ASPNL000000", "event": "SENSOR_PAIRED", "sensor_address": "0x01" }
    if (pathname === '/api/firmware/event' && method === 'POST') {
      const body = await parseBody(req);
      const cleanUid = String(body.panel_id || body.panelUid || '').trim().toUpperCase();
      const rawEv = String(body.event || 'HEARTBEAT').toUpperCase();
      const logBits = [`Panel: ${cleanUid || 'UNKNOWN'}`];
      if (body.main_address) logBits.push(`Main: ${body.main_address}`);
      if (body.sensor_address) logBits.push(`Sensor: ${body.sensor_address}`);
      if (body.battery_voltage !== undefined && body.battery_voltage !== null) {
        const normV = normalizeBatteryVoltage(body.battery_voltage);
        logBits.push(`Batt: ${normV.toFixed(2)}V (${voltageToPercentage(normV)}%)`);
      }
      if (body.siren_active !== undefined) logBits.push(`Siren: ${body.siren_active ? 'ON' : 'OFF'}`);
      const evIcon =
        rawEv === 'ALARM_TRIGGERED'
          ? '🔥'
          : rawEv === 'SENSOR_PAIRED'
          ? '✅'
          : rawEv === 'PAIRING_MODE_ACTIVE'
          ? '📡'
          : rawEv === 'SIREN_SILENCED'
          ? '🔕'
          : rawEv === 'SELF_TEST_RESULT'
          ? '🧪'
          : '❤️';
      console.log(`[${formatPKT(new Date().toISOString())}] ${evIcon} ${rawEv} | ${logBits.join(' | ')}`);
      if (!cleanUid) {
        return sendJson(res, 400, { error: 'panel_id is required (e.g. ASPNL000000)' });
      }
      let panel = db.prepare('SELECT * FROM panels WHERE UPPER(panel_uid) = ?').get(cleanUid);
      if (!panel && /^ASPNL\d{6,}$/.test(cleanUid)) {
        const nowIso = new Date().toISOString();
        const ins = db
          .prepare(`
            INSERT INTO panels (panel_uid, user_id, panel_name, street_address, city, latitude, longitude, link_address_32bit, status, wifi_ssid, firmware_version, last_seen_at, created_at)
            VALUES (?, NULL, ?, 'Factory Provisioned', 'Lahore', 31.4697, 74.4111, NULL, 'Working', 'Alert Shephard', 'v2.5.0-RF', ?, ?)
          `)
          .run(cleanUid, `Panel ${cleanUid}`, nowIso, nowIso);
        panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(ins.lastInsertRowid);
      }
      if (!panel) {
        return sendJson(res, 404, { error: `Panel "${cleanUid}" not found in hardware registry.` });
      }

      const nowIso = new Date().toISOString();
      if (wsBridge) {
        wsBridge.markPanelHttpSeen(panel.id);
      }
      const mainAddr =
        body.main_address !== undefined && body.main_address !== null && String(body.main_address).trim()
          ? String(body.main_address).trim()
          : null;
      if (mainAddr) {
        db.prepare(
          "UPDATE panels SET status = CASE WHEN status = 'Offline' THEN 'Working' ELSE status END, main_address = ?, link_address_32bit = COALESCE(link_address_32bit, ?), offline_since = NULL, last_seen_at = ? WHERE id = ?"
        ).run(mainAddr, mainAddr, nowIso, panel.id);
        panel.main_address = mainAddr;
      } else {
        db.prepare(
          "UPDATE panels SET status = CASE WHEN status = 'Offline' THEN 'Working' ELSE status END, offline_since = NULL, last_seen_at = ? WHERE id = ?"
        ).run(nowIso, panel.id);
      }

      const ev = String(body.event || 'HEARTBEAT').toUpperCase();
      const wasOffline = panel.status === 'Offline';
      const pairingActive = activePairingWindows.has(panel.id) && activePairingWindows.get(panel.id) > Date.now();
      const silenceActiveNow = (activeSilenceUntil.get(panel.id) || 0) > Date.now();
      const queuedCmdObj = peekPanelCommand(panel.id);
      const nextCmd = silenceActiveNow
        ? 'SILENCE_SIREN'
        : (queuedCmdObj ? String(queuedCmdObj.cmd || 'NORMAL_MODE') : 'NORMAL_MODE');
      const nextCmdSensorAddress = !silenceActiveNow && queuedCmdObj && queuedCmdObj.sensor_address
        ? String(queuedCmdObj.sensor_address)
        : '';
      const activeSensorsCsv = getPanelActiveSensorsCsv(panel.id);

      // Broadcast real-time discovery notification ONLY when an UNLINKED hardware panel first boots/connects
      // or explicitly enters PAIRING_MODE_ACTIVE (prevents spamming every 15s and respects manual removal)
      if (!panel.user_id && wsBridge) {
        const suppressed = (panelRemovedSuppressUntil.get(panel.id) || 0) > Date.now();
        const lastAnnounced = unlinkedPanelAnnouncedAt.get(panel.id) || 0;
        const shouldAnnounce =
          !suppressed && (ev === 'PAIRING_MODE_ACTIVE' || wasOffline || lastAnnounced === 0);
        if (shouldAnnounce) {
          unlinkedPanelAnnouncedAt.set(panel.id, Date.now());
          wsBridge.pushToAllAppSockets({
            event: 'UNLINKED_PANEL_DETECTED',
            panel_id: panel.panel_uid,
            panel_db_id: panel.id,
            panel_name: panel.panel_name,
            main_address: panel.main_address || mainAddr || '0x01',
            source_event: ev,
            timestamp: Math.floor(Date.now() / 1000),
          });
          sendPushToAllUsers({
            title: `🟢 Panel ${panel.panel_uid} Ready to Pair`,
            body: `Hardware panel ${panel.panel_uid} is powered ON. Tap to add it to your account.`,
            channelId: 'panel-status',
            data: { targetScreen: 'FD-14', detectedPanelUid: panel.panel_uid },
          }).catch(() => {});
        }
      } else if (wasOffline && panel.user_id && wsBridge) {
        createNotificationsForPanelMembers(panel.id, {
          panelUid: panel.panel_uid,
          eventType: 'panel_online',
          title: `🟢 Panel Back Online — ${panel.panel_name}`,
          body: `${panel.panel_uid} reconnected to Wi-Fi and monitoring is active.`,
          tone: 'safe',
          targetScreen: 'FD-15',
          meta: { panelId: panel.id, panelUid: panel.panel_uid },
        });
        createAdminNotification({
          category: 'offline_alert',
          title: `Panel Back Online — ${panel.panel_name} (${panel.panel_uid})`,
          body: `${panel.panel_uid} reconnected to Wi-Fi.`,
          panelId: panel.id,
          targetScreen: 'W-13',
        });
        wsBridge.pushToPanelMembers(panel.id, {
          event: 'PANEL_ONLINE',
          panel_id: panel.panel_uid,
          panel_db_id: panel.id,
          panel_name: panel.panel_name,
        });
        sendPushToPanelMembers(panel.id, {
          title: `🟢 Panel Back Online — ${panel.panel_name}`,
          body: `${panel.panel_uid} reconnected to Wi-Fi and monitoring is active.`,
          channelId: 'panel-status',
          data: { targetScreen: 'FD-15', panelUid: panel.panel_uid },
        }).catch(() => {});
        // Send Panel Back Online email to Primary Owner and linked panel members
        {
          const ownerR = db.prepare('SELECT email, full_name FROM users WHERE id = ?').get(panel.user_id);
          const memR = db.prepare('SELECT member_email, member_name FROM panel_members WHERE panel_id = ?').all(panel.id);
          const recMap = new Map();
          if (ownerR && ownerR.email) recMap.set(ownerR.email.toLowerCase(), ownerR.full_name || 'Homeowner');
          for (const mr of memR) {
            if (mr.member_email && !recMap.has(mr.member_email.toLowerCase())) {
              recMap.set(mr.member_email.toLowerCase(), mr.member_name || 'Family Member');
            }
          }
          for (const [em, rName] of recMap.entries()) {
            sendPanelStatusEmail({
              to: em,
              recipientName: rName,
              panelUid: panel.panel_uid,
              panelName: panel.panel_name,
              city: panel.city || 'Lahore',
              isOnline: true,
              timestampPkt: formatPKT(nowIso),
            }).catch(() => {});
          }
        }
        broadcastUpdate('panel_online', { panelId: panel.id, panelUid: panel.panel_uid });
      }

      if (ev === 'SENSOR_PAIRED' && wsBridge) {
        const result = wsBridge.handleSensorPairedEvent(panel, body);
        activePairingWindows.delete(panel.id);
        clearPanelCommandsOfType(panel.id, ['ENTER_PAIRING_MODE', 'EXIT_PAIRING_MODE']);
        if (!result.ok) {
          if (result.rejected) {
            lastPairRejectedAt.set(panel.id, Date.now());
            return sendJson(res, 200, {
              ok: false,
              rejected: true,
              reason: result.reason,
              error: result.error,
              pending_cmd: result.unpair_address ? 'UNPAIR_SENSOR' : 'EXIT_PAIRING_MODE',
              sensor_address: result.unpair_address || '',
              active_sensors: getPanelActiveSensorsCsv(panel.id),
            });
          }
          return sendJson(res, 400, result);
        }
        return sendJson(res, 200, {
          ok: true,
          ...result.eventPayload,
          pending_cmd: 'EXIT_PAIRING_MODE',
          active_sensors: getPanelActiveSensorsCsv(panel.id),
        });
      }
      if (ev === 'SENSOR_PAIR_REJECTED' && wsBridge) {
        activePairingWindows.delete(panel.id);
        clearPanelCommandsOfType(panel.id, ['ENTER_PAIRING_MODE', 'EXIT_PAIRING_MODE']);
        lastPairRejectedAt.set(panel.id, Date.now());
        wsBridge.confirmPanelListening(panel.id, false);
        const reason = String(body.reason || 'ALREADY_PAIRED_OTHER_PANEL').toUpperCase();
        const prevMainHex = String(body.previous_main_address || '').trim().replace(/^0x/i, '').toUpperCase().padStart(2, '0');
        const prevDevHex = String(body.previous_address || body.sensor_address || '').trim().replace(/^0x/i, '').toUpperCase().padStart(2, '0');
        let message = 'This sensor is already paired and cannot be added again.';
        if (reason === 'ALREADY_PAIRED_THIS_PANEL') {
          message = 'This sensor is already paired to this panel.';
        } else if (/^[0-9A-F]{2}$/.test(prevMainHex) && /^[0-9A-F]{2}$/.test(prevDevHex)) {
          const otherPanel = db.prepare(`
            SELECT p.panel_name, p.panel_uid, s.room_name
            FROM sensors s
            JOIN panels p ON p.id = s.panel_id
            WHERE p.id != ?
              AND p.user_id IS NOT NULL
              AND p.status != 'Deleted'
              AND UPPER(REPLACE(COALESCE(p.main_address, ''), '0x', '')) = ?
              AND UPPER(s.hex_address) = ?
              AND s.room_name IS NOT NULL AND TRIM(s.room_name) != ''
            LIMIT 1
          `).get(panel.id, prevMainHex, prevDevHex);
          if (otherPanel) {
            message = `This sensor is already paired to "${otherPanel.panel_name}" (${otherPanel.panel_uid}). Remove or factory-reset it from that panel first.`;
          } else {
            message = 'This sensor is already paired to another panel. Remove or factory-reset it from that panel first.';
          }
        }
        wsBridge.pushToPanelMembers(panel.id, {
          event: 'SENSOR_PAIR_REJECTED',
          panel_id: panel.panel_uid,
          panel_db_id: panel.id,
          reason,
          message,
          timestamp: Math.floor(Date.now() / 1000),
        });
        console.log(`[${formatPKT(nowIso)}] ⛔ SENSOR_PAIR_REJECTED | Panel: ${panel.panel_uid} | Reason: ${reason}`);
        return sendJson(res, 200, {
          ok: true,
          rejected: true,
          reason,
          message,
          pending_cmd: 'EXIT_PAIRING_MODE',
          active_sensors: activeSensorsCsv,
        });
      }
      if (ev === 'ALARM_TRIGGERED' && wsBridge) {
        // Issue #4: Suppress trailing RF bursts for 15s after a sensor pairing rejection
        const lastRejMs = lastPairRejectedAt.get(panel.id) || 0;
        if (lastRejMs && Date.now() - lastRejMs < 15000) {
          console.log(`[${formatPKT(nowIso)}] 🛡️ ALARM_SUPPRESSED | Post-rejection 15s cooldown on ${panel.panel_uid}`);
          return sendJson(res, 200, {
            ok: true,
            ignored: true,
            reason: 'POST_PAIR_REJECT_COOLDOWN',
            pending_cmd: 'NORMAL_MODE',
            active_sensors: activeSensorsCsv,
          });
        }
        // Issue #5: Never trigger a fire alarm while this panel (or a sibling panel of same homeowner) is in active Pairing Mode
        if (isAnyUserPanelPairing(panel)) {
          console.log(`[${formatPKT(nowIso)}] 🛡️ ALARM_SUPPRESSED | Pairing Mode active on ${panel.panel_uid}`);
          return sendJson(res, 200, {
            ok: true,
            ignored: true,
            reason: 'PAIRING_MODE_ACTIVE',
            pending_cmd: nextCmd,
            active_sensors: activeSensorsCsv,
          });
        }
        const result = wsBridge.handleAlarmTriggeredEvent(panel, body);
        activePairingWindows.delete(panel.id);
        if (result && result.ignored) {
          return sendJson(res, 200, {
            ok: true,
            ignored: true,
            reason: result.reason || 'IGNORED',
            pending_cmd: result.unpair_address ? 'UNPAIR_SENSOR' : nextCmd,
            sensor_address: result.unpair_address || '',
            active_sensors: activeSensorsCsv,
          });
        }
        return sendJson(res, 200, {
          ok: true,
          ...(result.eventPayload || {}),
          pending_cmd: nextCmd,
          active_sensors: activeSensorsCsv,
        });
      }
      if (ev === 'SELF_TEST_RESULT' && wsBridge) {
        clearPanelCommandsOfType(panel.id, ['RUN_SELF_TEST']);
        const rawHex = String(body.sensor_address || '0x01').trim().replace(/^0x/i, '').toUpperCase().padStart(2, '0');
        // Debounce duplicate SELF_TEST_RESULT bursts within 3 seconds (UA-073)
        const testDebounceKey = `${panel.id}:${rawHex}`;
        const lastTestMs = lastSelfTestEventAt.get(testDebounceKey) || 0;
        if (Date.now() - lastTestMs < 3000) {
          return sendJson(res, 200, { ok: true, debounced: true, pending_cmd: 'NORMAL_MODE', active_sensors: activeSensorsCsv });
        }
        lastSelfTestEventAt.set(testDebounceKey, Date.now());
        const hasV = body.battery_voltage !== undefined && body.battery_voltage !== null && !Number.isNaN(Number(body.battery_voltage));
        const volt = hasV ? normalizeBatteryVoltage(body.battery_voltage) : 9.0;
        const pct = voltageToPercentage(volt);
        // Issue #7: Strictly require an actively paired, saved sensor on this panel (never match unpaired physical sensors!)
        let sensorRow = db
          .prepare("SELECT * FROM sensors WHERE panel_id = ? AND UPPER(hex_address) = ? AND room_name IS NOT NULL AND TRIM(room_name) != ''")
          .get(panel.id, rawHex);
        if (!sensorRow) {
          console.log(`[${formatPKT(nowIso)}] 🛡️ SELF_TEST_IGNORED | Unpaired sensor 0x${rawHex} on ${panel.panel_uid}`);
          return sendJson(res, 200, {
            ok: true,
            ignored: true,
            reason: 'UNPAIRED_SENSOR_SELF_TEST',
            pending_cmd: 'UNPAIR_SENSOR',
            sensor_address: `0x${rawHex}`,
            active_sensors: activeSensorsCsv,
          });
        }
        db.prepare(
          "UPDATE sensors SET status = 'Online', battery_voltage = ?, battery_percent = ?, last_test_result = 'Passed', last_updated_at = ? WHERE id = ?"
        ).run(volt, pct, nowIso, sensorRow.id);
        sensorRow = db.prepare('SELECT * FROM sensors WHERE id = ?').get(sensorRow.id);
        const enriched = enrichSensor(sensorRow, panel.panel_uid);
        const testPayload = {
          event: 'SELF_TEST_RESULT',
          panel_id: panel.panel_uid,
          panel_db_id: panel.id,
          panel_name: panel.panel_name,
          sensor_id: sensorRow.id,
          sensor_uid: enriched.sensor_uid,
          sensor_address: `0x${rawHex}`,
          sensor_name: enriched.display_name,
          battery_voltage: volt,
          battery_percent: pct,
          result: 'Passed',
          timestamp: Math.floor(Date.now() / 1000),
        };
        writeHistoryEvent({
          panelId: panel.id,
          userId: panel.user_id,
          eventType: 'self_test',
          title: `Hardware Self-Test Passed (${testPayload.sensor_name})`,
          locationText: `${panel.panel_name} • ${panel.panel_uid} • Addr 0x${rawHex}`,
          outcomeText: `Passed • Battery ${pct}%`,
          durationText: formatPKT(nowIso),
        });
        writeAuditLog({
          actorName: `Panel ${panel.panel_uid} (RF Test)`,
          actorRole: 'System',
          actionType: 'HARDWARE_SELF_TEST_PASSED',
          panelUid: panel.panel_uid,
          details: `Hardware self-test passed on ${panel.panel_uid} sensor 0x${rawHex} (${volt}V / ${pct}%).`,
        });
        if (panel.user_id) {
          wsBridge.pushToPanelMembers(panel.id, testPayload);
        } else {
          wsBridge.pushToAllAppSockets(testPayload);
        }
        broadcastUpdate('self_test_completed', testPayload);
        // If all saved paired sensors on this panel have now passed self-test, immediately instruct ESP32 to exit test_mode (UA-073)
        const remainingPending = db
          .prepare("SELECT COUNT(*) AS cnt FROM sensors WHERE panel_id = ? AND room_name IS NOT NULL AND TRIM(room_name) != '' AND COALESCE(last_test_result, 'Pending') != 'Passed'")
          .get(panel.id).cnt;
        const postTestCmd = remainingPending === 0 ? 'EXIT_TEST_MODE' : 'NORMAL_MODE';
        return sendJson(res, 200, { ok: true, ...testPayload, pending_cmd: postTestCmd, active_sensors: activeSensorsCsv });
      }
      if (ev === 'SIREN_SILENCED' && wsBridge) {
        const wasRemoteSilenceAck = (activeSilenceUntil.get(panel.id) || 0) > Date.now();
        activeSilenceUntil.delete(panel.id);
        clearPanelCommandsOfType(panel.id, ['SILENCE_SIREN']);
        const openInc = db
          .prepare("SELECT * FROM incidents WHERE panel_id = ? AND status != 'Closed' ORDER BY id DESC LIMIT 1")
          .get(panel.id);
        const alreadySilencedInDb = Boolean(openInc && openInc.siren_silenced);
        if (openInc && !alreadySilencedInDb) {
          db.prepare('UPDATE incidents SET siren_silenced = 1, siren_silenced_at = ? WHERE id = ?').run(nowIso, openInc.id);
          db.prepare(`
            INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
            VALUES (?, 'Physical Panel Button', 'siren_silenced', 'Siren silenced / reset pressed on physical Fire Alarm Panel.', 'warning', ?)
          `).run(openInc.id, nowIso);
          writeHistoryEvent({
            panelId: panel.id,
            userId: panel.user_id,
            eventType: 'siren_silenced',
            title: `Siren Silenced on Physical Panel (${openInc.incident_code})`,
            locationText: `${panel.panel_name} • ${panel.panel_uid}`,
            outcomeText: 'Siren Muted',
          });
        }
        db.prepare("UPDATE panels SET status = 'Working', last_seen_at = ? WHERE id = ?").run(nowIso, panel.id);
        db.prepare("UPDATE sensors SET status = 'Online', last_updated_at = ? WHERE panel_id = ? AND status = 'In Alarm'").run(nowIso, panel.id);
        if (!wasRemoteSilenceAck && !alreadySilencedInDb) {
          createAdminNotification({
            category: 'incident',
            title: `Siren Silenced on Physical Panel — ${panel.panel_name}`,
            body: `${openInc ? `Alarm ${openInc.incident_code} on ` : ''}${panel.panel_name} (${panel.panel_uid}) was silenced via Physical Panel Reset Button at ${formatPKT(nowIso)}.`,
            incidentId: openInc ? openInc.id : null,
            panelId: panel.id,
            targetScreen: openInc ? 'W-09' : 'W-13',
          });
        }
        const silencePayload = {
          event: 'SIREN_SILENCED',
          panel_id: panel.panel_uid,
          panel_db_id: panel.id,
          incident_id: openInc ? openInc.id : null,
          siren_active: false,
          timestamp: Math.floor(Date.now() / 1000),
        };
        wsBridge.pushToPanelMembers(panel.id, silencePayload);
        broadcastUpdate('siren_silenced', silencePayload);
        return sendJson(res, 200, { ok: true, ...silencePayload, pending_cmd: 'NORMAL_MODE', active_sensors: activeSensorsCsv });
      }
      if (ev === 'PAIRING_MODE_ACTIVE' && wsBridge) {
        wsBridge.confirmPanelListening(panel.id, true);
        clearPanelCommandsOfType(panel.id, ['ENTER_PAIRING_MODE']);
        const pairActivePayload = {
          event: 'PAIRING_MODE_ACTIVE',
          panel_id: panel.panel_uid,
          panel_db_id: panel.id,
          panel_name: panel.panel_name,
          is_unlinked_panel: !panel.user_id,
          expires_in: Number(body.expires_in || 60),
        };
        if (panel.user_id) {
          wsBridge.pushToPanelMembers(panel.id, pairActivePayload);
        } else {
          wsBridge.pushToAllAppSockets(pairActivePayload);
        }
      }
      if (ev === 'PAIRING_TIMEOUT' && wsBridge) {
        activePairingWindows.delete(panel.id);
        clearPanelCommandsOfType(panel.id, ['ENTER_PAIRING_MODE', 'EXIT_PAIRING_MODE']);
        wsBridge.confirmPanelListening(panel.id, false);
        wsBridge.pushToPanelMembers(panel.id, {
          event: 'PAIRING_TIMEOUT',
          panel_id: panel.panel_uid,
          panel_db_id: panel.id,
        });
      }

      // Consume delivered one-shot commands from FIFO queue (keep SILENCE_SIREN active via activeSilenceUntil until ESP32 confirms SIREN_SILENCED!)
      let blockedSensorsCsv = '';
      if (nextCmd === 'ENTER_PAIRING_MODE') {
        blockedSensorsCsv = getForeignBlockedSensorsCsv(panel.id);
      }
      if (silenceActiveNow) {
        console.log(`[${formatPKT(nowIso)}] 📤 CMD_DELIVERED | SILENCE_SIREN (persistent until ACK) -> Panel: ${panel.panel_uid}`);
      } else if (
        nextCmd === 'ENTER_PAIRING_MODE' ||
        nextCmd === 'EXIT_PAIRING_MODE' ||
        nextCmd === 'SILENCE_SIREN' ||
        nextCmd === 'RUN_SELF_TEST' ||
        nextCmd === 'EXIT_TEST_MODE' ||
        nextCmd === 'FACTORY_RESET_PANEL' ||
        nextCmd === 'UNPAIR_SENSOR'
      ) {
        shiftPanelCommand(panel.id);
        console.log(`[${formatPKT(nowIso)}] 📤 CMD_DELIVERED | ${nextCmd}${nextCmdSensorAddress ? ` (${nextCmdSensorAddress})` : ''} -> Panel: ${panel.panel_uid}`);
      }

      broadcastUpdate('panel_heartbeat', { panelId: panel.id, panelUid: panel.panel_uid, status: 'Working' });
      const respObj = {
        ok: true,
        panel_id: panel.panel_uid,
        status: 'Working',
        pairing_mode_requested: pairingActive,
        pending_cmd: nextCmd,
        active_sensors: activeSensorsCsv,
        server_time: Math.floor(Date.now() / 1000),
      };
      if (nextCmd === 'ENTER_PAIRING_MODE' && blockedSensorsCsv) {
        respObj.blocked_sensors = blockedSensorsCsv;
      }
      if (nextCmd === 'UNPAIR_SENSOR' && nextCmdSensorAddress) {
        respObj.sensor_address = nextCmdSensorAddress;
      }
      return sendJson(res, 200, respObj);
    }

    // Start 60s Hardware Sensor Pairing Mode on Panel (FD-20 / US-20 — CMD: ENTER_PAIRING_MODE)
    if (pathname.match(/^\/api\/panels\/\d+\/pairing-mode$/) && method === 'POST') {
      const panelId = Number(pathname.split('/')[3]);
      const { userId = null, timeout_sec = 60 } = await parseBody(req);
      console.log(`[${formatPKT(new Date().toISOString())}] 📡 APP_PAIRING_START | PanelDB#${panelId} | User #${userId || '—'} | Window: ${timeout_sec}s`);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });
      const hardwareOnline = wsBridge ? wsBridge.isPanelConnected(panel.id) : false;
      if (panel.status === 'Offline' || !hardwareOnline) {
        return sendJson(res, 400, {
          error: `Panel ${panel.panel_uid} is not connected to the server. Power on the hardware panel and connect it to Wi-Fi before pairing devices.`,
          offline: true,
        });
      }
      const expiresAt = Date.now() + Number(timeout_sec || 60) * 1000;
      activePairingWindows.set(panelId, expiresAt);
      clearPanelCommandsOfType(panelId, ['EXIT_PAIRING_MODE']);
      enqueuePanelCommand(panelId, 'ENTER_PAIRING_MODE');
      const wsResult = wsBridge
        ? wsBridge.startPairingSession(panel, Number(timeout_sec || 60), userId)
        : { ok: true, panelId, panelUid: panel.panel_uid, expires_in: Number(timeout_sec || 60) };
      return sendJson(res, 200, { ...wsResult, expiresAt });
    }

    // Exit Hardware Sensor Pairing Mode on Panel (CMD: EXIT_PAIRING_MODE — UA-062)
    if (pathname.match(/^\/api\/panels\/\d+\/exit-pairing-mode$/) && method === 'POST') {
      const panelId = Number(pathname.split('/')[3]);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });
      activePairingWindows.delete(panelId);
      clearPanelCommandsOfType(panelId, ['ENTER_PAIRING_MODE']);
      enqueuePanelCommand(panelId, 'EXIT_PAIRING_MODE');
      if (wsBridge) wsBridge.exitPairingSession(panel);
      return sendJson(res, 200, { ok: true, panelId, panelUid: panel.panel_uid });
    }

    // Run Real Hardware System Self-Test (FD-27..28 / US-27..28 / SYS-12)
    // Sends CMD: RUN_SELF_TEST to the physical panel and sets sensors to 'Pending' (Waiting)
    // until real RF SELF_TEST_RESULT events arrive from the hardware!
    if (pathname.match(/^\/api\/panels\/\d+\/self-test$/) && method === 'POST') {
      const panelId = Number(pathname.split('/')[3]);
      const { userId = 2 } = await parseBody(req);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });

      if (panel.status === 'Offline' || (wsBridge && !wsBridge.isPanelConnected(panel.id))) {
        return sendJson(res, 400, { error: 'Cannot run self-test while panel is offline. Check panel power and Wi-Fi.' });
      }

      const sensors = db
        .prepare("SELECT * FROM sensors WHERE panel_id = ? AND room_name IS NOT NULL AND TRIM(room_name) != '' ORDER BY hex_address ASC")
        .all(panelId);
      if (sensors.length === 0) {
        return sendJson(res, 400, {
          error: 'No paired sensors or call points found on this panel. Pair at least one device before running a test.',
          noSensors: true,
        });
      }

      const now = new Date().toISOString();
      // Reset all saved sensors on this panel to 'Pending' (Waiting for real physical test press)
      db.prepare("UPDATE sensors SET last_test_result = 'Pending' WHERE panel_id = ? AND room_name IS NOT NULL AND TRIM(room_name) != ''").run(panelId);

      // Queue RUN_SELF_TEST command for ESP32 panel (delivered on next heartbeat or WS)
      clearPanelCommandsOfType(panel.id, ['EXIT_TEST_MODE']);
      enqueuePanelCommand(panel.id, 'RUN_SELF_TEST');
      if (wsBridge) {
        wsBridge.sendCommandToPanel(panel.id, {
          cmd: 'RUN_SELF_TEST',
          panel_id: panel.panel_uid,
          timestamp: Math.floor(Date.now() / 1000),
        });
      }

      console.log(
        `[${formatPKT(now)}] 🧪 SELF_TEST_STARTED | Panel: ${panel.panel_uid} | Sensors: ${sensors.length} (Waiting for physical sensor test press)`
      );

      writeAuditLog({
        actorName: 'Homeowner',
        actorRole: 'Homeowner',
        actionType: 'SELF_TEST_STARTED',
        panelUid: panel.panel_uid,
        details: `Hardware self-test initiated on ${panel.panel_uid} (${sensors.length} sensor(s)). Waiting for physical RF test responses.`,
      });

      broadcastUpdate('self_test_started', { panelId, panelUid: panel.panel_uid });
      return sendJson(res, 200, {
        ok: true,
        waitingForHardware: true,
        panelUid: panel.panel_uid,
        totalCount: sensors.length,
        bootstrap: getHomeownerBootstrap(Number(userId), panelId),
      });
    }

    // Exit Hardware Self-Test Mode immediately when user clicks Stop Test / Done (UA-073)
    if (pathname.match(/^\/api\/panels\/\d+\/exit-test-mode$/) && method === 'POST') {
      const panelId = Number(pathname.split('/')[3]);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });
      clearPanelCommandsOfType(panel.id, ['RUN_SELF_TEST']);
      enqueuePanelCommand(panel.id, 'EXIT_TEST_MODE');
      if (wsBridge) {
        wsBridge.sendCommandToPanel(panel.id, {
          cmd: 'EXIT_TEST_MODE',
          panel_id: panel.panel_uid,
          timestamp: Math.floor(Date.now() / 1000),
        });
      }
      return sendJson(res, 200, { ok: true, panelUid: panel.panel_uid });
    }

    // Floor Management (M-24..M-26 / US-FLR-01..05)
    if (pathname === '/api/floors' && method === 'POST') {
      const { userId = 2, panelId = 1, floorName } = await parseBody(req);
      const cleanName = String(floorName || '').trim();
      if (!cleanName) return sendJson(res, 400, { error: 'Floor name is required.' });
      if (cleanName.length > 32) return sendJson(res, 400, { error: 'Floor name must be 32 characters or fewer.' });

      const dup = db.prepare('SELECT id FROM floors WHERE panel_id = ? AND LOWER(floor_name) = ?').get(Number(panelId), cleanName.toLowerCase());
      if (dup) return sendJson(res, 409, { error: `A floor named "${cleanName}" already exists on this panel.` });

      const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS maxOrd FROM floors WHERE panel_id = ?').get(Number(panelId)).maxOrd;
      db.prepare('INSERT INTO floors (panel_id, floor_name, sort_order) VALUES (?, ?, ?)').run(Number(panelId), cleanName, maxOrder + 1);

      broadcastUpdate('floor_created', { panelId });
      return sendJson(res, 201, getHomeownerBootstrap(Number(userId), Number(panelId)));
    }

    if (pathname === '/api/floors/reorder' && method === 'PUT') {
      const { userId = 2, panelId = 1, floorIds = [] } = await parseBody(req);
      floorIds.forEach((fId, idx) => {
        db.prepare('UPDATE floors SET sort_order = ? WHERE id = ? AND panel_id = ?').run(idx + 1, Number(fId), Number(panelId));
      });
      broadcastUpdate('floors_reordered', { panelId });
      return sendJson(res, 200, getHomeownerBootstrap(Number(userId), Number(panelId)));
    }

    if (pathname.startsWith('/api/floors/') && (method === 'PUT' || method === 'DELETE')) {
      const floorId = Number(pathname.split('/')[3]);
      const floor = db.prepare('SELECT * FROM floors WHERE id = ?').get(floorId);
      if (!floor) return sendJson(res, 404, { error: 'Floor not found' });

      if (method === 'PUT') {
        const { userId = 2, floorName } = await parseBody(req);
        const cleanName = String(floorName || '').trim();
        if (!cleanName) return sendJson(res, 400, { error: 'Floor name is required.' });
        const dup = db.prepare('SELECT id FROM floors WHERE panel_id = ? AND LOWER(floor_name) = ? AND id != ?')
          .get(floor.panel_id, cleanName.toLowerCase(), floorId);
        if (dup) return sendJson(res, 409, { error: `A floor named "${cleanName}" already exists.` });

        db.prepare('UPDATE floors SET floor_name = ? WHERE id = ?').run(cleanName, floorId);
        broadcastUpdate('floor_renamed', { floorId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), floor.panel_id));
      }

      if (method === 'DELETE') {
        const { userId = 2 } = await parseBody(req);
        // US-FLR-04: Block deleting a floor if it still has sensors assigned
        const sensorCount = db.prepare('SELECT COUNT(*) AS cnt FROM sensors WHERE floor_id = ?').get(floorId).cnt;
        if (sensorCount > 0) {
          return sendJson(res, 400, {
            error: `Cannot delete "${floor.floor_name}" while ${sensorCount} sensor${sensorCount === 1 ? ' is' : 's are'} assigned to it. Please move or delete the sensors first (US-FLR-04).`,
            hasSensors: true,
          });
        }
        db.prepare('DELETE FROM floors WHERE id = ?').run(floorId);
        broadcastUpdate('floor_deleted', { floorId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), floor.panel_id));
      }
    }

    // Sensor / Call Point Pairing & CRUD (FD-20..FD-26 / US-20..26)
    if (pathname === '/api/sensors/pair' && method === 'POST') {
      const {
        userId = 2,
        panelId = 1,
        floorId,
        floorName,
        roomName,
        deviceType = 'smoke',
        pairedVia = 'app',
      } = await parseBody(req);

      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(Number(panelId));
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });
      if (panel.status === 'Offline') {
        return sendJson(res, 400, { error: 'Panel is offline. Reconnect panel to Wi-Fi before pairing a device.' });
      }

      const existingAddresses = db.prepare('SELECT hex_address FROM sensors WHERE panel_id = ?').all(panel.id).map((r) => r.hex_address);
      if (existingAddresses.length >= 254) {
        return sendJson(res, 400, {
          error: 'Maximum hardware limit reached: All 254 addresses (01 to FE) are already in use on this panel.',
          limitReached: true,
        });
      }

      const nextHex = getNextAvailableHexAddress(existingAddresses);
      let targetFloor = null;
      if (floorName && String(floorName).trim()) {
        const cleanFloor = String(floorName).trim();
        targetFloor = db.prepare('SELECT * FROM floors WHERE panel_id = ? AND LOWER(floor_name) = ?').get(panel.id, cleanFloor.toLowerCase());
        if (!targetFloor) {
          const maxOrd = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS maxOrd FROM floors WHERE panel_id = ?').get(panel.id).maxOrd;
          const insFl = db.prepare('INSERT INTO floors (panel_id, floor_name, sort_order) VALUES (?, ?, ?)').run(panel.id, cleanFloor, maxOrd + 1);
          targetFloor = db.prepare('SELECT * FROM floors WHERE id = ?').get(insFl.lastInsertRowid);
        }
      } else if (floorId) {
        targetFloor = db.prepare('SELECT * FROM floors WHERE id = ?').get(Number(floorId));
      }
      if (!targetFloor) {
        targetFloor = db.prepare('SELECT * FROM floors WHERE panel_id = ? ORDER BY sort_order ASC LIMIT 1').get(panel.id);
      }

      const rawType = String(deviceType || 'smoke').toLowerCase();
      const normType = rawType.includes('call') ? 'call' : rawType.includes('gas') ? 'gas' : 'smoke';

      const initialVoltage = 9.0;
      const initialPct = 100;
      const now = new Date().toISOString();

      const resInsert = db.prepare(`
        INSERT INTO sensors (panel_id, floor_id, hex_address, room_name, device_type, status, battery_voltage, battery_percent, last_test_result, paired_via, last_updated_at)
        VALUES (?, ?, ?, ?, ?, 'Online', ?, ?, 'Passed', ?, ?)
      `).run(
        panel.id,
        targetFloor ? targetFloor.id : null,
        nextHex,
        roomName && roomName.trim() ? roomName.trim() : null,
        normType,
        initialVoltage,
        initialPct,
        pairedVia,
        now
      );

      const newSensor = enrichSensor(db.prepare('SELECT * FROM sensors WHERE id = ?').get(resInsert.lastInsertRowid));
      writeHistoryEvent({
        panelId: panel.id,
        userId: Number(userId),
        eventType: 'account',
        title: 'Device Added',
        locationText: `${targetFloor ? targetFloor.floor_name : '1st Floor'} • ${newSensor.display_name}`,
        outcomeText: newSensor.device_type_label,
      });

      writeAuditLog({
        actorName: pairedVia === 'physical_button' ? 'Panel Hardware Switch' : 'Homeowner App',
        actorRole: 'Homeowner',
        actionType: 'SENSOR_PAIRED',
        panelUid: panel.panel_uid,
        details: `${newSensor.device_type_label} (${newSensor.display_name} • ${newSensor.sensor_uid}) paired on ${targetFloor ? targetFloor.floor_name : '1st Floor'} • Battery ${initialPct}%.`,
      });

      const pairedFloorLabel = targetFloor ? targetFloor.floor_name : '1st Floor';
      const pairNotifBody = `${newSensor.device_type_label} (${newSensor.sensor_uid} • Addr 0x${newSensor.hex_address}) paired on ${panel.panel_name} (${panel.panel_uid}) • Floor: ${pairedFloorLabel} • Battery: ${initialPct}%.`;
      createNotificationsForPanelMembers(panel.id, {
        panelUid: panel.panel_uid,
        eventType: 'sensor_paired',
        title: `Sensor Paired — ${newSensor.display_name} (${panel.panel_name})`,
        body: pairNotifBody,
        tone: 'safe',
        targetScreen: 'FD-25',
        meta: {
          sensorId: newSensor.id,
          sensorUid: newSensor.sensor_uid,
          sensorName: newSensor.display_name,
          deviceType: normType,
          floorName: pairedFloorLabel,
          batteryPercent: initialPct,
          panelId: panel.id,
          panelUid: panel.panel_uid,
          panelName: panel.panel_name,
        },
      });

      notifyPanelPrimaryOwner({
        panelId: panel.id,
        actorUserId: Number(userId),
        actionTitle: 'New Sensor / Device Added to Panel',
        targetDetails: `${newSensor.display_name} (${newSensor.device_type_label}) • Combined ID: ${newSensor.sensor_uid} • Floor: ${pairedFloorLabel}`,
      });

      broadcastUpdate('sensor_paired', { sensor: newSensor });
      return sendJson(res, 201, {
        ok: true,
        sensor: {
          ...newSensor,
          floor_name: targetFloor ? targetFloor.floor_name : '1st Floor',
        },
        bootstrap: getHomeownerBootstrap(Number(userId), panel.id),
      });
    }

    if (pathname.startsWith('/api/sensors/') && (method === 'PUT' || method === 'DELETE')) {
      const sensorId = Number(pathname.split('/')[3]);
      const sensor = db.prepare('SELECT * FROM sensors WHERE id = ?').get(sensorId);
      if (!sensor) return sendJson(res, 404, { error: 'Device not found' });

      if (method === 'PUT') {
        const { userId = 2, roomName, floorId, floorName, deviceType } = await parseBody(req);
        const callerRole = getUserRoleForPanel(sensor.panel_id, userId);
        if (callerRole !== 'primary') {
          return sendJson(res, 403, { error: 'Only the Primary Owner can edit or configure sensors.' });
        }
        const roomCheck = validateCleanLabel(roomName, { label: 'Device Name', minLen: 2, maxLen: 30, required: true });
        if (!roomCheck.ok) return sendJson(res, 400, { error: roomCheck.error });

        let nextFloorId = floorId ? Number(floorId) : sensor.floor_id;
        if (floorName && String(floorName).trim()) {
          const floorCheck = validateCleanLabel(floorName, { label: 'Floor Name', minLen: 2, maxLen: 25, required: true });
          if (!floorCheck.ok) return sendJson(res, 400, { error: floorCheck.error });
          const cleanFloor = floorCheck.value;
          let targetFloor = db.prepare('SELECT * FROM floors WHERE panel_id = ? AND LOWER(floor_name) = ?').get(sensor.panel_id, cleanFloor.toLowerCase());
          if (!targetFloor) {
            const maxOrd = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS maxOrd FROM floors WHERE panel_id = ?').get(sensor.panel_id).maxOrd;
            const insFl = db.prepare('INSERT INTO floors (panel_id, floor_name, sort_order) VALUES (?, ?, ?)').run(sensor.panel_id, cleanFloor, maxOrd + 1);
            targetFloor = db.prepare('SELECT * FROM floors WHERE id = ?').get(insFl.lastInsertRowid);
          }
          if (targetFloor) nextFloorId = targetFloor.id;
        }

        const prevEnriched = enrichSensor(sensor);
        const prevFloorRow = sensor.floor_id
          ? db.prepare('SELECT floor_name FROM floors WHERE id = ?').get(sensor.floor_id)
          : null;
        const prevFloorName = prevFloorRow ? prevFloorRow.floor_name : 'Unassigned Floor';
        const wasUnnamed = !sensor.room_name || !String(sensor.room_name).trim();

        const rawType = deviceType ? String(deviceType).toLowerCase() : (sensor.device_type || 'smoke');
        const normType = rawType.includes('call') ? 'call' : rawType.includes('gas') ? 'gas' : 'smoke';

        db.prepare('UPDATE sensors SET room_name = ?, floor_id = COALESCE(?, floor_id), device_type = ?, last_updated_at = ? WHERE id = ?')
          .run(roomCheck.value, nextFloorId, normType, new Date().toISOString(), sensorId);

        const updatedEnriched = enrichSensor(db.prepare('SELECT * FROM sensors WHERE id = ?').get(sensorId));
        const flRow = nextFloorId ? db.prepare('SELECT floor_name FROM floors WHERE id = ?').get(nextFloorId) : null;
        const nextFloorName = flRow ? flRow.floor_name : 'Unassigned Floor';
        const pRow = db.prepare('SELECT panel_uid, panel_name FROM panels WHERE id = ?').get(sensor.panel_id);
        const panelNameLabel = pRow ? pRow.panel_name : 'Panel';
        const panelUidLabel = pRow ? pRow.panel_uid : '—';
        const actorUser = db.prepare('SELECT full_name FROM users WHERE id = ?').get(Number(userId));

        // Build explicit summary of what changed during edit
        const changes = [];
        if (wasUnnamed) {
          changes.push(`Name set to "${updatedEnriched.display_name}"`);
        } else if (prevEnriched.display_name !== updatedEnriched.display_name) {
          changes.push(`Name: "${prevEnriched.display_name}" → "${updatedEnriched.display_name}"`);
        }
        if (prevFloorName !== nextFloorName) {
          changes.push(`Floor: ${prevFloorName} → ${nextFloorName}`);
        }
        if (prevEnriched.device_type_label !== updatedEnriched.device_type_label) {
          changes.push(`Type: ${prevEnriched.device_type_label} → ${updatedEnriched.device_type_label}`);
        }
        const changeSummary = changes.length > 0 ? changes.join(', ') : 'Device configuration saved';

        writeAuditLog({
          actorName: actorUser ? actorUser.full_name : 'Homeowner',
          actorRole: 'Homeowner',
          actionType: 'SENSOR_CONFIGURED',
          panelUid: panelUidLabel,
          details: `${actorUser ? actorUser.full_name : 'Homeowner'} saved device "${updatedEnriched.display_name}" (${updatedEnriched.device_type_label}, ${updatedEnriched.sensor_uid}) on ${nextFloorName}. (${changeSummary})`,
        });
        createAdminNotification({
          category: 'system',
          title: `${wasUnnamed ? 'Sensor Configured' : 'Sensor Updated'} — ${updatedEnriched.display_name} (${panelUidLabel})`,
          body: `${updatedEnriched.device_type_label} (${updatedEnriched.sensor_uid}) on ${panelNameLabel} (${panelUidLabel}) • Floor: ${nextFloorName} • ${changeSummary}.`,
          panelId: sensor.panel_id,
          targetScreen: 'W-13',
        });

        // Always create a complete, detailed notification for the panel's Mobile App users (Issue #3)
        const notifTitle = wasUnnamed
          ? `Sensor Paired & Named — ${updatedEnriched.display_name}`
          : `Sensor Updated — ${updatedEnriched.display_name}`;
        const notifBody = `${updatedEnriched.device_type_label} (${updatedEnriched.sensor_uid} • Addr 0x${updatedEnriched.hex_address}) on ${panelNameLabel} (${panelUidLabel}) • Floor: ${nextFloorName} • Battery: ${updatedEnriched.battery_percent}% • ${changeSummary}.`;
        createNotificationsForPanelMembers(sensor.panel_id, {
          panelUid: panelUidLabel,
          eventType: wasUnnamed ? 'sensor_paired' : 'sensor_edited',
          title: notifTitle,
          body: notifBody,
          tone: wasUnnamed ? 'safe' : 'info',
          targetScreen: 'FD-25',
          meta: {
            sensorId: sensorId,
            sensorUid: updatedEnriched.sensor_uid,
            sensorName: updatedEnriched.display_name,
            deviceType: normType,
            floorName: nextFloorName,
            batteryPercent: updatedEnriched.battery_percent,
            panelId: sensor.panel_id,
            panelUid: panelUidLabel,
            panelName: panelNameLabel,
            changes: changeSummary,
          },
        });
        sendPushToPanelMembers(sensor.panel_id, {
          title: `${wasUnnamed ? '✅' : '✏️'} ${notifTitle}`,
          body: notifBody,
          channelId: 'panel-status',
          data: {
            targetScreen: 'FD-25',
            sensorId: sensorId,
            panelId: sensor.panel_id,
            panelUid: panelUidLabel,
          },
        }).catch(() => {});

        notifyPanelPrimaryOwner({
          panelId: sensor.panel_id,
          actorUserId: Number(userId),
          actionTitle: 'Sensor / Device Edited on Panel',
          targetDetails: `${updatedEnriched.display_name} (${updatedEnriched.device_type_label}) • Combined ID: ${updatedEnriched.sensor_uid} • Floor: ${nextFloorName} • ${changeSummary}`,
        });

        broadcastUpdate('sensor_updated', { sensorId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), sensor.panel_id));
      }

      if (method === 'DELETE') {
        const { userId = 2, discard = false } = await parseBody(req);
        const callerRole = getUserRoleForPanel(sensor.panel_id, userId);
        if (callerRole !== 'primary') {
          return sendJson(res, 403, { error: 'Only the Primary Owner can remove sensors.' });
        }
        const deletingEnriched = enrichSensor(sensor);
        const flRow = sensor.floor_id ? db.prepare('SELECT floor_name FROM floors WHERE id = ?').get(sensor.floor_id) : null;
        const pRow = db.prepare('SELECT panel_uid, panel_name FROM panels WHERE id = ?').get(sensor.panel_id);
        const actorUser = db.prepare('SELECT full_name FROM users WHERE id = ?').get(Number(userId));
        if (sensor.hex_address) {
          const hexPref = formatHexPrefixed(sensor.hex_address);
          enqueuePanelCommand(sensor.panel_id, {
            cmd: 'UNPAIR_SENSOR',
            sensor_address: hexPref,
          }, { priority: true });
          if (wsBridge) {
            wsBridge.sendCommandToPanel(sensor.panel_id, {
              cmd: 'UNPAIR_SENSOR',
              panel_id: sensor.panel_id,
              sensor_address: hexPref,
              timestamp: Math.floor(Date.now() / 1000),
            });
          }
        }
        activePairingWindows.delete(sensor.panel_id);
        db.prepare('DELETE FROM sensors WHERE id = ?').run(sensorId);

        if (discard) {
          // Cleanly discard unsaved draft sensor without creating Removal notifications or Admin spam (Issue #1)
          broadcastUpdate('sensor_discarded', { sensorId, panelId: sensor.panel_id });
          return sendJson(res, 200, getHomeownerBootstrap(Number(userId), sensor.panel_id));
        }

        writeAuditLog({
          actorName: actorUser ? actorUser.full_name : 'Homeowner',
          actorRole: 'Homeowner',
          actionType: 'SENSOR_REMOVED',
          panelUid: pRow ? pRow.panel_uid : '—',
          details: `${actorUser ? actorUser.full_name : 'Homeowner'} removed ${deletingEnriched.display_name} (${deletingEnriched.sensor_uid}) from ${flRow ? flRow.floor_name : 'Unassigned Floor'}.`,
        });
        createAdminNotification({
          category: 'system',
          title: `Sensor Removed — ${deletingEnriched.display_name}`,
          body: `${deletingEnriched.device_type_label} (${deletingEnriched.sensor_uid}) was removed from ${pRow ? pRow.panel_name : 'Panel'}.`,
          panelId: sensor.panel_id,
          targetScreen: 'W-13',
        });

        notifyPanelPrimaryOwner({
          panelId: sensor.panel_id,
          actorUserId: Number(userId),
          actionTitle: 'Sensor / Device Removed from Panel',
          targetDetails: `Removed ${deletingEnriched.display_name} (${deletingEnriched.device_type_label}) • Combined ID: ${deletingEnriched.sensor_uid} • Floor: ${flRow ? flRow.floor_name : '1st Floor'}`,
        });
        broadcastUpdate('sensor_deleted', { sensorId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), sensor.panel_id));
      }
    }

    // Silence Siren from Mobile App (M-36 -> M-37 / US-ALR-03 / Manual #3 & #5 & UA-090)
    if (pathname.match(/^\/api\/incidents\/\d+\/silence-siren$/) && method === 'POST') {
      const incidentId = Number(pathname.split('/')[3]);
      const { userId = 2 } = await parseBody(req);
      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const now = new Date().toISOString();
      const actorUser = db.prepare('SELECT id, full_name, email FROM users WHERE id = ?').get(Number(userId));
      const actorRole = getUserRoleForPanel(inc.panel_id, userId) === 'primary' ? 'Primary' : 'Guest';
      const actorLabel = `${actorUser ? actorUser.full_name : 'Homeowner'} (${actorRole})`;

      db.prepare('UPDATE incidents SET siren_silenced = 1, siren_silenced_at = ? WHERE id = ?').run(now, incidentId);

      // Clear stuck 'In Alarm' status on panel & sensors immediately (Manual #3)
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(inc.panel_id);
      const isPanelOnline = wsBridge ? wsBridge.isPanelConnected(inc.panel_id) : (panel && panel.status !== 'Offline');
      const nextPanelStatus = isPanelOnline ? 'Working' : 'Offline';
      db.prepare('UPDATE panels SET status = ? WHERE id = ?').run(nextPanelStatus, inc.panel_id);
      db.prepare("UPDATE sensors SET status = 'Online', last_updated_at = ? WHERE panel_id = ? AND status = 'In Alarm'").run(now, inc.panel_id);

      db.prepare(`
        INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
        VALUES (?, ?, 'siren_silenced', ?, 'warning', ?)
      `).run(incidentId, actorLabel, `Siren silenced by ${actorLabel} via Mobile App.`, now);

      writeHistoryEvent({
        panelId: inc.panel_id,
        userId: Number(userId),
        eventType: 'siren_silenced',
        title: `Siren Silenced by ${actorLabel} (${inc.incident_code})`,
        locationText: panel ? `${panel.panel_name} • ${panel.panel_uid}` : inc.incident_code,
        outcomeText: `Silenced by ${actorUser ? actorUser.full_name : 'Homeowner'}`,
      });

      writeAuditLog({
        actorName: actorLabel,
        actorRole: 'Homeowner',
        actionType: 'SIREN_SILENCED',
        incidentCode: inc.incident_code,
        panelUid: panel ? panel.panel_uid : '—',
        details: `${actorLabel} silenced local panel siren via Mobile App on ${inc.incident_code}.`,
      });

      createNotificationsForPanelMembers(inc.panel_id, {
        panelUid: panel ? panel.panel_uid : '',
        eventType: 'siren_silenced',
        title: `Siren Silenced by ${actorLabel}`,
        body: `Alarm ${inc.incident_code} on ${panel ? panel.panel_name : 'Panel'} was silenced by ${actorLabel} at ${formatPKT(now)}.`,
        tone: 'warning',
        targetScreen: 'FD-15',
        meta: { incidentId, panelId: inc.panel_id, panelUid: panel ? panel.panel_uid : '', silencedBy: actorLabel },
      });

      createAdminNotification({
        category: 'incident',
        title: `Siren Silenced by ${actorLabel}`,
        body: `Alarm ${inc.incident_code} on ${panel ? `${panel.panel_name} (${panel.panel_uid})` : 'Panel'} was silenced by ${actorLabel} at ${formatPKT(now)}.`,
        incidentId,
        panelId: inc.panel_id,
        targetScreen: 'W-09',
      });

      // Forward CMD: SILENCE_SIREN to physical panel & keep activeSilenceUntil for 18s until ESP32 confirms SIREN_SILENCED (Issue #2)
      activeSilenceUntil.set(inc.panel_id, Date.now() + 18000);
      enqueuePanelCommand(inc.panel_id, 'SILENCE_SIREN', { priority: true });
      if (wsBridge) {
        wsBridge.sendCommandToPanel(inc.panel_id, {
          cmd: 'SILENCE_SIREN',
          panel_id: panel ? panel.panel_uid : inc.panel_id,
          timestamp: Math.floor(Date.now() / 1000),
        });
        wsBridge.pushToPanelMembers(inc.panel_id, {
          event: 'SIREN_SILENCED',
          incident_id: incidentId,
          panel_id: panel ? panel.panel_uid : inc.panel_id,
          panel_db_id: inc.panel_id,
          silenced_by: actorLabel,
          timestamp: Math.floor(Date.now() / 1000),
        });
      }

      notifyPanelPrimaryOwner({
        panelId: inc.panel_id,
        actorUserId: Number(userId),
        actionTitle: `Alarm Siren Silenced by ${actorLabel}`,
        targetDetails: `Incident ${inc.incident_code} siren silenced by ${actorLabel} on panel ${panel ? panel.panel_uid : inc.panel_id}`,
      });

      broadcastUpdate('siren_silenced', { incidentId, panelId: inc.panel_id, silencedBy: actorLabel });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(incidentId),
        bootstrap: getHomeownerBootstrap(Number(userId), inc.panel_id),
      });
    }

    // Fallback Silence Siren by Panel ID directly (guarantees Silence ALWAYS reaches hardware even if incident was not yet hydrated — Issue #2)
    if (pathname.match(/^\/api\/panels\/\d+\/silence-siren$/) && method === 'POST') {
      const panelId = Number(pathname.split('/')[3]);
      const { userId = 2 } = await parseBody(req);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });

      const now = new Date().toISOString();
      const actorUser = db.prepare('SELECT id, full_name, email FROM users WHERE id = ?').get(Number(userId));
      const actorRole = getUserRoleForPanel(panelId, userId) === 'primary' ? 'Primary' : 'Guest';
      const actorLabel = `${actorUser ? actorUser.full_name : 'Homeowner'} (${actorRole})`;
      const openInc = db
        .prepare("SELECT * FROM incidents WHERE panel_id = ? AND status != 'Closed' ORDER BY id DESC LIMIT 1")
        .get(panelId);

      if (openInc) {
        db.prepare('UPDATE incidents SET siren_silenced = 1, siren_silenced_at = ? WHERE id = ?').run(now, openInc.id);
        db.prepare(`
          INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
          VALUES (?, ?, 'siren_silenced', ?, 'warning', ?)
        `).run(openInc.id, actorLabel, `Siren silenced by ${actorLabel} via Mobile App.`, now);
      }

      const isPanelOnline = wsBridge ? wsBridge.isPanelConnected(panelId) : panel.status !== 'Offline';
      db.prepare('UPDATE panels SET status = ? WHERE id = ?').run(isPanelOnline ? 'Working' : 'Offline', panelId);
      db.prepare("UPDATE sensors SET status = 'Online', last_updated_at = ? WHERE panel_id = ? AND status = 'In Alarm'").run(now, panelId);

      activeSilenceUntil.set(panelId, Date.now() + 18000);
      enqueuePanelCommand(panelId, 'SILENCE_SIREN', { priority: true });
      if (wsBridge) {
        wsBridge.sendCommandToPanel(panelId, {
          cmd: 'SILENCE_SIREN',
          panel_id: panel.panel_uid,
          timestamp: Math.floor(Date.now() / 1000),
        });
        wsBridge.pushToPanelMembers(panelId, {
          event: 'SIREN_SILENCED',
          incident_id: openInc ? openInc.id : null,
          panel_id: panel.panel_uid,
          panel_db_id: panelId,
          silenced_by: actorLabel,
          timestamp: Math.floor(Date.now() / 1000),
        });
      }

      createNotificationsForPanelMembers(panelId, {
        panelUid: panel.panel_uid,
        eventType: 'siren_silenced',
        title: `Siren Silenced by ${actorLabel}`,
        body: `${openInc ? `Alarm ${openInc.incident_code} on ` : ''}${panel.panel_name} was silenced by ${actorLabel} at ${formatPKT(now)}.`,
        tone: 'warning',
        targetScreen: 'FD-15',
        meta: { incidentId: openInc ? openInc.id : null, panelId, panelUid: panel.panel_uid, silencedBy: actorLabel },
      });
      createAdminNotification({
        category: 'incident',
        title: `Siren Silenced by ${actorLabel}`,
        body: `${openInc ? `Alarm ${openInc.incident_code} on ` : ''}${panel.panel_name} (${panel.panel_uid}) was silenced by ${actorLabel} at ${formatPKT(now)}.`,
        incidentId: openInc ? openInc.id : null,
        panelId,
        targetScreen: openInc ? 'W-09' : 'W-13',
      });

      broadcastUpdate('siren_silenced', { incidentId: openInc ? openInc.id : null, panelId, silencedBy: actorLabel });
      return sendJson(res, 200, {
        ok: true,
        incident: openInc ? getFullIncident(openInc.id) : null,
        bootstrap: getHomeownerBootstrap(Number(userId), panelId),
      });
    }

    // Paginated User Notifications (Never capped at 60 — preserves ALL history forever — Issue #1)
    if (pathname === '/api/user/notifications' && method === 'GET') {
      const userId = Number(parsedUrl.searchParams.get('userId') || 0);
      if (!userId) return sendJson(res, 400, { error: 'userId is required' });
      const tab = String(parsedUrl.searchParams.get('tab') || 'all').toLowerCase();
      const limit = Math.max(1, Math.min(200, Number(parsedUrl.searchParams.get('limit') || 50)));
      const offset = Math.max(0, Number(parsedUrl.searchParams.get('offset') || 0));

      const unreadCount = db
        .prepare('SELECT COUNT(*) AS cnt FROM user_notifications WHERE user_id = ? AND is_read = 0')
        .get(userId).cnt;
      const readCount = db
        .prepare('SELECT COUNT(*) AS cnt FROM user_notifications WHERE user_id = ? AND is_read = 1')
        .get(userId).cnt;

      const whereClause =
        tab === 'unread'
          ? 'WHERE user_id = ? AND is_read = 0'
          : tab === 'read'
          ? 'WHERE user_id = ? AND is_read = 1'
          : 'WHERE user_id = ?';
      const total = tab === 'unread' ? unreadCount : tab === 'read' ? readCount : unreadCount + readCount;

      const rows = db
        .prepare(`SELECT * FROM user_notifications ${whereClause} ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(userId, limit, offset)
        .map((n) => {
          let meta = {};
          try {
            meta = JSON.parse(n.meta_json || '{}');
          } catch {
            meta = {};
          }
          return {
            ...n,
            is_read: Boolean(n.is_read),
            meta,
            created_pkt: formatPKT(n.created_at),
          };
        });

      return sendJson(res, 200, {
        ok: true,
        notifications: rows,
        total,
        unreadCount,
        readCount,
        hasMore: offset + rows.length < total,
      });
    }

    // Paginated User History Events (Never capped at 40 — preserves ALL history forever — Issue #1)
    if (pathname === '/api/user/history' && method === 'GET') {
      const userId = Number(parsedUrl.searchParams.get('userId') || 0);
      if (!userId) return sendJson(res, 400, { error: 'userId is required' });
      const limit = Math.max(1, Math.min(200, Number(parsedUrl.searchParams.get('limit') || 50)));
      const offset = Math.max(0, Number(parsedUrl.searchParams.get('offset') || 0));

      const userRow = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
      const cleanEm = String(userRow?.email || '').trim().toLowerCase();
      const pRows = db
        .prepare(`
          SELECT DISTINCT p.id FROM panels p
          LEFT JOIN panel_members pm ON pm.panel_id = p.id
          WHERE p.status != 'Deleted' AND (p.user_id = ? OR pm.user_id = ? OR LOWER(pm.member_email) = ?)
        `)
        .all(userId, userId, cleanEm);
      const pIds = pRows.map((r) => Number(r.id)).filter(Boolean);

      const total = pIds.length > 0
        ? db
            .prepare(`SELECT COUNT(*) AS cnt FROM history_events WHERE user_id = ? OR panel_id IN (${pIds.map(() => '?').join(',')})`)
            .get(userId, ...pIds).cnt
        : db.prepare('SELECT COUNT(*) AS cnt FROM history_events WHERE user_id = ?').get(userId).cnt;

      const rows = (pIds.length > 0
        ? db
            .prepare(`SELECT * FROM history_events WHERE user_id = ? OR panel_id IN (${pIds.map(() => '?').join(',')}) ORDER BY id DESC LIMIT ? OFFSET ?`)
            .all(userId, ...pIds, limit, offset)
        : db.prepare('SELECT * FROM history_events WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(userId, limit, offset)
      ).map((h) => {
        let parsed = {};
        try {
          parsed = JSON.parse(h.details_json || '{}');
        } catch {
          parsed = {};
        }
        return {
          ...h,
          details: parsed,
          created_pkt: formatPKT(h.created_at),
        };
      });

      return sendJson(res, 200, {
        ok: true,
        history: rows,
        total,
        hasMore: offset + rows.length < total,
      });
    }

    // ========================================================================
    // PER-PANEL USERS & ACCESS (Primary Owner, Multiple Secondary Users & Guests per Panel — FD-37)
    // Example: User A is Primary on Panel 1 & Secondary on Panel 2; User B is Secondary on Panel 1
    // ========================================================================
    if (pathname.match(/^\/api\/panels\/\d+\/members$/) && method === 'POST') {
      const panelId = Number(pathname.split('/')[3]);
      const { userId = 2, email = '', name = '', phone = '', accessRole = 'secondary' } = await parseBody(req);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found.' });

      const callerRole = getUserRoleForPanel(panelId, userId);
      if (callerRole !== 'primary' && Number(panel.user_id) !== Number(userId)) {
        return sendJson(res, 403, { error: 'Only the Primary Owner of this panel can add Secondary or Guest users.' });
      }

      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanEmail || !cleanEmail.includes('@')) {
        return sendJson(res, 400, { error: 'Please enter a valid user Email address.' });
      }

      const normRole = 'guest'; // Only Primary & Guest roles exist (Manual #2)
      const registeredUser = db.prepare("SELECT id, full_name, email, primary_phone FROM users WHERE LOWER(email) = ? AND account_status != 'Deleted'").get(cleanEmail);
      if (registeredUser && Number(registeredUser.id) === Number(panel.user_id)) {
        return sendJson(res, 400, { error: 'You are already the Primary Owner of this panel.' });
      }

      const finalName = (registeredUser && registeredUser.full_name) || String(name || '').trim() || cleanEmail.split('@')[0];
      const finalPhone = (registeredUser && registeredUser.primary_phone) || String(phone || '').trim() || '';
      const nowIso = new Date().toISOString();

      db.prepare(`
        INSERT INTO panel_members (panel_id, user_id, member_email, member_name, member_phone, access_role, added_by_user_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(panel_id, member_email) DO UPDATE SET
          user_id = COALESCE(excluded.user_id, panel_members.user_id),
          member_name = excluded.member_name,
          member_phone = CASE WHEN excluded.member_phone != '' THEN excluded.member_phone ELSE panel_members.member_phone END,
          access_role = excluded.access_role
      `).run(
        panelId,
        registeredUser ? registeredUser.id : null,
        cleanEmail,
        finalName,
        finalPhone,
        normRole,
        Number(userId),
        nowIso
      );

      writeHistoryEvent({
        panelId,
        userId: Number(userId),
        eventType: 'account',
        title: `Panel Access Granted (${normRole.toUpperCase()})`,
        locationText: `${panel.panel_name} (${panel.panel_uid}) • ${finalName} (${cleanEmail})`,
        outcomeText: normRole === 'secondary' ? 'Secondary' : 'Guest',
      });

      if (wsBridge && registeredUser) {
        wsBridge.pushToUserApps(registeredUser.id, {
          event: 'PANEL_ACCESS_UPDATED',
          panel_id: panel.panel_uid,
          panel_db_id: panel.id,
          panel_name: panel.panel_name,
          access_role: normRole,
        });
      }

      const ownerUser = db.prepare('SELECT full_name FROM users WHERE id = ?').get(Number(userId));
      sendPanelInviteEmail({
        to: cleanEmail,
        memberName: finalName,
        ownerName: (ownerUser && ownerUser.full_name) || 'Primary Owner',
        panelUid: panel.panel_uid,
        panelName: panel.panel_name,
        accessRole: normRole,
      }).catch(() => {});

      broadcastUpdate('panel_member_added', { panelId, email: cleanEmail, accessRole: normRole });
      return sendJson(res, 200, getHomeownerBootstrap(Number(userId), panelId));
    }

    if (pathname.match(/^\/api\/panels\/\d+\/members\/\d+$/) && (method === 'PUT' || method === 'DELETE')) {
      const parts = pathname.split('/');
      const panelId = Number(parts[3]);
      const memberId = Number(parts[5]);
      const { userId = 2, accessRole = 'secondary' } = await parseBody(req);

      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found.' });

      const callerRole = getUserRoleForPanel(panelId, userId);
      if (callerRole !== 'primary' && Number(panel.user_id) !== Number(userId)) {
        return sendJson(res, 403, { error: 'Only the Primary Owner of this panel can change or remove user access.' });
      }

      const member = db.prepare('SELECT * FROM panel_members WHERE id = ? AND panel_id = ?').get(memberId, panelId);
      if (!member) return sendJson(res, 404, { error: 'Panel member not found.' });
      if (member.access_role === 'primary') {
        return sendJson(res, 400, { error: 'The Primary Owner of this panel cannot be downgraded or removed.' });
      }

      if (method === 'PUT') {
        const normRole = 'guest'; // Only Primary & Guest roles exist (Manual #2)
        db.prepare('UPDATE panel_members SET access_role = ? WHERE id = ?').run(normRole, memberId);
        if (wsBridge && member.user_id) {
          wsBridge.pushToUserApps(member.user_id, {
            event: 'PANEL_ACCESS_UPDATED',
            panel_id: panel.panel_uid,
            panel_db_id: panel.id,
            panel_name: panel.panel_name,
            access_role: normRole,
          });
        }
        broadcastUpdate('panel_member_role_updated', { panelId, memberId, accessRole: normRole });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), panelId));
      }

      if (method === 'DELETE') {
        db.prepare('DELETE FROM panel_members WHERE id = ?').run(memberId);
        if (wsBridge && member.user_id) {
          wsBridge.pushToUserApps(member.user_id, {
            event: 'PANEL_ACCESS_REMOVED',
            panel_id: panel.panel_uid,
            panel_db_id: panel.id,
            panel_name: panel.panel_name,
          });
        }
        broadcastUpdate('panel_member_removed', { panelId, memberId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), panelId));
      }
    }

    // Update Role or Remove Logged-in Family Device (FD-37 / US-34)
    if (pathname.match(/^\/api\/devices\/\d+\/role$/) && method === 'PUT') {
      const deviceId = Number(pathname.split('/')[3]);
      const { userId = 2, accessRole = 'guest' } = await parseBody(req);
      const normRole = String(accessRole).toLowerCase() === 'primary' ? 'primary' : 'guest';
      db.prepare('UPDATE user_devices SET access_role = ? WHERE id = ?').run(normRole, deviceId);
      broadcastUpdate('device_role_updated', { deviceId, accessRole: normRole });
      return sendJson(res, 200, getHomeownerBootstrap(Number(userId)));
    }

    if (pathname.startsWith('/api/devices/') && method === 'DELETE') {
      const deviceId = Number(pathname.split('/')[3]);
      const { userId = 2 } = await parseBody(req);
      db.prepare('DELETE FROM user_devices WHERE id = ?').run(deviceId);
      return sendJson(res, 200, getHomeownerBootstrap(Number(userId)));
    }

    // Delete User Account with Legal Retention (M-47 / US-SET-05 / SYS-13)
    if (pathname === '/api/user/account' && method === 'DELETE') {
      const { userId = 2, password } = await parseBody(req);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
      if (!user) return sendJson(res, 404, { error: 'User not found' });
      if (password && user.password_hash !== password) {
        return sendJson(res, 400, { error: 'Incorrect password. Account deletion cancelled.' });
      }

      const now = new Date().toISOString();
      const origEmail = String(user.email || '').trim().toLowerCase();
      const archivedEmail = `deleted_${user.id}_${Date.now()}_${origEmail}`;
      // SYS-13 + Manual #8: Archive email so user CAN re-register a new account with the same email,
      // while preserving deleted_original_email, incidents & audit logs for legal compliance!
      db.prepare(
        "UPDATE users SET account_status = 'Deleted', deleted_at = ?, deleted_original_email = ?, email = ? WHERE id = ?"
      ).run(now, origEmail, archivedEmail, user.id);
      db.prepare('DELETE FROM panel_members WHERE user_id = ?').run(user.id);
      db.prepare("UPDATE panels SET user_id = NULL, link_address_32bit = NULL WHERE user_id = ?").run(user.id);
      db.prepare('DELETE FROM user_devices WHERE user_id = ?').run(user.id);
      db.prepare('DELETE FROM user_notifications WHERE user_id = ?').run(user.id);

      writeAuditLog({
        actorName: user.full_name,
        actorRole: 'Homeowner',
        actionType: 'ACCOUNT_DELETED_RETENTION',
        details: `Homeowner ${user.full_name} (${origEmail}) deleted app account. Push tokens purged; email freed for future re-registration; legal audit preserved (SYS-13).`,
      });

      broadcastUpdate('account_deleted', { userId: user.id });
      return sendJson(res, 200, { ok: true });
    }

    // ========================================================================
    // ADMIN WEB CONSOLE ROUTES (W-06 to W-21 / US-ADM-01..27)
    // ========================================================================
    // Acknowledge Incident (W-09 / US-ADM-06)
    if (pathname.match(/^\/api\/admin\/incidents\/\d+\/acknowledge$/) && method === 'POST') {
      const incidentId = Number(pathname.split('/')[4]);
      const { adminName = 'Husnain (Admin)' } = await parseBody(req);
      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const now = new Date().toISOString();
      const nextStatus = inc.status === 'New' ? 'Acknowledged' : inc.status;
      db.prepare(`
        UPDATE incidents
        SET status = ?, acknowledged_by = ?, acknowledged_at = ?, handled_by = ?
        WHERE id = ?
      `).run(nextStatus, adminName, now, adminName, incidentId);

      db.prepare(`
        INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
        VALUES (?, ?, 'acknowledged', ?, 'success', ?)
      `).run(incidentId, adminName, `Acknowledged by ${adminName} (Browser Alarm Sound Stopped)`, now);

      const panel = db.prepare('SELECT panel_uid FROM panels WHERE id = ?').get(inc.panel_id);
      writeAuditLog({
        actorName: adminName,
        actorRole: 'Admin',
        actionType: 'INCIDENT_ACKNOWLEDGED',
        incidentCode: inc.incident_code,
        panelUid: panel ? panel.panel_uid : '—',
        details: `${adminName} acknowledged incident ${inc.incident_code}.`,
      });

      broadcastUpdate('incident_acknowledged', { incidentId });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(incidentId),
        adminBootstrap: getAdminBootstrap(),
      });
    }

    // Log Manual Call Attempt (W-09 / US-ADM-08)
    if (pathname.match(/^\/api\/admin\/incidents\/\d+\/manual-call$/) && method === 'POST') {
      const incidentId = Number(pathname.split('/')[4]);
      const { adminName = 'Husnain (Admin)', phoneLabel = 'Primary', phoneNumber = '+92 300 1234567', callResult = 'Answered' } = await parseBody(req);
      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const now = new Date().toISOString();
      const tone = callResult === 'Answered' ? 'success' : 'warning';
      const desc = `Manual Operator Call (${phoneLabel} ${phoneNumber}) by ${adminName} → Result: ${callResult}`;

      db.prepare(`
        INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
        VALUES (?, ?, 'manual_call', ?, ?, ?)
      `).run(incidentId, adminName, desc, tone, now);

      if (callResult === 'No Answer' && inc.status === 'Acknowledged') {
        db.prepare("UPDATE incidents SET status = 'Unreachable' WHERE id = ?").run(incidentId);
      }

      const panel = db.prepare('SELECT panel_uid FROM panels WHERE id = ?').get(inc.panel_id);
      writeAuditLog({
        actorName: adminName,
        actorRole: 'Admin',
        actionType: 'MANUAL_CALL_LOGGED',
        incidentCode: inc.incident_code,
        panelUid: panel ? panel.panel_uid : '—',
        details: desc,
      });

      broadcastUpdate('manual_call_logged', { incidentId });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(incidentId),
        adminBootstrap: getAdminBootstrap(),
      });
    }

    // Add Immutable Incident Note (W-09 / US-ADM-11)
    if (pathname.match(/^\/api\/admin\/incidents\/\d+\/notes$/) && method === 'POST') {
      const incidentId = Number(pathname.split('/')[4]);
      const { authorName = 'Husnain (Admin)', noteText = '' } = await parseBody(req);
      if (!noteText.trim()) return sendJson(res, 400, { error: 'Note text cannot be empty.' });

      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO incident_notes (incident_id, author_name, author_role, note_text, created_at)
        VALUES (?, ?, 'Admin', ?, ?)
      `).run(incidentId, authorName, noteText.trim(), now);

      const panel = db.prepare('SELECT panel_uid FROM panels WHERE id = ?').get(inc.panel_id);
      writeAuditLog({
        actorName: authorName,
        actorRole: 'Admin',
        actionType: 'INCIDENT_NOTE_ADDED',
        incidentCode: inc.incident_code,
        panelUid: panel ? panel.panel_uid : '—',
        details: `Immutable note added to ${inc.incident_code}: "${noteText.trim()}"`,
      });

      broadcastUpdate('incident_note_added', { incidentId });
      return sendJson(res, 201, {
        ok: true,
        incident: getFullIncident(incidentId),
        adminBootstrap: getAdminBootstrap(),
      });
    }

    // Close Incident with Outcome & Written Reason (W-10 / US-ADM-10 -> M-38 All Clear)
    if (pathname.match(/^\/api\/admin\/incidents\/\d+\/close$/) && method === 'POST') {
      const incidentId = Number(pathname.split('/')[4]);
      const {
        adminName = 'Husnain (Admin)',
        outcome = 'False Alarm',
        reason = '',
        notes = '',
      } = await parseBody(req);

      if (!reason || reason.trim().length < 10) {
        return sendJson(res, 400, { error: 'A written resolution reason of at least 10 characters is required (US-ADM-10).' });
      }

      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const now = new Date().toISOString();
      db.prepare(`
        UPDATE incidents
        SET status = 'Closed',
            siren_silenced = 1,
            closed_by = ?,
            closed_at = ?,
            handled_by = ?,
            outcome = ?,
            close_reason = ?
        WHERE id = ?
      `).run(adminName, now, adminName, outcome, reason.trim(), incidentId);

      // Clear alarm state on panel & sensors
      db.prepare("UPDATE panels SET status = 'Working', last_seen_at = ? WHERE id = ?").run(now, inc.panel_id);
      db.prepare("UPDATE sensors SET status = 'Online', last_updated_at = ? WHERE panel_id = ? AND status = 'In Alarm'").run(now, inc.panel_id);

      db.prepare(`
        INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
        VALUES (?, ?, 'closed', ?, 'success', ?)
      `).run(incidentId, adminName, `Incident Closed as "${outcome}" — Reason: ${reason.trim()}`, now);

      if (notes && notes.trim()) {
        db.prepare(`
          INSERT INTO incident_notes (incident_id, author_name, author_role, note_text, created_at)
          VALUES (?, ?, 'Admin', ?, ?)
        `).run(incidentId, adminName, `[Closing Note] ${notes.trim()}`, now);
      }

      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(inc.panel_id);
      writeHistoryEvent({
        panelId: inc.panel_id,
        userId: inc.user_id,
        eventType: 'fire_alarm',
        title: `Incident Closed: ${outcome} (${inc.incident_code})`,
        locationText: panel ? `${panel.panel_name} • ${panel.panel_uid}` : inc.incident_code,
        outcomeText: outcome,
        durationText: 'Resolved',
        detailsObj: { incidentCode: inc.incident_code, outcome, reason: reason.trim(), closedBy: adminName },
      });

      writeAuditLog({
        actorName: adminName,
        actorRole: 'Admin',
        actionType: 'INCIDENT_CLOSED',
        incidentCode: inc.incident_code,
        panelUid: panel ? panel.panel_uid : '—',
        details: `Closed ${inc.incident_code} with outcome "${outcome}". Reason: "${reason.trim()}"`,
      });

      broadcastUpdate('incident_closed', { incidentId });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(incidentId),
        adminBootstrap: getAdminBootstrap(),
      });
    }

    // Admin Notifications — Single Read, Mark All Read, Delete (AD-034..037, AD-062)
    if (pathname.match(/^\/api\/admin\/notifications\/\d+\/read$/) && method === 'PUT') {
      const notifId = Number(pathname.split('/')[4]);
      db.prepare('UPDATE admin_notifications SET is_read = 1 WHERE id = ?').run(notifId);
      broadcastUpdate('admin_notification_read', { notifId });
      return sendJson(res, 200, getAdminBootstrap());
    }

    if (pathname.match(/^\/api\/admin\/notifications\/\d+$/) && method === 'DELETE') {
      const notifId = Number(pathname.split('/')[4]);
      db.prepare('DELETE FROM admin_notifications WHERE id = ?').run(notifId);
      broadcastUpdate('admin_notification_deleted', { notifId });
      return sendJson(res, 200, getAdminBootstrap());
    }

    if (pathname === '/api/admin/notifications/mark-all-read' && method === 'POST') {
      db.prepare('UPDATE admin_notifications SET is_read = 1').run();
      broadcastUpdate('admin_notifications_all_read', {});
      return sendJson(res, 200, getAdminBootstrap());
    }

    // Manage Operators (W-18 / AD-005, AD-039, AD-064 — Create, Edit, Toggle Active/Inactive, Delete)
    const resolveAdminActor = (body = {}) => {
      if (body.actorUserId) {
        const u = db.prepare('SELECT id, full_name, role FROM users WHERE id = ?').get(Number(body.actorUserId));
        if (u) return { id: u.id, name: u.full_name, role: String(u.role || '').toLowerCase() };
      }
      return { id: 1, name: 'Administrator', role: String(body.callerRole || 'admin').toLowerCase() };
    };

    if (pathname === '/api/admin/operators' && method === 'POST') {
      const body = await parseBody(req);
      const { fullName, email, password, phone = '', role = 'operator' } = body;
      const actor = resolveAdminActor(body);
      if (actor.role !== 'admin') {
        return sendJson(res, 403, { error: 'Only an Administrator can create Operator accounts.' });
      }
      const nameCheck = validateFullName(fullName, 30);
      if (!nameCheck.ok) return sendJson(res, 400, { error: nameCheck.error });
      const emailCheck = validateEmailAddress(email);
      if (!emailCheck.ok) return sendJson(res, 400, { error: emailCheck.error });
      const passCheck = validatePasswordRule(password);
      if (!passCheck.ok) return sendJson(res, 400, { error: passCheck.error });
      let cleanPhone = '';
      if (String(phone || '').trim()) {
        const phoneCheck = validatePakistaniPhone(phone, false);
        if (!phoneCheck.ok) return sendJson(res, 400, { error: phoneCheck.error });
        cleanPhone = phoneCheck.value;
      }

      const cleanEmail = emailCheck.value;
      const exists = db.prepare("SELECT id FROM users WHERE LOWER(email) = ? AND account_status != 'Deleted'").get(cleanEmail);
      if (exists) return sendJson(res, 409, { error: 'An account with this email already exists.' });

      // Free any archived/deleted legacy email row before creating operator
      const legacyDelOp = db.prepare("SELECT id FROM users WHERE LOWER(email) = ? AND account_status = 'Deleted'").all(cleanEmail);
      for (const du of legacyDelOp) {
        db.prepare('UPDATE users SET deleted_original_email = COALESCE(deleted_original_email, ?), email = ? WHERE id = ?').run(
          cleanEmail,
          `deleted_${du.id}_${Date.now()}_${cleanEmail}`,
          du.id
        );
      }

      db.prepare(`
        INSERT INTO users (full_name, email, primary_phone, password_hash, role, location_name, account_status, verified, shift_label, created_at)
        VALUES (?, ?, ?, ?, ?, 'Central Monitoring HQ', 'Active', 1, '', ?)
      `).run(nameCheck.value, cleanEmail, cleanPhone, passCheck.value, role === 'supervisor' ? 'supervisor' : 'operator', new Date().toISOString());

      const mailRes = await sendOperatorWelcomeEmail({
        to: cleanEmail,
        fullName: nameCheck.value,
        password: passCheck.value,
      });

      writeAuditLog({
        actorName: actor.name,
        actorRole: 'Admin',
        actionType: 'OPERATOR_INVITED',
        details: `Created ${role} account for ${nameCheck.value} (${cleanEmail}). Credentials email ${mailRes.sent ? 'sent' : 'failed: ' + (mailRes.reason || '')}.`,
      });

      broadcastUpdate('operator_created', { email: cleanEmail });
      return sendJson(res, 201, { ...getAdminBootstrap(), emailSent: mailRes.sent, emailError: mailRes.sent ? null : mailRes.reason });
    }

    if (pathname.match(/^\/api\/admin\/operators\/\d+\/toggle$/) && method === 'POST') {
      const opId = Number(pathname.split('/')[4]);
      const body = await parseBody(req);
      const actor = resolveAdminActor(body);
      if (actor.role !== 'admin') {
        return sendJson(res, 403, { error: 'Only an Administrator can activate or deactivate Operators.' });
      }
      const op = db.prepare('SELECT * FROM users WHERE id = ?').get(opId);
      if (!op) return sendJson(res, 404, { error: 'Operator not found' });
      if (op.role === 'admin') {
        return sendJson(res, 400, { error: 'Primary Admin account cannot be deactivated.' });
      }
      const nextStatus = op.account_status === 'Active' ? 'Inactive' : 'Active';
      db.prepare('UPDATE users SET account_status = ? WHERE id = ?').run(nextStatus, opId);

      writeAuditLog({
        actorName: actor.name,
        actorRole: 'Admin',
        actionType: nextStatus === 'Active' ? 'OPERATOR_REACTIVATED' : 'OPERATOR_DEACTIVATED',
        details: `${op.full_name} (${op.email}) status changed to ${nextStatus}.`,
      });

      broadcastUpdate('operator_toggled', { opId, status: nextStatus });
      return sendJson(res, 200, getAdminBootstrap());
    }

    // Edit Operator Details (W-18 / AD-064)
    if (pathname.match(/^\/api\/admin\/operators\/\d+$/) && method === 'PUT') {
      const opId = Number(pathname.split('/')[4]);
      const body = await parseBody(req);
      const actor = resolveAdminActor(body);
      if (actor.role !== 'admin') {
        return sendJson(res, 403, { error: 'Only an Administrator can edit Operator details.' });
      }
      const op = db.prepare('SELECT * FROM users WHERE id = ?').get(opId);
      if (!op) return sendJson(res, 404, { error: 'Operator not found.' });
      if (op.role === 'admin' && op.id === 1) {
        return sendJson(res, 400, { error: 'Edit primary Admin details from Admin Settings instead.' });
      }
      const nameCheck = validateFullName(body.fullName !== undefined ? body.fullName : op.full_name, 30);
      if (!nameCheck.ok) return sendJson(res, 400, { error: nameCheck.error });
      const emailCheck = validateEmailAddress(body.email !== undefined ? body.email : op.email);
      if (!emailCheck.ok) return sendJson(res, 400, { error: emailCheck.error });
      const cleanEmail = emailCheck.value;
      const dup = db
        .prepare("SELECT id FROM users WHERE LOWER(email) = ? AND id != ? AND account_status != 'Deleted'")
        .get(cleanEmail, opId);
      if (dup) return sendJson(res, 409, { error: 'Another account with this email already exists.' });

      let nextPhone = op.primary_phone || '';
      if (body.phone !== undefined) {
        if (String(body.phone || '').trim()) {
          const phoneCheck = validatePakistaniPhone(body.phone, false);
          if (!phoneCheck.ok) return sendJson(res, 400, { error: phoneCheck.error });
          nextPhone = phoneCheck.value;
        } else {
          nextPhone = '';
        }
      }

      let nextPassword = op.password_hash;
      if (body.password && String(body.password).length > 0) {
        const passCheck = validatePasswordRule(body.password);
        if (!passCheck.ok) return sendJson(res, 400, { error: passCheck.error });
        nextPassword = passCheck.value;
      }

      db.prepare('UPDATE users SET full_name = ?, email = ?, primary_phone = ?, password_hash = ?, updated_at = ? WHERE id = ?').run(
        nameCheck.value,
        cleanEmail,
        nextPhone,
        nextPassword,
        new Date().toISOString(),
        opId
      );

      writeAuditLog({
        actorName: actor.name,
        actorRole: 'Admin',
        actionType: 'OPERATOR_UPDATED',
        details: `Updated operator #${opId}: ${nameCheck.value} (${cleanEmail}${nextPhone ? ', ' + nextPhone : ''}).`,
      });

      broadcastUpdate('operator_updated', { opId });
      return sendJson(res, 200, getAdminBootstrap());
    }

    // Delete Operator Account (W-18 / AD-064)
    if (pathname.match(/^\/api\/admin\/operators\/\d+$/) && method === 'DELETE') {
      const opId = Number(pathname.split('/')[4]);
      const body = await parseBody(req);
      const actor = resolveAdminActor(body);
      if (actor.role !== 'admin') {
        return sendJson(res, 403, { error: 'Only an Administrator can delete Operator accounts.' });
      }
      const op = db.prepare('SELECT * FROM users WHERE id = ?').get(opId);
      if (!op) return sendJson(res, 404, { error: 'Operator not found.' });
      if (op.role === 'admin' || op.id === 1 || op.id === actor.id) {
        return sendJson(res, 400, { error: 'Primary Admin account cannot be deleted.' });
      }
      const now = new Date().toISOString();
      const origEmail = String(op.email || '').trim().toLowerCase();
      db.prepare(
        "UPDATE users SET account_status = 'Deleted', deleted_at = ?, deleted_original_email = ?, email = ? WHERE id = ?"
      ).run(now, origEmail, `deleted_${op.id}_${Date.now()}_${origEmail}`, op.id);

      writeAuditLog({
        actorName: actor.name,
        actorRole: 'Admin',
        actionType: 'OPERATOR_DELETED',
        details: `Deleted operator account ${op.full_name} (${origEmail}). Historical audit logs retained.`,
      });

      broadcastUpdate('operator_deleted', { opId });
      return sendJson(res, 200, getAdminBootstrap());
    }

    // Update Admin Console & SLA Settings (W-19 / AD-040, AD-052, AD-065)
    if (pathname === '/api/admin/settings' && method === 'PUT') {
      const body = await parseBody(req);
      const now = new Date().toISOString();
      const actor = resolveAdminActor(body);
      const isOperator = actor.role === 'operator';
      if (isOperator) {
        return sendJson(res, 403, { error: 'Only an Administrator can modify system console settings.' });
      }

      if (body.incident_email_recipient !== undefined) {
        const rawList = String(body.incident_email_recipient || '')
          .split(',')
          .map((e) => e.trim())
          .filter(Boolean);
        if (rawList.length === 0) {
          return sendJson(res, 400, { error: 'At least one Incident Dispatch Email Recipient is required.' });
        }
        const validated = [];
        for (const item of rawList) {
          const emCheck = validateEmailAddress(item);
          if (!emCheck.ok) return sendJson(res, 400, { error: `Incident Email Recipient (${item}): ${emCheck.error}` });
          validated.push(emCheck.value);
        }
        body.incident_email_recipient = validated.join(', ');
      }
      if (body.panel_offline_threshold_seconds !== undefined) {
        const thresh = Number(body.panel_offline_threshold_seconds);
        if (Number.isNaN(thresh) || thresh < 15 || thresh > 600) {
          return sendJson(res, 400, { error: 'Offline threshold must be a number between 15 and 600 seconds.' });
        }
      }
      if (body.adminName !== undefined && !isOperator) {
        const nc = validateCleanLabel(body.adminName, { label: 'Admin Display Name', minLen: 2, maxLen: 40, required: true });
        if (!nc.ok) return sendJson(res, 400, { error: nc.error });
        db.prepare("UPDATE users SET full_name = ? WHERE role = 'admin' AND id = 1").run(nc.value);
      }
      if (body.adminEmail !== undefined && !isOperator) {
        const emCheck = validateEmailAddress(body.adminEmail);
        if (!emCheck.ok) return sendJson(res, 400, { error: `Admin Email: ${emCheck.error}` });
        const dupAdmin = db
          .prepare("SELECT id FROM users WHERE LOWER(email) = ? AND id != 1 AND account_status != 'Deleted'")
          .get(emCheck.value);
        if (dupAdmin) {
          return sendJson(res, 409, { error: 'Another active account already uses this email address.' });
        }
        db.prepare("UPDATE users SET email = ?, updated_at = ? WHERE role = 'admin' AND id = 1").run(emCheck.value, now);
      }

      const allowedKeys = [
        'sla_confirm_fire_seconds',
        'sla_final_decision_seconds',
        'fire_sound_enabled',
        'non_fire_sound_enabled',
        'incident_email_recipient',
        'panel_offline_threshold_seconds',
      ];
      for (const k of allowedKeys) {
        if (body[k] !== undefined) {
          db.prepare(`
            INSERT INTO admin_settings (setting_key, setting_value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at
          `).run(k, String(body[k]), now);
        }
      }

      writeAuditLog({
        actorName: body.adminName || 'Administrator',
        actorRole: isOperator ? 'Operator' : 'Admin',
        actionType: 'ADMIN_SETTINGS_UPDATED',
        details: `Updated console settings (Fire Sound: ${body.fire_sound_enabled ?? 'unchanged'}, Non-Fire Sound: ${body.non_fire_sound_enabled ?? 'unchanged'}, Offline Threshold: ${body.panel_offline_threshold_seconds || 35}s).`,
      });

      broadcastUpdate('admin_settings_updated', {});
      const updatedAdmin = db.prepare("SELECT id, full_name, email, role, account_status FROM users WHERE id = 1").get();
      return sendJson(res, 200, { ...getAdminBootstrap(), updatedAdmin });
    }

    // ========================================================================
    // HARDWARE PANEL TELEMETRY SIMULATOR (SYS-01..12)
    // ========================================================================
    // 1. Simulate Fire Alarm from Panel Sensor (SYS-01, SYS-02)
    if (pathname === '/api/simulator/trigger-fire' && method === 'POST') {
      const { panelId = 1, sensorId = null } = await parseBody(req);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(Number(panelId));
      if (!panel || !panel.user_id) {
        // SYS-01: Messages from unknown or unlinked panels are rejected and logged
        writeAuditLog({
          actorName: 'Telemetry Gateway',
          actorRole: 'System',
          actionType: 'UNLINKED_PANEL_REJECTED',
          panelUid: panel ? panel.panel_uid : 'UNKNOWN',
          details: 'Rejected fire telemetry packet from unlinked/unknown panel (SYS-01).',
        });
        return sendJson(res, 400, { error: 'Messages from unlinked panels are rejected and logged (SYS-01).' });
      }

      const sensor = sensorId
        ? db.prepare('SELECT * FROM sensors WHERE id = ? AND panel_id = ?').get(Number(sensorId), panel.id)
        : db.prepare('SELECT * FROM sensors WHERE panel_id = ? ORDER BY hex_address ASC LIMIT 1').get(panel.id);

      const floor = sensor && sensor.floor_id
        ? db.prepare('SELECT * FROM floors WHERE id = ?').get(sensor.floor_id)
        : { floor_name: 'Ground Floor' };

      const roomLabel = sensor && sensor.room_name ? sensor.room_name : `Unnamed (Addr ${sensor ? sensor.hex_address : '01'})`;
      const hexAddr = sensor ? sensor.hex_address : '01';
      const now = new Date().toISOString();

      // Mark panel & sensor In Alarm + capture battery voltage (SYS-08)
      db.prepare("UPDATE panels SET status = 'In Alarm', last_seen_at = ?, offline_since = NULL WHERE id = ?").run(now, panel.id);
      if (sensor) {
        const v = sensor.battery_voltage || 9.0;
        db.prepare("UPDATE sensors SET status = 'In Alarm', battery_voltage = ?, battery_percent = ?, last_updated_at = ? WHERE id = ?")
          .run(v, voltageToPercentage(v), now, sensor.id);
      }

      // SYS-02: Repeated alarms from several sensors of the same panel are added to the SAME open incident
      let incident = db.prepare("SELECT * FROM incidents WHERE panel_id = ? AND status != 'Closed' ORDER BY id DESC LIMIT 1").get(panel.id);

      if (!incident) {
        const nextNum = 2046 + db.prepare('SELECT COUNT(*) AS cnt FROM incidents').get().cnt;
        const incCode = `#INC-${nextNum}`;
        const ins = db.prepare(`
          INSERT INTO incidents (incident_code, panel_id, user_id, status, siren_silenced, ivr_call_status, push_sent, email_sent, raised_at)
          VALUES (?, ?, ?, 'New', 0, 'Ringing', 1, 1, ?)
        `).run(incCode, panel.id, panel.user_id, now);
        incident = db.prepare('SELECT * FROM incidents WHERE id = ?').get(ins.lastInsertRowid);

        db.prepare(`
          INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
          VALUES
          (?, 'System', 'alarm_raised', ?, 'danger', ?),
          (?, 'System', 'notifications_sent', 'Push Notification (N-01), Incident Email (SYS-05) & Automated IVR Call (SYS-03) started simultaneously', 'info', ?)
        `).run(
          incident.id,
          `Fire Alarm Raised: ${panel.panel_uid} (${floor.floor_name} → ${roomLabel} • Addr ${hexAddr})`,
          now,
          incident.id,
          now
        );

        createAdminNotification({
          category: 'new_incident',
          title: `CRITICAL FIRE ALARM: ${incCode} (${panel.panel_name})`,
          body: `${floor.floor_name} → ${roomLabel} (Sensor Addr ${hexAddr}) • IVR Verification Call Ringing`,
          incidentId: incident.id,
          panelId: panel.id,
          targetScreen: 'W-09',
        });

        writeAuditLog({
          actorName: 'System',
          actorRole: 'System',
          actionType: 'ALARM_DISPATCH_STARTED',
          incidentCode: incCode,
          panelUid: panel.panel_uid,
          details: `Fire alarm raised on ${panel.panel_uid} (${floor.floor_name} → ${roomLabel}). Single incident ${incCode} created; Push, Email, and IVR call started simultaneously (SYS-02).`,
        });
      } else {
        // Re-enable siren if a new sensor triggers on an existing open incident
        db.prepare('UPDATE incidents SET siren_silenced = 0 WHERE id = ?').run(incident.id);
        db.prepare(`
          INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
          VALUES (?, 'System', 'sensor_spread', ?, 'danger', ?)
        `).run(incident.id, `Additional Sensor Triggered: ${floor.floor_name} → ${roomLabel} (Addr ${hexAddr})`, now);
      }

      // Add to incident_sensors if not already listed
      const alreadyInList = db.prepare('SELECT id FROM incident_sensors WHERE incident_id = ? AND hex_address = ?').get(incident.id, hexAddr);
      if (!alreadyInList) {
        db.prepare(`
          INSERT INTO incident_sensors (incident_id, sensor_id, floor_name, room_name, hex_address, triggered_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(incident.id, sensor ? sensor.id : null, floor.floor_name, roomLabel, hexAddr, now);
      }

      broadcastUpdate('fire_alarm_triggered', { incidentId: incident.id, panelId: panel.id });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(incident.id),
        adminBootstrap: getAdminBootstrap(),
        mobileBootstrap: getHomeownerBootstrap(panel.user_id, panel.id),
      });
    }

    // 2. Simulate Automated IVR Call Key Press (SYS-03, SYS-04: Press 1 = Fire, Press 2 = False Alarm)
    if (pathname === '/api/simulator/ivr-response' && method === 'POST') {
      const { incidentId = 1, keyPressed = '1' } = await parseBody(req);
      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(Number(incidentId));
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(inc.panel_id);
      const now = new Date().toISOString();

      if (String(keyPressed) === '1') {
        // SYS-04: Press 1 raises priority message to admin (act within 1 minute) & status becomes User Confirmed Fire
        db.prepare(`
          UPDATE incidents
          SET status = 'User Confirmed Fire',
              ivr_call_status = 'Answered - Pressed 1',
              ivr_key_pressed = '1',
              confirmed_fire_at = ?
          WHERE id = ?
        `).run(now, inc.id);

        db.prepare(`
          INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
          VALUES (?, 'Homeowner (IVR)', 'ivr_pressed_1', 'USER PRESSED 1 → CONFIRMED REAL FIRE! (1-Minute Admin SLA Countdown Started)', 'danger', ?)
        `).run(inc.id, now);

        createAdminNotification({
          category: 'user_confirmed',
          title: `USER CONFIRMED FIRE (Pressed 1) — ${inc.incident_code}`,
          body: `Act within 1 minute! ${panel ? panel.panel_name : ''} (${panel ? panel.panel_uid : ''})`,
          incidentId: inc.id,
          panelId: inc.panel_id,
          targetScreen: 'W-09',
        });

        writeAuditLog({
          actorName: 'Homeowner (IVR Key 1)',
          actorRole: 'Homeowner',
          actionType: 'IVR_CONFIRM_FIRE_KEY_1',
          incidentCode: inc.incident_code,
          panelUid: panel ? panel.panel_uid : '—',
          details: `User pressed Key 1 on automated verification call for ${inc.incident_code}. Status escalated to User Confirmed Fire.`,
        });
      } else if (String(keyPressed) === '2') {
        // SYS-04: Press 2 discards the alarm and closes the incident automatically as False Alarm
        db.prepare(`
          UPDATE incidents
          SET status = 'Closed',
              siren_silenced = 1,
              ivr_call_status = 'Answered - Pressed 2',
              ivr_key_pressed = '2',
              closed_by = 'System (IVR Key 2)',
              closed_at = ?,
              handled_by = 'System (IVR Auto-Close)',
              outcome = 'False Alarm',
              close_reason = 'Homeowner pressed 2 on automated verification call (Confirmed False Alarm).'
          WHERE id = ?
        `).run(now, inc.id);

        db.prepare("UPDATE panels SET status = 'Working', last_seen_at = ? WHERE id = ?").run(now, inc.panel_id);
        db.prepare("UPDATE sensors SET status = 'Online', last_updated_at = ? WHERE panel_id = ? AND status = 'In Alarm'").run(now, inc.panel_id);

        db.prepare(`
          INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
          VALUES (?, 'Homeowner (IVR)', 'ivr_pressed_2', 'User pressed 2 (False Alarm) — Incident auto-closed by system (SYS-04)', 'success', ?)
        `).run(inc.id, now);

        writeHistoryEvent({
          panelId: inc.panel_id,
          userId: inc.user_id,
          eventType: 'fire_alarm',
          title: `False Alarm Auto-Closed (${inc.incident_code})`,
          locationText: panel ? `${panel.panel_name} • ${panel.panel_uid}` : inc.incident_code,
          outcomeText: 'False Alarm (IVR Key 2)',
          durationText: 'Auto-Resolved',
        });

        writeAuditLog({
          actorName: 'Homeowner (IVR Key 2)',
          actorRole: 'Homeowner',
          actionType: 'IVR_FALSE_ALARM_KEY_2',
          incidentCode: inc.incident_code,
          panelUid: panel ? panel.panel_uid : '—',
          details: `User pressed Key 2 on automated verification call. Incident ${inc.incident_code} auto-closed as False Alarm (SYS-04).`,
        });
      }

      broadcastUpdate('ivr_response', { incidentId: inc.id, keyPressed });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(inc.id),
        adminBootstrap: getAdminBootstrap(),
        mobileBootstrap: getHomeownerBootstrap(inc.user_id, inc.panel_id),
      });
    }

    // 3. Simulate Panel or Sensor Offline / Back Online (SYS-06, SYS-07, N-02..N-05)
    if (pathname === '/api/simulator/toggle-offline' && method === 'POST') {
      const { panelId = 1, sensorId = null } = await parseBody(req);
      const now = new Date().toISOString();
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(Number(panelId));
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });

      if (sensorId) {
        const s = db.prepare('SELECT * FROM sensors WHERE id = ?').get(Number(sensorId));
        if (!s) return sendJson(res, 404, { error: 'Sensor not found' });
        const nextStatus = s.status === 'Offline' ? 'Online' : 'Offline';
        db.prepare('UPDATE sensors SET status = ?, offline_since = ?, last_updated_at = ? WHERE id = ?')
          .run(nextStatus, nextStatus === 'Offline' ? now : null, now, s.id);

        writeHistoryEvent({
          panelId: panel.id,
          userId: panel.user_id,
          eventType: nextStatus === 'Offline' ? 'sensor_offline' : 'sensor_online',
          title: `Sensor ${s.hex_address} (${s.room_name || 'Unnamed'}) ${nextStatus === 'Offline' ? 'Went Offline (N-04)' : 'Back Online (N-05)'}`,
          locationText: `${panel.panel_name} • Addr ${s.hex_address}`,
          outcomeText: nextStatus,
        });
      } else {
        const nextStatus = panel.status === 'Offline' ? 'Working' : 'Offline';
        db.prepare('UPDATE panels SET status = ?, offline_since = ?, last_seen_at = ? WHERE id = ?')
          .run(nextStatus, nextStatus === 'Offline' ? now : null, now, panel.id);

        writeHistoryEvent({
          panelId: panel.id,
          userId: panel.user_id,
          eventType: nextStatus === 'Offline' ? 'panel_offline' : 'panel_online',
          title: nextStatus === 'Offline'
            ? `Panel Disconnected (${panel.panel_uid}) — Reminder every 15m (N-02)`
            : `Panel Connected (${panel.panel_uid}) — Protection Active (N-03)`,
          locationText: panel.panel_name,
          outcomeText: nextStatus,
        });

        writeAuditLog({
          actorName: 'System',
          actorRole: 'System',
          actionType: nextStatus === 'Offline' ? 'PANEL_OFFLINE_DETECTED' : 'PANEL_RECONNECTED',
          panelUid: panel.panel_uid,
          details: `Panel ${panel.panel_uid} transitioned to ${nextStatus}.`,
        });
      }

      broadcastUpdate('connectivity_changed', { panelId: panel.id, sensorId });
      return sendJson(res, 200, {
        ok: true,
        adminBootstrap: getAdminBootstrap(),
        mobileBootstrap: getHomeownerBootstrap(panel.user_id || 2, panel.id),
      });
    }

    // 4. Reset Demo Database to Initial Figma State
    if (pathname === '/api/simulator/reset' && method === 'POST') {
      initDatabase(true);
      broadcastUpdate('db_reset', {});
      return sendJson(res, 200, {
        ok: true,
        adminBootstrap: getAdminBootstrap(),
        mobileBootstrap: getHomeownerBootstrap(2, 1),
      });
    }

    // ========================================================================
    // OFFICIAL HARDWARE PANEL IOT TELEMETRY GATEWAY (SYS-01..SYS-15)
    // Allows real Wi-Fi/GSM Fire Control Panels (ESP32/STM32) to push live
    // heartbeats, 8-bit sensor readings (01-FE), battery voltages, and alarms
    // ========================================================================
    if (pathname === '/api/hardware/telemetry' && method === 'POST') {
      const {
        panelUid,
        linkAddress32Bit,
        packetType = 'HEARTBEAT', // 'HEARTBEAT' | 'SENSOR_READING' | 'FIRE_ALARM'
        sensorHex,
        batteryVoltage,
        sensorStatus = 'Online',
      } = await parseBody(req);

      const panel = db.prepare('SELECT * FROM panels WHERE UPPER(panel_uid) = UPPER(?)').get(String(panelUid || '').trim());
      if (!panel) return sendJson(res, 404, { error: 'Unknown Hardware Panel UID' });
      if (linkAddress32Bit && panel.link_address_32bit && panel.link_address_32bit !== linkAddress32Bit) {
        return sendJson(res, 403, { error: 'Invalid 32-bit Link Address (SYS-09)' });
      }

      const now = new Date().toISOString();
      db.prepare("UPDATE panels SET status = 'Working', offline_since = NULL, last_seen_at = ? WHERE id = ?").run(now, panel.id);

      // Real Hardware Sensor Button Press during 60s Pairing Window (FD-20 -> FD-22)
      if (packetType === 'SENSOR_PAIRED') {
        if (wsBridge) {
          const resPair = wsBridge.handleSensorPairedEvent(panel, {
            sensor_address: sensorHex || getNextAvailableHexAddress(
              db.prepare('SELECT hex_address FROM sensors WHERE panel_id = ?').all(panel.id).map((r) => r.hex_address)
            ),
            previous_address: '0x00',
            battery_voltage: batteryVoltage,
          });
          if (!resPair.ok) return sendJson(res, 400, { error: resPair.error });
          activePairingWindows.delete(panel.id);
          return sendJson(res, 201, {
            ok: true,
            panelUid: panel.panel_uid,
            ...resPair.eventPayload,
            receivedAtPkt: formatPKT(now),
          });
        }
      }

      // Real Hardware RF Fire Alarm Trigger (EVENT: ALARM_TRIGGERED)
      if (packetType === 'FIRE_ALARM' || packetType === 'ALARM_TRIGGERED') {
        if (wsBridge) {
          const resAlarm = wsBridge.handleAlarmTriggeredEvent(panel, {
            sensor_address: sensorHex || '0x01',
            siren_active: true,
            timestamp: Math.floor(Date.now() / 1000),
          });
          return sendJson(res, 200, {
            ok: true,
            panelUid: panel.panel_uid,
            ...resAlarm.eventPayload,
            receivedAtPkt: formatPKT(now),
          });
        }
      }

      if (sensorHex) {
        const cleanHex = String(sensorHex).replace(/^0x/i, '').toUpperCase().padStart(2, '0');
        const volt = batteryVoltage !== undefined ? Number(batteryVoltage) : 9.0;
        const pct = voltageToPercentage(volt);
        db.prepare(`
          UPDATE sensors
          SET status = ?, battery_voltage = ?, battery_percent = ?, last_updated_at = ?
          WHERE panel_id = ? AND UPPER(hex_address) = ?
        `).run(sensorStatus, volt, pct, now, panel.id, cleanHex);
      }

      broadcastUpdate('hardware_telemetry_received', {
        panelUid: panel.panel_uid,
        packetType,
        sensorHex: sensorHex || null,
      });

      return sendJson(res, 200, {
        ok: true,
        panelUid: panel.panel_uid,
        linkAddress32Bit: panel.link_address_32bit,
        receivedAtPkt: formatPKT(now),
      });
    }

    return sendJson(res, 404, { error: `Route ${method} ${pathname} not found` });
  } catch (err) {
    console.error('[API Error]', err);
    return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

// Attach Real-Time Bidirectional WebSocket Bridge (Panel <-> Server <-> Mobile App)
wsBridge = attachWebSocketBridge(server, {
  broadcastSseUpdate: broadcastUpdate,
  getFullIncident,
});

// Real-Time Hardware Offline Watchdog (SYS-06):
// Checks every 10s if any 'Working' panel has stopped sending heartbeats/WebSocket frames for > 45s.
// Automatically marks the panel 'Offline', notifies Mobile App via WebSocket, and updates Admin Console via SSE.
setInterval(() => {
  try {
    if (!wsBridge || Date.now() - SERVER_BOOT_MS < 25000) return;
    // Check BOTH 'Working' AND 'In Alarm' panels so an unplugged panel never stays stuck in 'In Alarm' (Manual #3)
    const activePanels = db.prepare("SELECT * FROM panels WHERE status IN ('Working', 'In Alarm')").all();
    for (const p of activePanels) {
      if (!wsBridge.isPanelConnected(p.id)) {
        const offNow = new Date().toISOString();
        db.prepare("UPDATE panels SET status = 'Offline', offline_since = COALESCE(offline_since, ?) WHERE id = ?").run(
          offNow,
          p.id
        );
        console.log(`[${formatPKT(new Date().toISOString())}] 🔴 PANEL_OFFLINE | Panel: ${p.panel_uid} (No heartbeat for >35s)`);
        unlinkedPanelAnnouncedAt.delete(p.id);
        if (p.user_id) {
          writeHistoryEvent({
            panelId: p.id,
            userId: p.user_id,
            eventType: 'panel_offline',
            title: `Panel Offline (${p.panel_uid})`,
            locationText: p.panel_name,
            outcomeText: 'Offline',
          });
          createAdminNotification({
            category: 'offline_alert',
            title: `Panel Offline — ${p.panel_name} (${p.panel_uid})`,
            body: `${p.panel_uid} lost power or Wi-Fi connection.`,
            panelId: p.id,
            targetScreen: 'W-13',
          });
          createNotificationsForPanelMembers(p.id, {
            panelUid: p.panel_uid,
            eventType: 'panel_offline',
            title: `🔴 Panel Offline — ${p.panel_name}`,
            body: `${p.panel_uid} lost power or Wi-Fi connection. Check panel immediately.`,
            tone: 'danger',
            targetScreen: 'FD-13',
            meta: { panelId: p.id, panelUid: p.panel_uid },
          });
          wsBridge.pushToPanelMembers(p.id, {
            event: 'PANEL_OFFLINE',
            panel_id: p.panel_uid,
            panel_db_id: p.id,
            panel_name: p.panel_name,
          });
          sendPushToPanelMembers(p.id, {
            title: `🔴 Panel Offline — ${p.panel_name}`,
            body: `${p.panel_uid} lost power or Wi-Fi connection. Check panel immediately.`,
            channelId: 'panel-status',
            priority: 'high',
            data: { targetScreen: 'FD-13', panelUid: p.panel_uid },
          }).catch(() => {});
          // Send Panel Offline email to Primary Owner and linked panel members
          {
            const ownerR = db.prepare('SELECT email, full_name FROM users WHERE id = ?').get(p.user_id);
            const memR = db.prepare('SELECT member_email, member_name FROM panel_members WHERE panel_id = ?').all(p.id);
            const recMap = new Map();
            if (ownerR && ownerR.email) recMap.set(ownerR.email.toLowerCase(), ownerR.full_name || 'Homeowner');
            for (const mr of memR) {
              if (mr.member_email && !recMap.has(mr.member_email.toLowerCase())) {
                recMap.set(mr.member_email.toLowerCase(), mr.member_name || 'Family Member');
              }
            }
            for (const [em, rName] of recMap.entries()) {
              sendPanelStatusEmail({
                to: em,
                recipientName: rName,
                panelUid: p.panel_uid,
                panelName: p.panel_name,
                city: p.city || 'Lahore',
                isOnline: false,
                timestampPkt: formatPKT(offNow),
              }).catch(() => {});
            }
          }
        }
        broadcastUpdate('panel_offline', { panelId: p.id, panelUid: p.panel_uid });
      }
    }
  } catch (err) {
    console.error('[WATCHDOG-ERROR]', err.message);
  }
}, 3000);

server.listen(PORT, () => {
  console.log(`====================================================================`);
  console.log(`🔥 Alert Shepherd SQL + WebSocket Backend running on http://localhost:${PORT}`);
  console.log(`   • Admin Bootstrap : http://localhost:${PORT}/api/admin/bootstrap`);
  console.log(`   • Mobile Bootstrap: http://localhost:${PORT}/api/mobile/bootstrap`);
  console.log(`   • Live WebSocket  : ws://localhost:${PORT}/ws?role=panel|app`);
  console.log(`   • Live SSE Stream : http://localhost:${PORT}/api/stream`);
  console.log(`   • Gmail SMTP (OTP): ${isGmailConfigured() ? `CONNECTED (${process.env.GMAIL_USER})` : 'NOT CONFIGURED (set GMAIL_USER & GMAIL_APP_PASSWORD in backend/.env)'}`);
  console.log(`====================================================================`);
});
