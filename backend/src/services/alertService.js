/**
 * Alert Service
 *
 * Core logic for Phase 3 (referenced early so routes can call it).
 * dispatchAlerts(event) — finds users in zone, deduplicates, sends FCM.
 * sendRetractionNotification(event) — sends a correction push to previous recipients.
 *
 * Turf.js is used for all geospatial containment checks:
 *   - polygon events: booleanPointInPolygon
 *   - radius events: booleanPointInPolygon on a buffered circle feature
 *
 * FCM is sent via firebase-admin in batches of 500 (FCM multicast limit).
 */

const booleanPointInPolygon = require('@turf/boolean-point-in-polygon').default;
const buffer = require('@turf/buffer').default;
const circle = require('@turf/circle').default;
const { point, polygon } = require('@turf/helpers');

const User = require('../models/User');
const AlertLog = require('../models/AlertLog');
const DisasterEvent = require('../models/DisasterEvent');
const initFirebase = require('../config/firebase');

// ── Severity → notification priority / channel mapping ────────────────────────
const SEVERITY_RANK = {
  Low: 0,
  Advisory: 0,
  Medium: 1,
  Watch: 1,
  High: 2,
  Warning: 2,
  Critical: 3,
  Emergency: 3,
};

const SEVERITY_CONFIG = {
  Low:       { androidPriority: 'normal', sound: 'default',          ttl: 86400, channelId: 'disaster_low_v2',      isMax: false },
  Advisory:  { androidPriority: 'normal', sound: 'default',          ttl: 86400, channelId: 'disaster_low_v2',      isMax: false },
  Medium:    { androidPriority: 'high',   sound: 'default',          ttl: 43200, channelId: 'disaster_medium_v2',   isMax: false },
  Watch:     { androidPriority: 'high',   sound: 'default',          ttl: 43200, channelId: 'disaster_medium_v2',   isMax: false },
  High:      { androidPriority: 'high',   sound: 'emergency_buzzer', ttl: 21600, channelId: 'disaster_high_v2',     isMax: false },
  Warning:   { androidPriority: 'high',   sound: 'emergency_buzzer', ttl: 21600, channelId: 'disaster_high_v2',     isMax: false },
  Critical:  { androidPriority: 'high',   sound: 'emergency_buzzer', ttl: 10800, channelId: 'disaster_critical_v2', isMax: true },
  Emergency: { androidPriority: 'high',   sound: 'emergency_buzzer', ttl: 10800, channelId: 'disaster_critical_v2', isMax: true },
};

const ALL_DEVICES_TOPIC = 'all_devices';

/**
 * Fetch ALL users with a valid FCM token.
 * When requireLocation is false (broadcast mode), includes devices without GPS coordinates.
 */
const fetchEligibleUsers = ({ requireLocation = true } = {}) => {
  const query = {
    isActive: true,
    notificationsEnabled: true,
    fcmToken: { $exists: true, $ne: null },
  };
  if (requireLocation) {
    query['lastKnownLocation.coordinates'] = { $exists: true, $ne: [] };
  }
  return User.find(query).lean();
};

/**
 * Build the Turf feature representing the event zone + buffer.
 * Returns a GeoJSON Feature<Polygon|MultiPolygon> or null on error.
 */
const buildZoneFeature = (event) => {
  try {
    if (event.zoneType === 'polygon') {
      const poly = polygon(event.polygon.coordinates);
      return event.bufferRadiusKm > 0
        ? buffer(poly, event.bufferRadiusKm, { units: 'kilometers' })
        : poly;
    }

    if (event.zoneType === 'radius') {
      const [lng, lat] = event.centre.coordinates;
      const circ = circle([lng, lat], event.radiusKm, { units: 'kilometers' });
      return event.bufferRadiusKm > 0
        ? buffer(circ, event.bufferRadiusKm, { units: 'kilometers' })
        : circ;
    }
  } catch (err) {
    console.error('[AlertService] Failed to build zone feature:', err.message);
  }
  return null;
};

/**
 * Returns true if the user's last known location falls inside the zone feature.
 */
const userIsInZone = (user, zoneFeature) => {
  const coords = user.lastKnownLocation?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return false;
  const [lng, lat] = coords;
  if (lng == null || lat == null) return false;
  const pt = point([lng, lat]);
  return booleanPointInPolygon(pt, zoneFeature);
};

const severityMeetsThreshold = (eventSeverity, userThreshold) => {
  const evRank = SEVERITY_RANK[eventSeverity] ?? 2;
  const userRank = SEVERITY_RANK[userThreshold || 'Low'] ?? 0;
  return evRank >= userRank;
};

/**
 * Build the FCM message payload for a given target (device token or topic) + event.
 */
const buildFcmPayload = (target, event, language = 'en') => {
  const cfg = SEVERITY_CONFIG[event.severity] || SEVERITY_CONFIG.High;

  const message = {
    notification: {
      title: `[${event.severity}] ${event.title}`,
      body: event.description || `${event.type} alert in your area. Stay safe.`,
    },
    data: {
      eventId: String(event._id),
      type: String(event.type || 'Other'),
      severity: String(event.severity || 'High'),
      safetyGuideId: event.safetyGuideId ? String(event.safetyGuideId) : '',
      language,
      sound: cfg.sound,
      isRetraction: 'false',
      broadcastToAll: event.broadcastToAll ? 'true' : 'false',
    },
    android: {
      priority: cfg.androidPriority,
      ttl: cfg.ttl * 1000, // FCM expects milliseconds
      notification: {
        channelId: cfg.channelId,
        sound: cfg.sound,
        priority: cfg.isMax ? 'max' : 'high',
        defaultVibrateTimings: false,
        vibrateTimingsMillis: cfg.isMax
          ? [0, 500, 200, 500, 200, 500]
          : [0, 300, 100, 300],
      },
    },
    apns: {
      headers: { 'apns-priority': cfg.isMax ? '10' : '5' },
      payload: {
        aps: {
          sound: cfg.sound + '.caf',
          'content-available': 1,
          'interruption-level': cfg.isMax ? 'critical' : 'time-sensitive',
        },
      },
    },
  };

  if (target.topic) {
    message.topic = target.topic;
  } else {
    message.token = target.token;
  }
  return message;
};

/**
 * Send FCM messages in batches of 500.
 * Returns { sent, failed, outcomes } where outcomes aligns 1:1 with messages.
 */
const sendFcmBatch = async (messages) => {
  const admin = initFirebase();
  if (!admin) {
    console.warn('[AlertService] Firebase not initialised — skipping FCM sends');
    return {
      sent: 0,
      failed: messages.length,
      outcomes: messages.map(() => ({ success: false, error: 'Firebase not initialised' })),
    };
  }

  const messaging = admin.messaging();
  let sent = 0;
  let failed = 0;
  const outcomes = [];

  for (let i = 0; i < messages.length; i += 500) {
    const batch = messages.slice(i, i + 500);
    try {
      const response = await messaging.sendEach(batch);
      sent += response.successCount;
      failed += response.failureCount;

      response.responses.forEach((r, idx) => {
        if (r.success) {
          outcomes.push({ success: true, messageId: r.messageId });
        } else {
          const errCode = r.error?.code || r.error?.message || 'unknown';
          console.warn(
            `[FCM] Failed for token [${batch[idx].token?.slice(0, 20)}…]: ${errCode}`
          );
          outcomes.push({ success: false, error: String(errCode) });
        }
      });
    } catch (err) {
      console.error('[FCM] Batch send error:', err.message);
      failed += batch.length;
      batch.forEach(() => outcomes.push({ success: false, error: err.message }));
    }
  }

  return { sent, failed, outcomes };
};

// ─────────────────────────────────────────────────────────────────────────────
// Main export: dispatchAlerts
// ─────────────────────────────────────────────────────────────────────────────
const dispatchAlerts = async (event, { force = false } = {}) => {
  const result = {
    usersTargeted: 0,
    alertsSent: 0,
    duplicatesSkipped: 0,
    failed: 0,
    topicBroadcastSent: false,
  };

  const isGlobalBroadcast =
    Boolean(event.broadcastToAll) ||
    (Array.isArray(event.targetDistricts) && event.targetDistricts.includes('All'));

  let targeted = [];
  if (isGlobalBroadcast) {
    const users = await fetchEligibleUsers({ requireLocation: false });
    targeted = users.filter((u) => severityMeetsThreshold(event.severity, u.alertThreshold));
  } else {
    const zoneFeature = buildZoneFeature(event);
    if (!zoneFeature) throw new Error('Could not build zone feature for event');
    const users = await fetchEligibleUsers({ requireLocation: true });
    targeted = users.filter(
      (u) =>
        userIsInZone(u, zoneFeature) &&
        severityMeetsThreshold(event.severity, u.alertThreshold)
    );
  }

  result.usersTargeted = targeted.length;

  // ── Topic broadcast for global alerts (reaches every subscribed device) ─────
  if (isGlobalBroadcast) {
    const admin = initFirebase();
    if (admin) {
      try {
        const topicPayload = buildFcmPayload({ topic: ALL_DEVICES_TOPIC }, event, 'en');
        await admin.messaging().send(topicPayload);
        result.topicBroadcastSent = true;
      } catch (err) {
        console.warn(`[AlertService] Topic broadcast (${ALL_DEVICES_TOPIC}) failed:`, err.message);
      }
    }
  }

  if (targeted.length === 0) {
    if (result.topicBroadcastSent) {
      await DisasterEvent.findByIdAndUpdate(event._id, {
        $inc: { alertsSentCount: 1 },
        $set: { lastAlertSentAt: new Date() },
      });
      result.alertsSent = 1;
    }
    return result;
  }

  // ── Deduplication: skip already-alerted users unless manual re-trigger (force) ─
  let fresh = targeted;
  if (!force) {
    const existingKeys = new Set(
      (
        await AlertLog.find({ eventId: event._id, deliveryStatus: 'sent' })
          .select('deduplicationKey')
          .lean()
      ).map((l) => l.deduplicationKey)
    );

    fresh = targeted.filter(
      (u) => !existingKeys.has(`${event._id}:${u._id}`)
    );
    result.duplicatesSkipped = targeted.length - fresh.length;
    if (fresh.length === 0) return result;
  }

  // ── Build FCM payloads ────────────────────────────────────────────────────
  const messages = fresh.map((u) =>
    buildFcmPayload({ token: u.fcmToken }, event, u.preferredLanguage || 'en')
  );

  // ── Send FCM ──────────────────────────────────────────────────────────────
  const { sent, failed, outcomes } = await sendFcmBatch(messages);
  result.alertsSent = sent + (result.topicBroadcastSent ? 1 : 0);
  result.failed = failed;

  // ── Persist AlertLog documents & prune invalid/expired FCM tokens ─────────
  const staleUserIds = [];
  const logOps = [];

  for (let idx = 0; idx < fresh.length; idx++) {
    const u = fresh[idx];
    const outcome = outcomes[idx] || { success: false };
    if (outcome.success) {
      const dedupKey = `${event._id}:${u._id}`;
      logOps.push({
        updateOne: {
          filter: { deduplicationKey: dedupKey },
          update: {
            $set: {
              eventId: event._id,
              userId: u._id,
              deduplicationKey: dedupKey,
              deliveryStatus: 'sent',
              fcmMessageId: outcome.messageId,
              severityAtSend: event.severity,
              userLocationAtSend: u.lastKnownLocation?.coordinates || [],
              payloadSnapshot: messages[idx]?.data,
              sentAt: new Date(),
            },
          },
          upsert: true,
        },
      });
    } else if (
      outcome.error &&
      (outcome.error.includes('registration-token-not-registered') ||
        outcome.error.includes('invalid-registration-token'))
    ) {
      staleUserIds.push(u._id);
    }
  }

  if (logOps.length > 0) {
    await AlertLog.bulkWrite(logOps, { ordered: false }).catch((err) => {
      console.warn('[AlertService] AlertLog bulkWrite notice:', err.message);
    });
  }

  if (staleUserIds.length > 0) {
    await User.updateMany(
      { _id: { $in: staleUserIds } },
      { $unset: { fcmToken: '' } }
    ).catch(() => {});
  }

  // Update event stats
  if (result.alertsSent > 0) {
    await DisasterEvent.findByIdAndUpdate(event._id, {
      $inc: { alertsSentCount: result.alertsSent },
      $set: { lastAlertSentAt: new Date() },
    });
  }

  return result;
};

// ─────────────────────────────────────────────────────────────────────────────
// sendRetractionNotification
// ─────────────────────────────────────────────────────────────────────────────
const sendRetractionNotification = async (event) => {
  const admin = initFirebase();
  if (!admin) return;

  if (event.broadcastToAll || (Array.isArray(event.targetDistricts) && event.targetDistricts.includes('All'))) {
    try {
      await admin.messaging().send({
        topic: ALL_DEVICES_TOPIC,
        notification: {
          title: '⚠️ Alert Retracted',
          body: event.correctionMessage || 'A previous disaster alert has been cancelled.',
        },
        data: {
          eventId: String(event._id),
          isRetraction: 'true',
          correctionMessage: event.correctionMessage || '',
        },
        android: { priority: 'high' },
      });
    } catch (err) {
      console.warn('[AlertService] Topic retraction failed:', err.message);
    }
  }

  // Find all users who were previously alerted for this event
  const logs = await AlertLog.find({ eventId: event._id, isRetraction: false })
    .populate('userId', 'fcmToken preferredLanguage name')
    .lean();

  const messages = logs
    .filter((l) => l.userId?.fcmToken)
    .map((l) => ({
      token: l.userId.fcmToken,
      notification: {
        title: '⚠️ Alert Retracted',
        body: event.correctionMessage || 'A previous disaster alert has been cancelled.',
      },
      data: {
        eventId: String(event._id),
        isRetraction: 'true',
        correctionMessage: event.correctionMessage || '',
      },
      android: {
        priority: 'high',
      },
    }));

  if (messages.length === 0) return;

  const { sent, failed } = await sendFcmBatch(messages);
  console.log(`[AlertService] Retraction push: ${sent} sent, ${failed} failed`);

  // Mark logs as retraction-sent
  await AlertLog.updateMany(
    { eventId: event._id, isRetraction: false },
    { $set: { isRetraction: true, retractionSentAt: new Date() } }
  );
};

module.exports = { dispatchAlerts, sendRetractionNotification };
