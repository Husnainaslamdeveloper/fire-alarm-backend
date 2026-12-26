// ============================================================================
// Alert Shepherd — Real-Time Bidirectional WebSocket & RF Protocol Bridge
// Implements the Fire Alarm Panel <-> Server <-> Mobile App Specification:
//   • Commands (App -> Server -> Panel):
//       ENTER_PAIRING_MODE, EXIT_PAIRING_MODE, RESET_SENSOR, SILENCE_SIREN, RUN_SELF_TEST
//   • Events (Panel -> Server -> App + Admin Console):
//       PAIRING_MODE_ACTIVE, PAIRING_TIMEOUT, SENSOR_PAIRED, ALARM_TRIGGERED,
//       PANEL_ONLINE, PANEL_OFFLINE
//   • 8-bit RF Address Validation: 0x01..0xFE (0x00 reserved unpaired, 0xFF broadcast)
// ============================================================================

const { WebSocketServer } = require('ws');
const { URL } = require('node:url');
const {
  db,
  writeAuditLog,
  writeHistoryEvent,
  createAdminNotification,
  createNotificationsForPanelMembers,
  enrichSensor,
  getPanelMemberUserIds,
} = require('./db');
const { normalizeBatteryVoltage, voltageToPercentage, formatPKT } = require('./utils');
const { sendFireAlarmEmail } = require('./mailer');
const { sendPushToPanelMembers, sendPushToAllUsers } = require('./pushNotifier');

// Normalize 8-bit hex address: "0x05" | "5" | "05" -> "05" (or null if outside 0x01..0xFE)
function normalizeHexAddress(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).trim().replace(/^0x/i, '').toUpperCase();
  const num = parseInt(cleaned, 16);
  if (Number.isNaN(num) || num < 0x01 || num > 0xfe) return null;
  return num.toString(16).toUpperCase().padStart(2, '0');
}

function formatHexPrefixed(hex2) {
  return `0x${String(hex2 || '00').toUpperCase().padStart(2, '0')}`;
}

function findPanelByIdentifier(panelIdOrUid, autoRegisterHardware = false) {
  if (!panelIdOrUid) return null;
  const raw = String(panelIdOrUid).trim();
  if (/^\d+$/.test(raw)) {
    const byId = db.prepare('SELECT * FROM panels WHERE id = ?').get(Number(raw));
    if (byId) return byId;
  }
  const upper = raw.toUpperCase();
  let found =
    db.prepare('SELECT * FROM panels WHERE UPPER(panel_uid) = ? OR UPPER(link_address_32bit) = ?').get(upper, upper) ||
    null;

  // Auto-register official ASPNL000000 series hardware panel when physical unit connects
  if (!found && autoRegisterHardware && /^ASPNL\d{6,}$/.test(upper)) {
    const now = new Date().toISOString();
    const ins = db
      .prepare(`
        INSERT INTO panels (panel_uid, user_id, panel_name, street_address, city, latitude, longitude, link_address_32bit, status, wifi_ssid, firmware_version, last_seen_at, created_at)
        VALUES (?, NULL, ?, 'Factory Provisioned', 'Lahore', 31.4697, 74.4111, NULL, 'Working', 'Alert Shephard', 'v2.5.0-RF', ?, ?)
      `)
      .run(upper, `Panel ${upper}`, now, now);
    found = db.prepare('SELECT * FROM panels WHERE id = ?').get(ins.lastInsertRowid);
  }
  return found;
}

function attachWebSocketBridge(httpServer, { broadcastSseUpdate, getFullIncident }) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  // Active live connections
  const panelSockets = new Map(); // panelDbId -> WebSocket
  const panelHttpHeartbeats = new Map(); // panelDbId -> lastSeenTimestampMs (for HTTPS POST firmware)
  const panelListeningConfirmed = new Map(); // panelDbId -> boolean (true when hardware confirmed PAIRING_MODE_ACTIVE)
  const appSockets = new Map(); // userId -> Set<WebSocket>
  const pairingTimers = new Map(); // panelDbId -> NodeJS.Timeout

  // Pre-seed recently active panels on server boot so restarts never trigger false PANEL_OFFLINE glitches
  try {
    const recentPanels = db.prepare("SELECT id, last_seen_at FROM panels WHERE status != 'Offline'").all();
    const nowMs = Date.now();
    for (const rp of recentPanels) {
      if (rp.last_seen_at) {
        const seenMs = new Date(rp.last_seen_at.endsWith('Z') ? rp.last_seen_at : rp.last_seen_at + 'Z').getTime();
        if (!Number.isNaN(seenMs) && nowMs - seenMs < 90000) {
          panelHttpHeartbeats.set(Number(rp.id), nowMs);
        }
      }
    }
  } catch {}

  function isHardwarePanelOnline(panelDbId) {
    const id = Number(panelDbId);
    const ws = panelSockets.get(id);
    if (ws && ws.readyState === 1) return true;
    const lastHttp = panelHttpHeartbeats.get(id);
    // Allow 75s grace while panel is inside 60s pairing_mode(), otherwise 35s (~2 missed 15s heartbeats)
    const timeoutMs = panelListeningConfirmed.get(id) ? 75000 : 35000;
    if (lastHttp && Date.now() - lastHttp < timeoutMs) return true;
    return false;
  }

  function markPanelHttpSeen(panelDbId) {
    panelHttpHeartbeats.set(Number(panelDbId), Date.now());
  }

  function confirmPanelListening(panelDbId, isListening = true) {
    panelListeningConfirmed.set(Number(panelDbId), Boolean(isListening));
  }

  function sendJsonSafe(ws, payload) {
    if (ws && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(payload));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function pushToUserApps(userId, payload) {
    if (!userId) return 0;
    const set = appSockets.get(Number(userId));
    if (!set) return 0;
    let count = 0;
    for (const ws of set) {
      if (sendJsonSafe(ws, payload)) count++;
    }
    return count;
  }

  function logClean(tag, detail) {
    console.log(`[${formatPKT(new Date().toISOString())}] ${tag} | ${detail}`);
  }

  function pushToAllAppSockets(payload) {
    let total = 0;
    for (const [, set] of appSockets.entries()) {
      for (const ws of set) {
        if (sendJsonSafe(ws, payload)) total++;
      }
    }
    const ev = payload?.event || payload?.cmd || 'EVENT';
    const pUid = payload?.panel_id || '';
    logClean(`📱 WS_NOTIFY`, `${ev}${pUid ? ` (${pUid})` : ''} -> delivered to ${total} app(s)`);
    return total;
  }

  function pushToPanelMembers(panelId, payload, extraUserId = null) {
    const memberIds = new Set(getPanelMemberUserIds(panelId));
    if (extraUserId) memberIds.add(Number(extraUserId));
    let total = 0;
    for (const uid of memberIds) {
      total += pushToUserApps(uid, payload);
    }
    const ev = payload?.event || payload?.cmd || 'EVENT';
    const pUid = payload?.panel_id || `Panel#${panelId}`;
    const extra = payload?.sensor_address
      ? ` | Sensor: ${payload.sensor_address}${payload.sensor_name ? ` (${payload.sensor_name})` : ''}${payload.battery_percent !== undefined ? ` | Batt: ${payload.battery_percent}%` : ''}`
      : '';
    logClean(`📱 WS_PUSH`, `${ev} | Panel: ${pUid}${extra} -> ${total} app(s)`);
    return total;
  }

  function sendCommandToPanel(panelIdOrUid, cmdPayload) {
    const panel = findPanelByIdentifier(panelIdOrUid);
    if (!panel) return { delivered: false, reason: 'Panel not found' };
    const ws = panelSockets.get(panel.id);
    if (!ws || ws.readyState !== 1) {
      return { delivered: false, panel, reason: 'Panel WebSocket is not connected' };
    }
    const ok = sendJsonSafe(ws, cmdPayload);
    return { delivered: ok, panel };
  }

  function clearPairingTimer(panelDbId) {
    const existing = pairingTimers.get(panelDbId);
    if (existing) {
      clearTimeout(existing);
      pairingTimers.delete(panelDbId);
    }
    panelListeningConfirmed.delete(Number(panelDbId));
  }

  function startPairingSession(panel, timeoutSec = 60, requestedByUserId = null) {
    clearPairingTimer(panel.id);
    const sec = Math.max(10, Math.min(180, Number(timeoutSec) || 60));
    const cmd = {
      cmd: 'ENTER_PAIRING_MODE',
      panel_id: panel.panel_uid,
      timeout_sec: sec,
      timestamp: Math.floor(Date.now() / 1000),
    };

    const delivered = sendCommandToPanel(panel.id, cmd).delivered;
    const hardwareOnline = delivered || isHardwarePanelOnline(panel.id);
    if (delivered) {
      panelListeningConfirmed.set(Number(panel.id), true);
    }

    // 60s safety timeout on server side (Section 4.1 Safety Timeout)
    const timer = setTimeout(() => {
      pairingTimers.delete(panel.id);
      panelListeningConfirmed.delete(Number(panel.id));
      const timeoutEvent = {
        event: 'PAIRING_TIMEOUT',
        panel_id: panel.panel_uid,
        panel_db_id: panel.id,
        timestamp: Math.floor(Date.now() / 1000),
      };
      pushToPanelMembers(panel.id, timeoutEvent, requestedByUserId);
      sendCommandToPanel(panel.id, {
        cmd: 'EXIT_PAIRING_MODE',
        panel_id: panel.panel_uid,
        timestamp: Math.floor(Date.now() / 1000),
      });
      broadcastSseUpdate('pairing_timeout', { panelId: panel.id });
    }, sec * 1000);

    pairingTimers.set(panel.id, timer);
    broadcastSseUpdate('pairing_mode_started', { panelId: panel.id, panelUid: panel.panel_uid, timeoutSec: sec });

    return {
      ok: true,
      panelId: panel.id,
      panelUid: panel.panel_uid,
      panelConnected: hardwareOnline,
      panelListening: Boolean(panelListeningConfirmed.get(Number(panel.id))),
      expires_in: sec,
    };
  }

  function exitPairingSession(panel) {
    if (!panel) return;
    clearPairingTimer(panel.id);
    sendCommandToPanel(panel.id, {
      cmd: 'EXIT_PAIRING_MODE',
      panel_id: panel.panel_uid,
      timestamp: Math.floor(Date.now() / 1000),
    });
    broadcastSseUpdate('pairing_mode_exited', { panelId: panel.id });
  }

  // Handle Panel -> Server EVENT: SENSOR_PAIRED (Section 5 #3 + Exclusivity + Anti-Overwrite)
  function handleSensorPairedEvent(panel, msg) {
    const newHex = normalizeHexAddress(msg.sensor_address);
    if (!newHex) {
      return { ok: false, error: 'Invalid 8-bit sensor_address (must be 0x01 to 0xFE).' };
    }
    const prevHex = normalizeHexAddress(msg.previous_address);
    const prevMainHex = normalizeHexAddress(msg.previous_main_address);
    const curMainHex = normalizeHexAddress(msg.main_address || panel.main_address);

    // Stop pairing timeout timer since a real RF sensor packet arrived
    clearPairingTimer(panel.id);

    const now = new Date().toISOString();
    const volt = msg.battery_voltage !== undefined ? normalizeBatteryVoltage(msg.battery_voltage) : 9.0;
    const pct = voltageToPercentage(volt);

    if (msg.main_address !== undefined && msg.main_address !== null) {
      const mainHex = String(msg.main_address).trim();
      if (mainHex) {
        db.prepare('UPDATE panels SET main_address = ?, link_address_32bit = COALESCE(link_address_32bit, ?) WHERE id = ?').run(
          mainHex,
          mainHex,
          panel.id
        );
        panel.main_address = mainHex;
      }
    }

    // Issue #3: Enforce strict 1-sensor-to-1-panel exclusivity across all active panels
    if (prevMainHex && prevHex && (!curMainHex || prevMainHex !== curMainHex)) {
      const otherPanels = db
        .prepare("SELECT id, panel_uid, panel_name, main_address FROM panels WHERE id != ? AND user_id IS NOT NULL AND status != 'Deleted'")
        .all(panel.id);
      const foreignPanel = otherPanels.find((op) => normalizeHexAddress(op.main_address) === prevMainHex);
      if (foreignPanel) {
        const foreignSensor = db
          .prepare("SELECT id, room_name, hex_address FROM sensors WHERE panel_id = ? AND UPPER(hex_address) = ? AND room_name IS NOT NULL AND TRIM(room_name) != ''")
          .get(foreignPanel.id, prevHex);
        if (foreignSensor) {
          const rejectMsg = `This sensor is already paired to another panel (${foreignPanel.panel_name} • ${foreignPanel.panel_uid}). Remove it from that panel first.`;
          writeAuditLog({
            actorName: `Panel ${panel.panel_uid} (RF)`,
            actorRole: 'System',
            actionType: 'SENSOR_PAIR_REJECTED',
            panelUid: panel.panel_uid,
            details: `Blocked cross-panel sensor pairing on ${panel.panel_uid}: sensor 0x${prevMainHex}:0x${prevHex} is already bound to ${foreignPanel.panel_uid} ("${foreignSensor.room_name}").`,
          });
          if (panel.user_id) {
            pushToPanelMembers(panel.id, {
              event: 'SENSOR_PAIR_REJECTED',
              panel_id: panel.panel_uid,
              panel_db_id: panel.id,
              reason: 'ALREADY_PAIRED_OTHER_PANEL',
              message: rejectMsg,
              other_panel_uid: foreignPanel.panel_uid,
              other_panel_name: foreignPanel.panel_name,
            });
          }
          return {
            ok: false,
            rejected: true,
            reason: 'ALREADY_PAIRED_OTHER_PANEL',
            message: rejectMsg,
            unpair_address: formatHexPrefixed(newHex),
          };
        }
      }
    }

    // Issue #2: NEVER silently overwrite an existing saved sensor on this panel
    let sensorRow = db
      .prepare('SELECT * FROM sensors WHERE panel_id = ? AND UPPER(hex_address) = ?')
      .get(panel.id, newHex);

    if (sensorRow && sensorRow.room_name && String(sensorRow.room_name).trim()) {
      const rejectMsg = `Sensor slot ${formatHexPrefixed(newHex)} is already paired as "${sensorRow.room_name}" on ${panel.panel_name}.`;
      if (panel.user_id) {
        pushToPanelMembers(panel.id, {
          event: 'SENSOR_PAIR_REJECTED',
          panel_id: panel.panel_uid,
          panel_db_id: panel.id,
          reason: 'ALREADY_PAIRED_THIS_PANEL',
          message: rejectMsg,
        });
      }
      return {
        ok: false,
        rejected: true,
        reason: 'ALREADY_PAIRED_THIS_PANEL',
        message: rejectMsg,
      };
    }

    // Only deduplicate an unnamed draft at prevHex (never delete a different saved sensor)
    if (prevHex && prevHex !== newHex) {
      db.prepare("DELETE FROM sensors WHERE panel_id = ? AND UPPER(hex_address) = ? AND (room_name IS NULL OR TRIM(room_name) = '')").run(panel.id, prevHex);
    }

    if (sensorRow) {
      // Update unnamed draft sensor row
      db.prepare('UPDATE sensors SET status = ?, battery_voltage = ?, battery_percent = ?, last_updated_at = ? WHERE id = ?').run(
        'Online',
        volt,
        pct,
        now,
        sensorRow.id
      );
      sensorRow = db.prepare('SELECT * FROM sensors WHERE id = ?').get(sensorRow.id);
    } else {
      const defaultFloor = db
        .prepare('SELECT id FROM floors WHERE panel_id = ? ORDER BY sort_order ASC LIMIT 1')
        .get(panel.id);
      const ins = db
        .prepare(`
          INSERT INTO sensors (panel_id, floor_id, hex_address, room_name, device_type, status, battery_voltage, battery_percent, last_test_result, paired_via, last_updated_at)
          VALUES (?, ?, ?, NULL, 'smoke', 'Online', ?, ?, 'Passed', 'physical_button', ?)
        `)
        .run(panel.id, defaultFloor ? defaultFloor.id : null, newHex, volt, pct, now);
      sensorRow = db.prepare('SELECT * FROM sensors WHERE id = ?').get(ins.lastInsertRowid);
    }

    const enriched = enrichSensor(sensorRow, panel.panel_uid);
    const floor = sensorRow.floor_id
      ? db.prepare('SELECT floor_name FROM floors WHERE id = ?').get(sensorRow.floor_id)
      : null;

    writeAuditLog({
      actorName: `Panel ${panel.panel_uid} (RF)`,
      actorRole: 'System',
      actionType: 'SENSOR_PAIRED_RF',
      panelUid: panel.panel_uid,
      details: `RF Sensor paired at address ${formatHexPrefixed(newHex)} (previous: ${formatHexPrefixed(prevMainHex || '00')}:${formatHexPrefixed(prevHex || '00')}) on ${panel.panel_uid}.`,
    });

    const eventPayload = {
      event: 'SENSOR_PAIRED',
      panel_id: panel.panel_uid,
      panel_db_id: panel.id,
      panel_name: panel.panel_name,
      main_address: msg.main_address || panel.main_address || null,
      sensor_id: sensorRow.id,
      sensor_uid: enriched.sensor_uid,
      sensor_address: formatHexPrefixed(newHex),
      hex_address: newHex,
      previous_address: formatHexPrefixed(prevHex || '00'),
      floor_name: floor ? floor.floor_name : 'Unassigned Floor',
      battery_voltage: volt,
      battery_percent: enriched.battery_percent,
      is_unlinked_panel: !panel.user_id,
      timestamp: Math.floor(Date.now() / 1000),
    };

    // Note: Persistent "Sensor Paired & Named" User & Admin notifications are dispatched once the user clicks
    // "Save Device" on FD-23 (PUT /api/sensors/:id), so pressing Back without saving leaves ZERO ghost notifications!
    if (panel.user_id) {
      pushToPanelMembers(panel.id, eventPayload);
    } else {
      pushToAllAppSockets(eventPayload);
    }
    broadcastSseUpdate('sensor_paired', eventPayload);
    return { ok: true, eventPayload };
  }

  // Handle Panel -> Server EVENT: ALARM_TRIGGERED (Section 5 #4 + Alarm Priority)
  function handleAlarmTriggeredEvent(panel, msg) {
    // Alarm Priority (Section 4.1): Abort pairing mode immediately if active!
    if (pairingTimers.has(panel.id)) {
      exitPairingSession(panel);
    }

    const hex = normalizeHexAddress(msg.sensor_address) || '01';
    const now = new Date().toISOString();
    const mainAddr =
      msg.main_address !== undefined && msg.main_address !== null && String(msg.main_address).trim()
        ? String(msg.main_address).trim()
        : panel.main_address || null;
    const hasVolt =
      msg.battery_voltage !== undefined &&
      msg.battery_voltage !== null &&
      !Number.isNaN(Number(msg.battery_voltage));
    const volt = hasVolt ? normalizeBatteryVoltage(msg.battery_voltage) : null;
    const pct = hasVolt ? voltageToPercentage(volt) : null;
    const sirenActive = msg.siren_active !== false;

    // Save main_address (DIP-switch address) to panels table in DB for future reference
    if (mainAddr) {
      db.prepare('UPDATE panels SET main_address = ?, link_address_32bit = ? WHERE id = ?').run(
        mainAddr,
        mainAddr,
        panel.id
      );
      panel.main_address = mainAddr;
    }

    let sensor = db
      .prepare('SELECT * FROM sensors WHERE panel_id = ? AND UPPER(hex_address) = ?')
      .get(panel.id, hex);

    // Issue #1: NEVER auto-create an "Unassigned" sensor or fire a Fire Alarm from an unsaved/discarded/removed sensor!
    if (!sensor || !sensor.room_name || !String(sensor.room_name).trim()) {
      console.log(
        `[ALARM_IGNORED] Panel ${panel.panel_uid} sensor 0x${hex} is unsaved/removed — suppressing alarm & requesting UNPAIR_SENSOR.`
      );
      return {
        ok: true,
        ignored: true,
        reason: 'UNSAVED_OR_REMOVED_SENSOR',
        unpair_address: formatHexPrefixed(hex),
        eventPayload: {
          event: 'ALARM_IGNORED',
          panel_id: panel.panel_uid,
          sensor_address: formatHexPrefixed(hex),
        },
      };
    }

    const enrichedSensor = enrichSensor(sensor, panel.panel_uid);
    const floor =
      sensor && sensor.floor_id
        ? db.prepare('SELECT floor_name FROM floors WHERE id = ?').get(sensor.floor_id)
        : null;

    const floorName = floor ? floor.floor_name : 'Unassigned Floor';
    // Resolve user's custom sensor name from DB by sensor_address (or fallback to combined sensor UID e.g. ASPNL000001-S02)
    const sensorName =
      sensor && sensor.room_name && sensor.room_name.trim()
        ? sensor.room_name.trim()
        : enrichedSensor
        ? enrichedSensor.display_name
        : `Sensor ${formatHexPrefixed(hex)}`;

    db.prepare("UPDATE panels SET status = 'In Alarm', last_seen_at = ?, offline_since = NULL WHERE id = ?").run(
      now,
      panel.id
    );
    if (sensor) {
      if (hasVolt) {
        db.prepare(
          "UPDATE sensors SET status = 'In Alarm', battery_voltage = ?, battery_percent = ?, last_updated_at = ? WHERE id = ?"
        ).run(volt, pct, now, sensor.id);
      } else {
        db.prepare("UPDATE sensors SET status = 'In Alarm', last_updated_at = ? WHERE id = ?").run(now, sensor.id);
      }
    }

    let incident = db
      .prepare("SELECT * FROM incidents WHERE panel_id = ? AND status != 'Closed' ORDER BY id DESC LIMIT 1")
      .get(panel.id);

    if (!incident && panel.user_id) {
      const nextNum = 2046 + db.prepare('SELECT COUNT(*) AS cnt FROM incidents').get().cnt;
      const incCode = `#INC-${nextNum}`;
      const ins = db
        .prepare(`
          INSERT INTO incidents (incident_code, panel_id, user_id, status, siren_silenced, ivr_call_status, push_sent, email_sent, raised_at)
          VALUES (?, ?, ?, 'New', ?, 'Not Used', 1, 1, ?)
        `)
        .run(incCode, panel.id, panel.user_id, sirenActive ? 0 : 1, now);
      incident = db.prepare('SELECT * FROM incidents WHERE id = ?').get(ins.lastInsertRowid);

      db.prepare(`
        INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
        VALUES (?, 'RF Panel Gateway', 'alarm_raised', ?, 'danger', ?)
      `).run(incident.id, `FIRE DETECTED: ${floorName} • ${sensorName} (Addr ${formatHexPrefixed(hex)})`, now);

      createAdminNotification({
        category: 'new_incident',
        title: `CRITICAL FIRE ALARM: ${incCode} (${panel.panel_name})`,
        body: `${floorName} • ${sensorName} (Addr ${formatHexPrefixed(hex)})`,
        incidentId: incident.id,
        panelId: panel.id,
        targetScreen: 'W-09',
      });

      writeHistoryEvent({
        panelId: panel.id,
        userId: panel.user_id,
        eventType: 'fire_alarm',
        title: 'Fire Alarm Triggered',
        locationText: `${floorName} • ${sensorName}`,
        outcomeText: 'Active',
        durationText: formatPKT(now),
      });

      writeAuditLog({
        actorName: `Panel ${panel.panel_uid} (RF)`,
        actorRole: 'System',
        actionType: 'ALARM_TRIGGERED_RF',
        incidentCode: incCode,
        panelUid: panel.panel_uid,
        details: `RF Fire Alarm received from ${panel.panel_uid} (${floorName} • ${sensorName} • Addr ${formatHexPrefixed(hex)}).`,
      });

      // Dispatch emergency Fire Alarm email to Primary Owner and all linked Secondary/Guest panel members
      const ownerRow = db.prepare('SELECT email, full_name FROM users WHERE id = ?').get(panel.user_id);
      const memberRows = db.prepare('SELECT member_email, member_name FROM panel_members WHERE panel_id = ?').all(panel.id);
      const recipients = new Map();
      if (ownerRow && ownerRow.email) {
        recipients.set(ownerRow.email.toLowerCase(), ownerRow.full_name || 'Homeowner');
      }
      for (const mr of memberRows) {
        if (mr.member_email && !recipients.has(mr.member_email.toLowerCase())) {
          recipients.set(mr.member_email.toLowerCase(), mr.member_name || 'Family Member');
        }
      }
      for (const [emailAddr, recName] of recipients.entries()) {
        sendFireAlarmEmail({
          to: emailAddr,
          recipientName: recName,
          incidentCode: incCode,
          panelUid: panel.panel_uid,
          panelName: panel.panel_name,
          city: panel.city || 'Lahore',
          floorName,
          sensorName,
          sensorAddress: formatHexPrefixed(hex),
          timestampPkt: formatPKT(now),
        }).catch(() => {});
      }
    } else if (incident) {
      // Guard ONLY against trailing duplicate RF packets from the same sensor within 6s of silencing
      const silencedMs = incident.siren_silenced_at
        ? new Date(incident.siren_silenced_at.endsWith('Z') ? incident.siren_silenced_at : incident.siren_silenced_at + 'Z').getTime()
        : 0;
      const sameSensorRow = db
        .prepare('SELECT id FROM incident_sensors WHERE incident_id = ? AND hex_address = ?')
        .get(incident.id, hex);
      const recentlySilenced =
        Boolean(incident.siren_silenced) &&
        silencedMs &&
        ((sameSensorRow && Date.now() - silencedMs < 6000) || Date.now() - silencedMs < 3500);
      if (recentlySilenced) {
        return { ok: true, ignored: true, skippedDuplicateAfterSilence: true };
      }
      const wasSilenced = Boolean(incident.siren_silenced);
      // Refresh raised_at to current trigger timestamp so Mobile Red Alert Screen (FD-29) always pops up & shows exact current PKT time
      db.prepare('UPDATE incidents SET siren_silenced = ?, raised_at = ? WHERE id = ?').run(sirenActive ? 0 : 1, now, incident.id);
      incident.raised_at = now;
      incident.siren_silenced = sirenActive ? 0 : 1;
      if (wasSilenced) {
        db.prepare(`
          INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
          VALUES (?, 'RF Panel Gateway', 'alarm_raised', ?, 'danger', ?)
        `).run(incident.id, `ALARM RE-TRIGGERED: ${floorName} • ${sensorName} (Addr ${formatHexPrefixed(hex)})`, now);
        // Send fresh Fire Alarm email on new trigger after previous silence
        const ownerRow = db.prepare('SELECT email, full_name FROM users WHERE id = ?').get(panel.user_id);
        const memberRows = db.prepare('SELECT member_email, member_name FROM panel_members WHERE panel_id = ?').all(panel.id);
        const recipients = new Map();
        if (ownerRow && ownerRow.email) recipients.set(ownerRow.email.toLowerCase(), ownerRow.full_name || 'Homeowner');
        for (const mr of memberRows) {
          if (mr.member_email && !recipients.has(mr.member_email.toLowerCase())) {
            recipients.set(mr.member_email.toLowerCase(), mr.member_name || 'Family Member');
          }
        }
        for (const [emailAddr, recName] of recipients.entries()) {
          sendFireAlarmEmail({
            to: emailAddr,
            recipientName: recName,
            incidentCode: incident.incident_code,
            panelUid: panel.panel_uid,
            panelName: panel.panel_name,
            city: panel.city || 'Lahore',
            floorName,
            sensorName,
            sensorAddress: formatHexPrefixed(hex),
            timestampPkt: formatPKT(now),
          }).catch(() => {});
        }
      }
    }

    if (incident) {
      const existsInInc = db
        .prepare('SELECT id FROM incident_sensors WHERE incident_id = ? AND hex_address = ?')
        .get(incident.id, hex);
      if (!existsInInc) {
        db.prepare(`
          INSERT INTO incident_sensors (incident_id, sensor_id, floor_name, room_name, hex_address, triggered_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(incident.id, sensor ? sensor.id : null, floorName, sensorName, hex, now);
      } else {
        db.prepare(`
          UPDATE incident_sensors SET floor_name = ?, room_name = ?, triggered_at = ? WHERE id = ?
        `).run(floorName, sensorName, now, existsInInc.id);
      }
    }

    const eventPayload = {
      event: 'ALARM_TRIGGERED',
      panel_id: panel.panel_uid,
      panel_db_id: panel.id,
      panel_name: panel.panel_name,
      main_address: mainAddr,
      city: panel.city || 'Lahore',
      sensor_id: sensor ? sensor.id : null,
      sensor_uid: enrichedSensor ? enrichedSensor.sensor_uid : `${panel.panel_uid}-S${hex}`,
      sensor_address: formatHexPrefixed(hex),
      sensor_name: sensorName,
      floor_name: floorName,
      device_type: sensor ? sensor.device_type || 'smoke' : 'smoke',
      battery_voltage: hasVolt ? volt : sensor?.battery_voltage ?? null,
      battery_percent: hasVolt ? pct : enrichedSensor?.battery_percent ?? null,
      siren_active: sirenActive,
      incident_id: incident ? incident.id : null,
      raised_at: incident ? incident.raised_at : now,
      raised_pkt: formatPKT(incident ? incident.raised_at : now),
      incident: incident && getFullIncident ? getFullIncident(incident.id) : null,
      timestamp: msg.timestamp || Math.floor(Date.now() / 1000),
    };

    if (panel.user_id) {
      createNotificationsForPanelMembers(panel.id, {
        panelUid: panel.panel_uid,
        eventType: 'fire_alarm',
        title: `🔥 FIRE ALARM! — ${panel.panel_name} (${panel.city || 'Lahore'})`,
        body: `${floorName} • ${sensorName} (${formatHexPrefixed(hex)}) triggered! Battery: ${eventPayload.battery_percent ?? '—'}%`,
        tone: 'danger',
        targetScreen: 'FD-29',
        meta: { incidentId: incident ? incident.id : null, panelId: panel.id, panelUid: panel.panel_uid },
      });
    }
    pushToPanelMembers(panel.id, eventPayload);
    sendPushToPanelMembers(panel.id, {
      title: `🔥 FIRE ALARM! — ${panel.panel_name} (${panel.city || 'Lahore'})`,
      body: `${floorName} • ${sensorName} (${formatHexPrefixed(hex)}) triggered! Battery: ${eventPayload.battery_percent ?? '—'}%`,
      channelId: 'fire-alerts-v2',
      priority: 'high',
      data: {
        targetScreen: 'FD-29',
        panelUid: panel.panel_uid,
        incidentId: incident ? incident.id : null,
      },
    }).catch(() => {});
    broadcastSseUpdate('fire_alarm_triggered', eventPayload);
    return { ok: true, eventPayload };
  }

  wss.on('connection', (ws, req) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const role = (parsedUrl.searchParams.get('role') || '').toLowerCase();

    // ------------------------------------------------------------------------
    // A. HARDWARE FIRE ALARM PANEL CONNECTION (ws://.../ws?role=panel&panel_id=...)
    // ------------------------------------------------------------------------
    if (role === 'panel') {
      const panelIdent = parsedUrl.searchParams.get('panel_id') || '';
      const panel = findPanelByIdentifier(panelIdent, true);
      if (!panel) {
        sendJsonSafe(ws, { event: 'ERROR', error: `Unregistered panel_id "${panelIdent}"` });
        ws.close(1008, 'Unknown panel_id');
        return;
      }

      panelSockets.set(panel.id, ws);
      const now = new Date().toISOString();
      db.prepare("UPDATE panels SET status = 'Working', offline_since = NULL, last_seen_at = ? WHERE id = ?").run(
        now,
        panel.id
      );

      logClean('🟢 WS_PANEL_CONNECTED', `Panel: ${panel.panel_uid}`);
      sendJsonSafe(ws, { event: 'PANEL_CONNECTED', panel_id: panel.panel_uid, status: 'Working' });

      pushToPanelMembers(panel.id, {
        event: 'PANEL_ONLINE',
        panel_id: panel.panel_uid,
        panel_db_id: panel.id,
        panel_name: panel.panel_name,
      });
      broadcastSseUpdate('panel_online', { panelId: panel.id, panelUid: panel.panel_uid });

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        const ev = String(msg.event || '').toUpperCase();
        logClean(`📡 WS_PANEL_EVENT`, `${ev || 'UNKNOWN'} | Panel: ${panel.panel_uid}${msg.sensor_address ? ` | Sensor: ${msg.sensor_address}` : ''}`);
        db.prepare('UPDATE panels SET last_seen_at = ? WHERE id = ?').run(new Date().toISOString(), panel.id);

        if (ev === 'PAIRING_MODE_ACTIVE') {
          panelListeningConfirmed.set(Number(panel.id), true);
          pushToPanelMembers(panel.id, {
            event: 'PAIRING_MODE_ACTIVE',
            panel_id: panel.panel_uid,
            panel_db_id: panel.id,
            expires_in: Number(msg.expires_in || 60),
          });
        } else if (ev === 'PAIRING_TIMEOUT') {
          clearPairingTimer(panel.id);
          pushToPanelMembers(panel.id, {
            event: 'PAIRING_TIMEOUT',
            panel_id: panel.panel_uid,
            panel_db_id: panel.id,
          });
        } else if (ev === 'SENSOR_PAIRED') {
          handleSensorPairedEvent(panel, msg);
        } else if (ev === 'ALARM_TRIGGERED') {
          handleAlarmTriggeredEvent(panel, msg);
        }
      });

      ws.on('close', () => {
        if (panelSockets.get(panel.id) === ws) {
          panelSockets.delete(panel.id);
          const offNow = new Date().toISOString();
          db.prepare("UPDATE panels SET status = 'Offline', offline_since = ?, last_seen_at = ? WHERE id = ?").run(
            offNow,
            offNow,
            panel.id
          );
          logClean('🔴 WS_PANEL_DISCONNECTED', `Panel: ${panel.panel_uid} -> Offline`);
          pushToPanelMembers(panel.id, {
            event: 'PANEL_OFFLINE',
            panel_id: panel.panel_uid,
            panel_db_id: panel.id,
            panel_name: panel.panel_name,
          });
          broadcastSseUpdate('panel_offline', { panelId: panel.id, panelUid: panel.panel_uid });
        }
      });
      return;
    }

    // ------------------------------------------------------------------------
    // B. MOBILE APP CONNECTION (ws://.../ws?role=app&user_id=...)
    // ------------------------------------------------------------------------
    if (role === 'app') {
      const userId = Number(parsedUrl.searchParams.get('user_id') || 0);
      if (!userId) {
        ws.close(1008, 'user_id required');
        return;
      }
      if (!appSockets.has(userId)) appSockets.set(userId, new Set());
      appSockets.get(userId).add(ws);
      logClean('📱 APP_CONNECTED', `User #${userId} (sockets: ${appSockets.get(userId).size})`);
      sendJsonSafe(ws, { event: 'WS_CONNECTED', user_id: userId });

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        const cmd = String(msg.cmd || '').toUpperCase();
        logClean('📲 APP_CMD', `${cmd || 'UNKNOWN'} | User #${userId} | Panel: ${msg.panel_id || msg.panel_db_id || '—'}`);
        const panel = findPanelByIdentifier(msg.panel_id || msg.panel_db_id);
        if (!panel) return;

        if (cmd === 'ENTER_PAIRING_MODE') {
          startPairingSession(panel, msg.timeout_sec || 60, userId);
        } else if (cmd === 'EXIT_PAIRING_MODE') {
          exitPairingSession(panel);
        } else if (cmd === 'RESET_SENSOR' && msg.sensor_address) {
          sendCommandToPanel(panel.id, {
            cmd: 'RESET_SENSOR',
            panel_id: panel.panel_uid,
            sensor_address: msg.sensor_address,
            timestamp: Math.floor(Date.now() / 1000),
          });
        } else if (cmd === 'SILENCE_SIREN') {
          sendCommandToPanel(panel.id, {
            cmd: 'SILENCE_SIREN',
            panel_id: panel.panel_uid,
            timestamp: Math.floor(Date.now() / 1000),
          });
        }
      });

      ws.on('close', () => {
        const set = appSockets.get(userId);
        if (set) {
          set.delete(ws);
          if (set.size === 0) appSockets.delete(userId);
        }
      });
      return;
    }

    ws.close(1008, 'Specify role=panel or role=app');
  });

  return {
    wss,
    startPairingSession,
    exitPairingSession,
    sendCommandToPanel,
    pushToUserApps,
    pushToAllAppSockets,
    pushToPanelMembers,
    handleSensorPairedEvent,
    handleAlarmTriggeredEvent,
    isPanelConnected: isHardwarePanelOnline,
    markPanelHttpSeen,
    confirmPanelListening,
    isPanelListening: (panelDbId) => Boolean(panelListeningConfirmed.get(Number(panelDbId))),
  };
}

module.exports = {
  attachWebSocketBridge,
  normalizeHexAddress,
  formatHexPrefixed,
};
