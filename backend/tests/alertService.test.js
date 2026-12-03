/**
 * Alert Service Unit Tests
 * Verifies NDMA severity support, broadcastToAll delivery (without GPS),
 * and FCM topic + token multicast dispatch.
 */

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockSend = jest.fn().mockResolvedValue('topic-msg-id');
const mockSendEach = jest.fn().mockImplementation(async (batch) => ({
  successCount: batch.length,
  failureCount: 0,
  responses: batch.map((_, idx) => ({ success: true, messageId: `msg-${idx}` })),
}));

jest.mock('../src/config/firebase', () =>
  jest.fn(() => ({
    messaging: () => ({
      send: mockSend,
      sendEach: mockSendEach,
    }),
  }))
);

const User = require('../src/models/User');
const DisasterEvent = require('../src/models/DisasterEvent');
const AlertLog = require('../src/models/AlertLog');
const alertService = require('../src/services/alertService');

let mongod;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
}, 30000);

afterEach(async () => {
  jest.clearAllMocks();
  await Promise.all([
    User.deleteMany({}),
    DisasterEvent.deleteMany({}),
    AlertLog.deleteMany({}),
  ]);
});

describe('alertService.dispatchAlerts', () => {
  it('delivers NDMA Emergency/Warning alerts to geo-fenced and broadcastToAll devices', async () => {
    // User 1: inside Delhi zone
    await User.create({
      name: 'Delhi Citizen',
      phone: '+919111111111',
      fcmToken: 'token-delhi-1',
      alertThreshold: 'Low',
      lastKnownLocation: { type: 'Point', coordinates: [77.1025, 28.7041] },
    });

    // User 2: no GPS yet, registered with FCM token
    await User.create({
      name: 'No GPS Citizen',
      phone: '+919222222222',
      fcmToken: 'token-nogps-2',
      alertThreshold: 'Medium',
    });

    const geoEvent = await DisasterEvent.create({
      title: 'Yamuna Flood Warning',
      type: 'Flood',
      severity: 'Warning',
      zoneType: 'radius',
      centre: { type: 'Point', coordinates: [77.1025, 28.7041] },
      radiusKm: 15,
      broadcastToAll: false,
      status: 'active',
    });

    const geoResult = await alertService.dispatchAlerts(geoEvent);
    expect(geoResult.usersTargeted).toBe(1);
    expect(geoResult.alertsSent).toBe(1);
    expect(mockSendEach).toHaveBeenCalledTimes(1);

    const broadcastEvent = await DisasterEvent.create({
      title: 'Nationwide Emergency Test',
      type: 'Storm',
      severity: 'Emergency',
      zoneType: 'radius',
      centre: { type: 'Point', coordinates: [77.1025, 28.7041] },
      radiusKm: 15,
      broadcastToAll: true,
      status: 'active',
    });

    const broadcastResult = await alertService.dispatchAlerts(broadcastEvent);
    expect(broadcastResult.usersTargeted).toBe(2);
    expect(broadcastResult.topicBroadcastSent).toBe(true);
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ topic: 'all_devices' }));
    expect(broadcastResult.alertsSent).toBe(3); // 2 tokens + 1 topic broadcast

    // Force re-trigger should bypass deduplication and re-send to all targeted users
    const retriggerResult = await alertService.dispatchAlerts(broadcastEvent, { force: true });
    expect(retriggerResult.duplicatesSkipped).toBe(0);
    expect(retriggerResult.alertsSent).toBe(3);
  });
});
