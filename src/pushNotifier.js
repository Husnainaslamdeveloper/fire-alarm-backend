// ============================================================================
// Alert Shepherd — Remote Mobile Push Notification Dispatcher (Expo Push API)
// Delivers WhatsApp-style OS notifications even when the Android/iOS app is
// closed or in the background (uses stored ExponentPushToken[...] in SQLite).
// ============================================================================

const { db, getPanelMemberUserIds } = require('./db');
const { formatPKT, isRealExpoPushToken } = require('./utils');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

function getValidExpoTokensForUserIds(userIds = []) {
  const cleanIds = Array.from(new Set(userIds.map(Number).filter((id) => id > 0)));
  if (cleanIds.length === 0) return [];
  const placeholders = cleanIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT DISTINCT push_token FROM user_devices WHERE user_id IN (${placeholders}) AND push_token LIKE 'ExponentPushToken[%]'`
    )
    .all(...cleanIds);
  return rows.map((r) => r.push_token).filter((t) => isRealExpoPushToken(t));
}

function getAllValidExpoTokens() {
  const rows = db
    .prepare("SELECT DISTINCT push_token FROM user_devices WHERE push_token LIKE 'ExponentPushToken[%]'")
    .all();
  return rows.map((r) => r.push_token).filter((t) => isRealExpoPushToken(t));
}

async function dispatchExpoPush(tokens, { title, body, channelId = 'fire-alerts-v2', priority = 'high', data = {} }) {
  const cleanTokens = (tokens || []).filter((t) => isRealExpoPushToken(t));
  if (cleanTokens.length === 0) return { sent: 0 };
  const isFire = String(channelId || '').includes('fire-alerts');
  const resolvedChannel = isFire ? 'fire-alerts-v2' : channelId;
  const messages = cleanTokens.map((to) => ({
    to,
    title,
    body,
    sound: isFire ? 'siren.wav' : 'default',
    priority: 'high',
    ttl: isFire ? 120 : 60,
    channelId: resolvedChannel,
    data,
  }));

  try {
    const res = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Accept-encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(messages),
    });
    const json = await res.json().catch(() => ({}));
    const tickets = Array.isArray(json?.data) ? json.data : [];
    const errors = tickets
      .filter((t) => t && t.status === 'error')
      .map((t) => t.message || t.details?.error)
      .filter(Boolean);
    console.log(
      `[${formatPKT(new Date().toISOString())}] 🔔 REMOTE_PUSH | "${title}" -> ${cleanTokens.length} device(s) (HTTP ${res.status})${
        errors.length ? ` | ERR: ${errors.join('; ')}` : ' | OK'
      }`
    );
    return { sent: cleanTokens.length, response: json };
  } catch (err) {
    console.error(`[PUSH-ERROR] ${err.message}`);
    return { sent: 0, error: err.message };
  }
}

async function sendPushToPanelMembers(panelId, payload, extraUserId = null) {
  const memberIds = new Set(getPanelMemberUserIds(panelId));
  if (extraUserId) memberIds.add(Number(extraUserId));
  const tokens = getValidExpoTokensForUserIds(Array.from(memberIds));
  if (tokens.length === 0) return { sent: 0 };
  return dispatchExpoPush(tokens, payload);
}

async function sendPushToUser(userId, payload) {
  const tokens = getValidExpoTokensForUserIds([userId]);
  if (tokens.length === 0) return { sent: 0 };
  return dispatchExpoPush(tokens, payload);
}

async function sendPushToAllUsers(payload) {
  const tokens = getAllValidExpoTokens();
  if (tokens.length === 0) return { sent: 0 };
  return dispatchExpoPush(tokens, payload);
}

module.exports = {
  sendPushToPanelMembers,
  sendPushToUser,
  sendPushToAllUsers,
};
