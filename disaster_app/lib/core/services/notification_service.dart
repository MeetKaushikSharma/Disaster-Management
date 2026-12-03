import 'dart:async';
import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'audio_service.dart';
import 'api_service.dart';
import 'storage_service.dart';

/// Top-level background message handler.
/// Must be a top-level function (not a class method) for Firebase Messaging.
@pragma('vm:entry-point')
Future<void> firebaseMessagingBackgroundHandler(RemoteMessage message) async {
  try {
    await Firebase.initializeApp();
  } catch (_) {}
  debugPrint('[NotificationService] Background message: ${message.messageId}');
}

class NotificationService {
  static final NotificationService _instance = NotificationService._internal();
  factory NotificationService() => _instance;
  NotificationService._internal();

  FirebaseMessaging? get _messaging {
    try {
      return FirebaseMessaging.instance;
    } catch (_) {
      return null;
    }
  }

  final FlutterLocalNotificationsPlugin _localNotifications =
      FlutterLocalNotificationsPlugin();

  bool _initialised = false;

  /// Callback invoked when a push notification triggers a new alert.
  /// Set this from the alert screen to force a refresh.
  VoidCallback? onAlertReceived;

  /// Callback invoked when an urgent foreground push arrives (Critical/Emergency/High/Warning).
  ValueChanged<Map<String, dynamic>>? onUrgentAlertPush;

  // ── Notification channels (Android) ────────────────────────────────────────
  static const _criticalChannel = AndroidNotificationChannel(
    'disaster_critical_v2',
    'Critical Disaster Alerts',
    description: 'Maximum-priority alerts that override Do Not Disturb',
    importance: Importance.max,
    playSound: true,
    sound: RawResourceAndroidNotificationSound('emergency_buzzer'),
    enableVibration: true,
  );

  static const _highChannel = AndroidNotificationChannel(
    'disaster_high_v2',
    'High Priority Alerts',
    description: 'High-priority disaster warnings',
    importance: Importance.high,
    playSound: true,
    sound: RawResourceAndroidNotificationSound('emergency_buzzer'),
    enableVibration: true,
  );

  static const _mediumChannel = AndroidNotificationChannel(
    'disaster_medium_v2',
    'Medium Priority Alerts',
    description: 'Medium-priority disaster advisories',
    importance: Importance.defaultImportance,
    playSound: true,
  );

  static const _lowChannel = AndroidNotificationChannel(
    'disaster_low_v2',
    'Low Priority Alerts',
    description: 'Low-priority disaster information',
    importance: Importance.low,
  );

  /// Initialise Firebase Messaging, request permissions, register channels,
  /// and set up foreground/tap handlers.
  Future<void> init() async {
    if (_initialised) return;

    final messaging = _messaging;

    if (kIsWeb) {
      if (messaging != null) {
        try {
          final settings = await messaging.requestPermission(
            alert: true,
            badge: true,
            sound: true,
          );
          debugPrint('[NotificationService] Web Permission: ${settings.authorizationStatus}');
          FirebaseMessaging.onMessage.listen(_handleForegroundMessage);
          FirebaseMessaging.onMessageOpenedApp.listen(_handleNotificationTap);
        } catch (e) {
          debugPrint('[NotificationService] Web messaging notice: $e');
        }
      }
      _initialised = true;
      return;
    }

    if (messaging == null) return;

    // Request notification permission (required on Android 13+ and iOS) with timeout
    try {
      final settings = await messaging.requestPermission(
        alert: true,
        badge: true,
        sound: true,
        criticalAlert: true,
        provisional: false,
      ).timeout(const Duration(seconds: 6));
      debugPrint('[NotificationService] Permission: ${settings.authorizationStatus}');
    } catch (e) {
      debugPrint('[NotificationService] Permission request notice: $e');
    }

    // Create Android notification channels
    try {
      final androidPlugin = _localNotifications
          .resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
      if (androidPlugin != null) {
        await androidPlugin.createNotificationChannel(_criticalChannel);
        await androidPlugin.createNotificationChannel(_highChannel);
        await androidPlugin.createNotificationChannel(_mediumChannel);
        await androidPlugin.createNotificationChannel(_lowChannel);
      }

      const androidSettings = AndroidInitializationSettings('@mipmap/ic_launcher');
      const initSettings = InitializationSettings(android: androidSettings);
      await _localNotifications.initialize(
        initSettings,
        onDidReceiveNotificationResponse: _onNotificationTap,
      ).timeout(const Duration(seconds: 4));
    } catch (e) {
      debugPrint('[NotificationService] Local notifications init notice: $e');
    }

    // Listen for foreground messages
    FirebaseMessaging.onMessage.listen(_handleForegroundMessage);

    // Handle notification tap when app was in background
    FirebaseMessaging.onMessageOpenedApp.listen(_handleNotificationTap);

    // Check if the app was opened from a terminated state via notification
    try {
      final initialMessage = await messaging.getInitialMessage().timeout(const Duration(seconds: 3));
      if (initialMessage != null) {
        debugPrint('[NotificationService] App opened from terminated notification');
        _handleNotificationTap(initialMessage);
      }
    } catch (e) {
      debugPrint('[NotificationService] getInitialMessage notice: $e');
    }

    // Get FCM token and subscribe to topic in background without blocking UI
    unawaited(_registerFcmToken());
    unawaited(
      messaging.subscribeToTopic('all_devices').timeout(const Duration(seconds: 6)).then((_) {
        debugPrint('[NotificationService] Subscribed to all_devices topic');
      }).catchError((Object e) {
        debugPrint('[NotificationService] Topic subscription notice: $e');
      }),
    );

    // Listen for token refreshes
    messaging.onTokenRefresh.listen((newToken) async {
      debugPrint('[NotificationService] FCM token refreshed');
      await _sendTokenToBackend(newToken);
      try {
        await messaging.subscribeToTopic('all_devices').timeout(const Duration(seconds: 6));
      } catch (_) {}
    });

    _initialised = true;
    debugPrint('[NotificationService] Initialised successfully');
  }

  // ── FCM Token Management ───────────────────────────────────────────────────

  Future<void> _registerFcmToken() async {
    try {
      final messaging = _messaging;
      if (messaging == null) return;
      final token = await messaging.getToken().timeout(const Duration(seconds: 8));
      if (token != null) {
        debugPrint('[NotificationService] FCM token: ${token.substring(0, 20)}…');
        await StorageService.setFcmToken(token);
        await _sendTokenToBackend(token);
      } else {
        debugPrint('[NotificationService] FCM token is null — will retry on refresh');
      }
    } catch (e) {
      debugPrint('[NotificationService] Failed to get FCM token: $e');
    }
  }

  Future<void> _sendTokenToBackend(String token) async {
    final userId = await StorageService.getUserId();
    if (userId == null) {
      debugPrint('[NotificationService] No userId yet — will send token after registration');
      await StorageService.setFcmToken(token);
      return;
    }
    await ApiService().updateFcmToken(userId, token);
  }

  /// Call this after user registration or app resume to ensure the FCM token is synced.
  Future<void> sendPendingToken(String userId) async {
    try {
      final messaging = _messaging;
      String? token;
      if (messaging != null) {
        token = await messaging.getToken().timeout(const Duration(seconds: 6));
      }
      token ??= await StorageService.getFcmToken();
      if (token != null && token.isNotEmpty) {
        await StorageService.setFcmToken(token);
        await ApiService().updateFcmToken(userId, token);
      }
    } catch (e) {
      debugPrint('[NotificationService] Failed to send pending token: $e');
    }
  }

  // ── Foreground Message Handling ────────────────────────────────────────────

  void _handleForegroundMessage(RemoteMessage message) {
    final data = message.data;
    final notification = message.notification;
    final severity = (data['severity'] ?? 'High').toString();
    final sevLower = severity.toLowerCase();
    final isCritical = sevLower == 'critical' || sevLower == 'emergency';
    final isHighOrWarning = sevLower == 'high' || sevLower == 'warning';
    final isMediumOrWatch = sevLower == 'medium' || sevLower == 'watch';
    final isRetraction = data['isRetraction'] == 'true';

    final title = notification?.title ??
        data['title']?.toString() ??
        (isRetraction ? '⚠️ Alert Retracted' : '[$severity] Disaster Alert');
    final body = notification?.body ??
        data['body']?.toString() ??
        data['correctionMessage']?.toString() ??
        'Emergency alert active in your area.';

    debugPrint('[NotificationService] Foreground message: $title');

    // Show local notification (only on non-web platforms)
    if (!kIsWeb) {
      final String channelId;
      if (isCritical) {
        channelId = 'disaster_critical_v2';
      } else if (isHighOrWarning) {
        channelId = 'disaster_high_v2';
      } else if (isMediumOrWatch) {
        channelId = 'disaster_medium_v2';
      } else {
        channelId = 'disaster_low_v2';
      }

      _localNotifications.show(
        message.hashCode,
        title,
        body,
        NotificationDetails(
          android: AndroidNotificationDetails(
            channelId,
            channelId.replaceAll('_', ' ').toUpperCase(),
            importance: isCritical ? Importance.max : Importance.high,
            priority: Priority.high,
            fullScreenIntent: isCritical,
            playSound: true,
          ),
        ),
        payload: json.encode(data),
      );
    }

    // Play emergency buzzer and surface urgent alarm modal for high-severity alerts
    if (!isRetraction && (isCritical || isHighOrWarning)) {
      AudioService().playEmergencyBuzzer();
      onUrgentAlertPush?.call(Map<String, dynamic>.from(data));
    }

    // Notify the alert screen to refresh
    onAlertReceived?.call();
  }

  // ── Notification Tap Handling ──────────────────────────────────────────────

  void _handleNotificationTap(RemoteMessage message) {
    debugPrint('[NotificationService] Notification tapped: ${message.data}');
    // Trigger alert screen refresh
    onAlertReceived?.call();
  }

  void _onNotificationTap(NotificationResponse response) {
    debugPrint('[NotificationService] Local notification tapped');
    onAlertReceived?.call();
  }
}
