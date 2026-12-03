import 'package:flutter/material.dart';
import '../../core/theme/app_theme.dart';
import '../../core/models/alert_model.dart';
import '../../core/services/audio_service.dart';
import '../../core/services/location_service.dart';
import '../../core/services/api_service.dart';
import '../../core/services/storage_service.dart';
import '../../core/localization/app_localizations.dart';
import '../../core/services/notification_service.dart';
import '../../core/widgets/shared_widgets.dart';
import 'dart:async';
import 'widgets/alarm_dialog.dart';

class AlertScreen extends StatefulWidget {
  final AppLocalizations localizations;

  const AlertScreen({super.key, required this.localizations});

  @override
  State<AlertScreen> createState() => _AlertScreenState();
}

class _AlertScreenState extends State<AlertScreen> {
  bool _isLoading = true;
  double _userLat = LocationService.defaultLat;
  double _userLng = LocationService.defaultLng;
  List<DisasterAlert> _activeAlerts = [];
  final Set<String> _shownAlarmIds = {};
  bool _isAlarmDialogOpen = false;

  DisasterAlert? get _activeAlert =>
      _activeAlerts.isNotEmpty ? _activeAlerts.first : null;

  String? _userId;
  Timer? _pollingTimer;
  String? _checkInStatus;
  bool _isSubmittingCheckIn = false;

  double? get _distanceKm {
    final coords = _activeAlert?.centreCoords;
    if (coords != null && coords.length >= 2) {
      return LocationService().calculateDistanceKm(
        _userLat,
        _userLng,
        coords[1],
        coords[0],
      );
    }
    return null;
  }

  Future<void> _handleCheckIn(String status) async {
    setState(() => _isSubmittingCheckIn = true);
    final selectedDistrict = await StorageService.getDistrict();
    final ok = await ApiService().submitCitizenCheckIn(
      status: status,
      lng: _userLng,
      lat: _userLat,
      district: selectedDistrict == 'All' ? 'Delhi' : selectedDistrict,
      eventId: _activeAlert?.id,
    );

    if (mounted) {
      setState(() {
        _isSubmittingCheckIn = false;
        if (ok) _checkInStatus = status;
      });

      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            status == 'safe'
                ? '✓ Status recorded: You are marked SAFE with local authorities.'
                : '⚠️ SOS Registered: Emergency rescue teams notified of your coordinates.',
          ),
          backgroundColor: status == 'safe'
              ? Colors.green.shade800
              : Colors.red.shade800,
          duration: const Duration(seconds: 4),
        ),
      );
    }
  }

  @override
  void initState() {
    super.initState();
    _initData();

    // Fallback: poll every 60 seconds for missed alerts
    _pollingTimer = Timer.periodic(
      const Duration(seconds: 60),
      (_) => _initData(),
    );

    // Listen for FCM-triggered refreshes
    NotificationService().onAlertReceived = () {
      if (mounted) _initData();
    };
    NotificationService().onUrgentAlertPush = (data) {
      final eventId = data['eventId']?.toString();
      if (eventId != null && eventId.isNotEmpty) {
        _shownAlarmIds.remove(eventId);
      }
      if (mounted) _initData();
    };
  }

  @override
  void dispose() {
    _pollingTimer?.cancel();
    NotificationService().onAlertReceived = null;
    NotificationService().onUrgentAlertPush = null;
    super.dispose();
  }

  void _presentAlarmIfNeeded(DisasterAlert alert) {
    if (!mounted || _isAlarmDialogOpen || _shownAlarmIds.contains(alert.id)) {
      return;
    }
    final sev = alert.severity.toLowerCase();
    if (sev == 'critical' || sev == 'emergency' || sev == 'high' || sev == 'warning') {
      _shownAlarmIds.add(alert.id);
      _isAlarmDialogOpen = true;
      AudioService().playEmergencyBuzzer();
      showDialog(
        context: context,
        barrierDismissible: false,
        builder: (_) => AlarmDialog(
          alert: alert,
          onDismiss: () {
            _isAlarmDialogOpen = false;
            if (mounted) setState(() {});
          },
        ),
      ).then((_) {
        _isAlarmDialogOpen = false;
      });
    }
  }

  Future<void> _initData() async {
    // Load cached alert immediately on cold start so UI never blocks behind network/GPS
    if (_activeAlerts.isEmpty) {
      final cached = await StorageService.getActiveAlert();
      if (cached != null && mounted) {
        setState(() {
          _activeAlerts = [cached];
          _isLoading = false;
        });
      }
    }

    // Run GPS lookup and active events fetch in parallel (GPS timeout capped at 4s)
    final locationFuture = LocationService()
        .getCurrentLocation()
        .timeout(const Duration(seconds: 4), onTimeout: () => null);
    final eventsFuture = ApiService().fetchActiveDisasterEventsOrNull();

    final events = await eventsFuture;
    if (events != null) {
      _activeAlerts = events;
      await StorageService.saveActiveAlert(
        _activeAlerts.isNotEmpty ? _activeAlerts.first : null,
      );
    } else if (_activeAlerts.isEmpty) {
      final cached = await StorageService.getActiveAlert();
      _activeAlerts = cached != null ? [cached] : [];
    }

    if (mounted) {
      setState(() => _isLoading = false);
      if (_activeAlerts.isNotEmpty) {
        _presentAlarmIfNeeded(_activeAlerts.first);
      }
    }

    final pos = await locationFuture;
    if (pos != null && mounted) {
      setState(() {
        _userLat = pos.latitude;
        _userLng = pos.longitude;
      });
    }

    // Register / sync device location and FCM token in background
    _userId = await StorageService.getUserId();
    if (_userId == null) {
      final lang = await StorageService.getLanguage();
      final fcmToken = await StorageService.getFcmToken();
      _userId = await ApiService().registerUser(
        phone:
            '+91${DateTime.now().millisecondsSinceEpoch % 9000000000 + 1000000000}',
        name: 'Citizen User',
        coordinates: [_userLng, _userLat],
        language: lang,
        fcmToken: fcmToken,
      );
      debugPrint('[AlertScreen] New user registered: $_userId');

      if (_userId != null) {
        await NotificationService().sendPendingToken(_userId!);
      }
    } else {
      await ApiService().sendLocationHeartbeat(_userId!, _userLng, _userLat);
      await NotificationService().sendPendingToken(_userId!);
      debugPrint('[AlertScreen] Location & token synced for $_userId');
    }
  }

  void _triggerSimulatedAlert() {
    final testAlert = DisasterAlert(
      id: 'sim_test_${DateTime.now().millisecondsSinceEpoch}',
      title: 'Flash Flood & Dam Overflow Warning',
      type: 'Flood',
      severity: 'Critical',
      description:
          'Severe water level rise detected. Evacuate low-lying river areas immediately and reach high ground.',
      zoneType: 'radius',
      centreCoords: [_userLng, _userLat],
      radiusKm: 15.0,
      bufferRadiusKm: 5.0,
      createdAt: DateTime.now(),
    );

    setState(() {
      _activeAlerts = [testAlert, ..._activeAlerts.where((a) => !a.id.startsWith('sim_test_'))];
    });

    AudioService().playEmergencyBuzzer();

    showDialog(
      context: context,
      barrierDismissible: false,
      builder: (_) => AlarmDialog(
        alert: testAlert,
        onDismiss: () {
          setState(() {});
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = widget.localizations;

    return Scaffold(
      backgroundColor: AppTheme.background,
      body: _isLoading
          ? const Center(
              child: CircularProgressIndicator(color: AppTheme.deepBlue),
            )
          : SingleChildScrollView(
              padding: const EdgeInsets.only(
                bottom: 120,
              ), // For floating nav bar
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  // 1. Gradient Header & 2. GPS Card overlapping
                  Stack(
                    clipBehavior: Clip.none,
                    alignment: Alignment.bottomCenter,
                    children: [
                      Padding(
                        padding: const EdgeInsets.only(bottom: 24),
                        child: GradientHeader(
                          title: t.translate('app_name'),
                          leading: ClipRRect(
                            borderRadius: BorderRadius.circular(6),
                            child: Image.asset(
                              'assets/RaksaSetu.png',
                              width: 32,
                              height: 32,
                              fit: BoxFit.contain,
                            ),
                          ),
                          trailing: GestureDetector(
                            onTap: _initData,
                            child: Container(
                              padding: const EdgeInsets.all(8),
                              decoration: BoxDecoration(
                                color: Colors.white.withValues(alpha: 0.1),
                                shape: BoxShape.circle,
                                border: Border.all(
                                  color: Colors.white.withValues(alpha: 0.2),
                                  width: 1,
                                ),
                              ),
                              child: const Icon(
                                Icons.refresh_rounded,
                                color: Colors.white,
                                size: 20,
                              ),
                            ),
                          ),
                        ),
                      ),
                      Positioned(
                        bottom: 0,
                        child: GlassGpsCard(
                          gpsText:
                              'GPS: ${_userLat.toStringAsFixed(4)}°N, ${_userLng.toStringAsFixed(4)}°E',
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 32),

                  // Padding for content
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        // 3. Hero card (Status)
                        if (_activeAlert != null) ...[
                          _buildActiveAlertCard(t),
                          if (_activeAlerts.length > 1) ...[
                            const SizedBox(height: 12),
                            ..._activeAlerts.skip(1).take(3).map(
                              (extra) => Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: SectionCard(
                                  child: Row(
                                    children: [
                                      const Icon(
                                        Icons.campaign_rounded,
                                        color: AppTheme.warningAmber,
                                        size: 20,
                                      ),
                                      const SizedBox(width: 10),
                                      Expanded(
                                        child: Column(
                                          crossAxisAlignment: CrossAxisAlignment.start,
                                          children: [
                                            Text(
                                              extra.title,
                                              style: const TextStyle(
                                                fontSize: 13,
                                                fontWeight: FontWeight.w700,
                                                color: AppTheme.textPrimary,
                                              ),
                                            ),
                                            Text(
                                              '${extra.severity} · ${extra.type}',
                                              style: const TextStyle(
                                                fontSize: 11,
                                                color: AppTheme.textSecondary,
                                              ),
                                            ),
                                          ],
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ] else ...[
                          _buildNormalStatusCard(t),
                        ],

                        const SizedBox(height: 16),

                        // 4. CITIZEN SITUATIONAL RESPONSE
                        SectionCard(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  const Icon(
                                    Icons.shield_outlined,
                                    size: 20,
                                    color: AppTheme.textPrimary,
                                  ),
                                  const SizedBox(width: 8),
                                  const Expanded(
                                    child: Text(
                                      'CITIZEN SITUATIONAL RESPONSE',
                                      style: TextStyle(
                                        fontSize: 12,
                                        fontWeight: FontWeight.w700,
                                        letterSpacing: 0.5,
                                      ),
                                    ),
                                  ),
                                  if (_checkInStatus != null)
                                    Container(
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 8,
                                        vertical: 4,
                                      ),
                                      decoration: BoxDecoration(
                                        color: _checkInStatus == 'safe'
                                            ? AppTheme.safeGreen.withValues(
                                                alpha: 0.1,
                                              )
                                            : AppTheme.dangerRed.withValues(
                                                alpha: 0.1,
                                              ),
                                        borderRadius: BorderRadius.circular(12),
                                      ),
                                      child: Text(
                                        _checkInStatus == 'safe'
                                            ? 'CONFIRMED SAFE'
                                            : 'HELP REQUESTED',
                                        style: TextStyle(
                                          fontSize: 10,
                                          fontWeight: FontWeight.w700,
                                          color: _checkInStatus == 'safe'
                                              ? AppTheme.safeGreen
                                              : AppTheme.dangerRed,
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                              const SizedBox(height: 12),
                              const Text(
                                'Broadcast your immediate status to district authorities and emergency response teams with your current GPS location.',
                                style: TextStyle(
                                  fontSize: 14,
                                  color: AppTheme.textSecondary,
                                  height: 1.4,
                                ),
                              ),
                              const SizedBox(height: 20),
                              Row(
                                children: [
                                  Expanded(
                                    child: PillButton(
                                      label: 'I AM SAFE',
                                      icon: Icons.check_circle_outline,
                                      style: PillButtonStyle.green,
                                      onPressed: _isSubmittingCheckIn
                                          ? null
                                          : () => _handleCheckIn('safe'),
                                    ),
                                  ),
                                  const SizedBox(width: 12),
                                  Expanded(
                                    child: PillButton(
                                      label: 'NEED HELP',
                                      icon: Icons.warning_amber_rounded,
                                      style: PillButtonStyle.red,
                                      onPressed: _isSubmittingCheckIn
                                          ? null
                                          : () => _handleCheckIn('need_help'),
                                    ),
                                  ),
                                ],
                              ),
                            ],
                          ),
                        ),

                        const SizedBox(height: 16),

                        // 5. HEAVY BUZZER TEST
                        SectionCard(
                          backgroundColor: AppTheme.inkNavy,
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              const Row(
                                children: [
                                  Icon(
                                    Icons.volume_up_outlined,
                                    size: 20,
                                    color: AppTheme.surface,
                                  ),
                                  SizedBox(width: 8),
                                  Text(
                                    'HEAVY BUZZER TEST',
                                    style: TextStyle(
                                      fontSize: 12,
                                      fontWeight: FontWeight.w700,
                                      letterSpacing: 0.5,
                                      color: AppTheme.surface,
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 12),
                              const Text(
                                'Test the full-screen emergency alert modal with continuous high-volume siren buzzer.',
                                style: TextStyle(
                                  fontSize: 14,
                                  color: AppTheme.textSecondary,
                                  height: 1.4,
                                ),
                              ),
                              const SizedBox(height: 20),
                              SizedBox(
                                width: double.infinity,
                                child: PillButton(
                                  label: 'SIMULATE EMERGENCY ALARM',
                                  icon: Icons
                                      .sensors_rounded, // closest to sound wave graphic
                                  style: PillButtonStyle.black,
                                  onPressed: _triggerSimulatedAlert,
                                ),
                              ),
                            ],
                          ),
                        ),

                        const SizedBox(height: 16),

                        // 6. INDIA DISASTER MANAGEMENT DIRECTIVE
                        SectionCard(
                          backgroundColor: const Color(
                            0xFF8B9CB6,
                          ).withValues(alpha: 0.15), // soft blue-grey
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  const Icon(
                                    Icons.cloud_off_rounded,
                                    size: 24,
                                    color: AppTheme.textPrimary,
                                  ),
                                  const SizedBox(width: 12),
                                  const Expanded(
                                    child: Text(
                                      'INDIA DISASTER MANAGEMENT DIRECTIVE',
                                      style: TextStyle(
                                        fontSize: 12,
                                        fontWeight: FontWeight.w700,
                                        color: AppTheme.textPrimary,
                                      ),
                                    ),
                                  ),
                                  Container(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 10,
                                      vertical: 4,
                                    ),
                                    decoration: BoxDecoration(
                                      color: Colors.black.withValues(
                                        alpha: 0.05,
                                      ),
                                      borderRadius: BorderRadius.circular(12),
                                    ),
                                    child: const Text(
                                      '100% Offline',
                                      style: TextStyle(
                                        fontSize: 10,
                                        fontWeight: FontWeight.w600,
                                        color: AppTheme.textPrimary,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 12),
                              const Text(
                                'All predefined safety guides and emergency helpline dialers are stored 100% offline on your device. They remain operational during mobile data or electricity blackouts.',
                                style: TextStyle(
                                  fontSize: 14,
                                  color: AppTheme.textPrimary,
                                  height: 1.5,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
    );
  }

  Widget _buildNormalStatusCard(AppLocalizations t) {
    return SectionCard(
      backgroundColor: const Color(0xFFF0FDF4), // soft mint background
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: [
          // 3. Glowing orb with rings
          Container(
            width: 80,
            height: 80,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              border: Border.all(
                color: AppTheme.safeGreen.withValues(alpha: 0.2),
                width: 1,
              ),
              boxShadow: [
                BoxShadow(
                  color: AppTheme.safeGreen.withValues(alpha: 0.2),
                  blurRadius: 24,
                  spreadRadius: 4,
                ),
              ],
            ),
            child: Center(
              child: Container(
                width: 60,
                height: 60,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  border: Border.all(
                    color: AppTheme.safeGreen.withValues(alpha: 0.3),
                    width: 1,
                  ),
                ),
                child: Center(
                  child: Container(
                    width: 44,
                    height: 44,
                    decoration: const BoxDecoration(
                      shape: BoxShape.circle,
                      gradient: RadialGradient(
                        colors: [Color(0xFF4ADE80), AppTheme.safeGreen],
                      ),
                    ),
                    child: const Icon(
                      Icons.shield_outlined,
                      color: AppTheme.surface,
                      size: 24,
                    ),
                  ),
                ),
              ),
            ),
          ),
          const SizedBox(width: 20),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'Area Status: Normal',
                  style: TextStyle(
                    fontSize: 20,
                    fontWeight: FontWeight.w700,
                    color: AppTheme.textPrimary,
                  ),
                ),
                const SizedBox(height: 6),
                const Text(
                  'No active disaster threats detected in your location perimeter.',
                  style: TextStyle(
                    fontSize: 14,
                    color: AppTheme.textSecondary,
                    height: 1.4,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildActiveAlertCard(AppLocalizations t) {
    final alert = _activeAlert!;
    final sevLower = alert.severity.toLowerCase();
    final isCritical = sevLower == 'critical' || sevLower == 'emergency' || sevLower == 'high' || sevLower == 'warning';
    final color = isCritical ? AppTheme.dangerRed : AppTheme.warningAmber;

    return SectionCard(
      backgroundColor: color.withValues(alpha: 0.1),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: [
          Container(
            width: 80,
            height: 80,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              border: Border.all(color: color.withValues(alpha: 0.2), width: 1),
              boxShadow: [
                BoxShadow(
                  color: color.withValues(alpha: 0.2),
                  blurRadius: 24,
                  spreadRadius: 4,
                ),
              ],
            ),
            child: Center(
              child: Container(
                width: 60,
                height: 60,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  border: Border.all(
                    color: color.withValues(alpha: 0.3),
                    width: 1,
                  ),
                ),
                child: Center(
                  child: Container(
                    width: 44,
                    height: 44,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: color,
                    ),
                    child: const Icon(
                      Icons.warning_amber_rounded,
                      color: AppTheme.surface,
                      size: 24,
                    ),
                  ),
                ),
              ),
            ),
          ),
          const SizedBox(width: 20),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Area Status: ${alert.severity}',
                  style: const TextStyle(
                    fontSize: 20,
                    fontWeight: FontWeight.w700,
                    color: AppTheme.textPrimary,
                  ),
                ),
                if (_distanceKm != null) ...[
                  const SizedBox(height: 2),
                  Text(
                    '${_distanceKm!.toStringAsFixed(1)} km from threat perimeter',
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: color,
                    ),
                  ),
                ],
                const SizedBox(height: 6),
                Text(
                  alert.title,
                  style: const TextStyle(
                    fontSize: 14,
                    color: AppTheme.textSecondary,
                    height: 1.4,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 12),
                SizedBox(
                  width: double.infinity,
                  child: PillButton(
                    label: 'OPEN ALARM & SOLUTIONS',
                    icon: Icons.campaign_outlined,
                    style: PillButtonStyle.black,
                    onPressed: () {
                      AudioService().playEmergencyBuzzer();
                      showDialog(
                        context: context,
                        barrierDismissible: false,
                        builder: (_) => AlarmDialog(
                          alert: alert,
                          onDismiss: () => setState(() {}),
                        ),
                      );
                    },
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
