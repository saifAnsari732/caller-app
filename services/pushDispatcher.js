const User = require('../models/User');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

function isValidExpoToken(token = '') {
  return typeof token === 'string' && /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/.test(token.trim());
}

/**
 * High-Priority Mobile Push Dispatcher (Expo Push -> FCM / APNs)
 * Uses priority: 'high' and 'lead-alerts-max' Android NotificationChannel
 * so alerts wake the device and chime even when the screen is off or app is closed.
 */
async function sendPushNotificationToUser({
  userId,
  title,
  body,
  data = {},
  channelId = 'lead-alerts-max',
  priority = 'high',
  sound = 'default'
}) {
  if (!userId || !title || !body) {
    return { sent: 0, skipped: true };
  }

  try {
    const user = await User.findById(userId)
      .select('name expo_push_tokens push_enabled')
      .lean();

    if (!user || user.push_enabled === false) {
      return { sent: 0, skipped: true };
    }

    const tokens = (user.expo_push_tokens || [])
      .map((t) => (typeof t === 'string' ? t : t?.token))
      .filter(isValidExpoToken);

    if (tokens.length === 0) {
      return { sent: 0, skipped: true, reason: 'No registered push token for user' };
    }

    const uniqueTokens = Array.from(new Set(tokens));
    const messages = uniqueTokens.map((to) => ({
      to,
      title: String(title).slice(0, 120),
      body: String(body).slice(0, 240),
      sound,
      priority,
      channelId,
      ttl: 86400,
      badge: 1,
      mutableContent: true,
      interruptionLevel: 'time-sensitive',
      data: {
        ...data,
        timestamp: new Date().toISOString()
      }
    }));

    const headers = {
      Accept: 'application/json',
      'Accept-Encoding': 'gzip, deflate',
      'Content-Type': 'application/json'
    };
    if (process.env.EXPO_ACCESS_TOKEN) {
      headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(messages),
      signal: controller.signal
    });
    clearTimeout(timeout);

    const result = await response.json().catch(() => ({}));
    const tickets = Array.isArray(result?.data) ? result.data : [];

    const deadTokens = [];
    tickets.forEach((ticket, idx) => {
      if (ticket?.status === 'error' && ticket?.details?.error === 'DeviceNotRegistered') {
        deadTokens.push(uniqueTokens[idx]);
      }
    });

    if (deadTokens.length > 0) {
      await User.updateOne(
        { _id: userId },
        { $pull: { expo_push_tokens: { token: { $in: deadTokens } } } }
      ).catch(() => {});
    }

    const okCount = tickets.filter((t) => t?.status === 'ok').length;
    if (okCount > 0) {
      await User.updateOne({ _id: userId }, { $set: { last_push_sent_at: new Date() } }).catch(() => {});
    }

    return { sent: okCount, attempted: uniqueTokens.length, tickets };
  } catch (err) {
    console.warn('[CallerBackend PushDispatcher] Warning:', err.message);
    return { sent: 0, error: err.message };
  }
}

module.exports = {
  sendPushNotificationToUser,
  isValidExpoToken
};
