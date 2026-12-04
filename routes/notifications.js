const express = require('express');
const router = express.Router();
const Notification = require('../models/Notification');
const User = require('../models/User');
const { authenticateToken } = require('../middleware/auth');
const { sendPushNotificationToUser, isValidExpoToken } = require('../services/pushDispatcher');

router.use(authenticateToken);

// GET /api/notifications
router.get('/', async (req, res) => {
  try {
    const notifications = await Notification.find({
      $or: [
        { user: null },
        { user: req.user.id }
      ]
    }).sort({ createdAt: -1 }).limit(50).lean();

    res.json({ notifications });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/register-token — Persist Telecaller Mobile Device Push Token
router.post('/register-token', async (req, res) => {
  try {
    const { expoPushToken, devicePushToken, platform = 'android', deviceName = '' } = req.body || {};

    if (!expoPushToken && !devicePushToken) {
      return res.status(400).json({ error: 'expoPushToken or devicePushToken is required' });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (expoPushToken && isValidExpoToken(expoPushToken)) {
      const cleanToken = expoPushToken.trim();
      const filtered = (user.expo_push_tokens || []).filter((t) => t.token !== cleanToken);
      filtered.unshift({
        token: cleanToken,
        platform: String(platform || 'android'),
        deviceName: String(deviceName || ''),
        updatedAt: new Date()
      });
      user.expo_push_tokens = filtered.slice(0, 5);
    }

    if (devicePushToken) {
      const cleanDev = String(devicePushToken).trim();
      const filteredDev = (user.device_push_tokens || []).filter((t) => t.token !== cleanDev);
      filteredDev.unshift({
        token: cleanDev,
        platform: String(platform || 'android'),
        updatedAt: new Date()
      });
      user.device_push_tokens = filteredDev.slice(0, 5);
    }

    user.push_enabled = true;
    await user.save();

    res.json({
      success: true,
      registeredTokensCount: (user.expo_push_tokens || []).length,
      message: 'Mobile device push token registered for real-time screen-off alerts'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/notifications/register-token — Unregister on Logout
router.delete('/register-token', async (req, res) => {
  try {
    const { expoPushToken } = req.body || {};
    if (!expoPushToken) return res.json({ success: true });
    await User.updateOne(
      { _id: req.user.id },
      { $pull: { expo_push_tokens: { token: String(expoPushToken).trim() } } }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/test-push — Trigger High-Priority Push Test
router.post('/test-push', async (req, res) => {
  try {
    const targetId = req.body?.userId || req.user.id;
    const notif = await Notification.create({
      user: targetId,
      title: 'KisanConnect Push Verification',
      message: 'Real-time high-priority alerts active! New Meta leads will wake your device even when the screen is off.',
      type: 'NEW_LEAD'
    });

    const pushResult = await sendPushNotificationToUser({
      userId: targetId,
      title: notif.title,
      body: notif.message,
      data: { type: 'TEST_PUSH', screen: '/(telecaller)/dashboard' },
      channelId: 'lead-alerts-max'
    });

    res.json({ success: true, notification: notif, pushResult });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/notifications/:id/read
router.patch('/:id/read', async (req, res) => {
  try {
    const notif = await Notification.findById(req.params.id);
    if (!notif) return res.status(404).json({ error: 'Notification not found' });

    if (notif.user && notif.user.toString() !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }

    notif.read = true;
    await notif.save();
    res.json({ message: 'Marked as read' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/notifications/mark-all-read
router.patch('/mark-all-read', async (req, res) => {
  try {
    await Notification.updateMany(
      {
        $or: [{ user: null }, { user: req.user.id }],
        read: false
      },
      { read: true }
    );
    res.json({ message: 'All notifications marked as read' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
