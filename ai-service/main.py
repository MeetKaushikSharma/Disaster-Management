"""
AI Early Warning & Anomaly Detection Microservice â€” Delhi NCR Edition

FastAPI application that automates ingestion from OpenWeatherMap-backed IMD/CWC
streams for Delhi-NCR districts (Noida, Gautam Buddha Nagar, Ghaziabad, Faridabad,
Gurugram, Delhi), evaluates multivariate anomalies across flood, heatwave, and
storm hazard categories, and proposes actionable alerts to the Cloud Backend.
"""

import os
# Limit native BLAS/OpenMP thread arenas before importing NumPy/PyTorch/XGBoost
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("NUMEXPR_NUM_THREADS", "1")

import html
import asyncio
from datetime import datetime, timezone
from typing import Optional, Dict, Any, List
from contextlib import asynccontextmanager

from fastapi import FastAPI, BackgroundTasks, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
import requests
from dotenv import load_dotenv

load_dotenv()

from ingestors.imd_ingestor import ImdIngestor, DISTRICT_BASELINES
from ingestors.cwc_ingestor import CwcIngestor, RIVER_STATIONS
from ingestors.open_meteo_ingestor import OpenMeteoIngestor
from ingestors.windy_ingestor import WindyIngestor
from models.anomaly_detector import AnomalyDetector
from models.feature_engineer import FeatureEngineer
from engine.risk_rules import RiskEngine
from grid.delhi_ncr_grid import PRIMARY_STATIONS, NCR_BOUNDS
from grid.interpolator import SpatialInterpolator, LAYER_SCALES
from models.prediction_engine import PredictionEngine

# ── Configuration ─────────────────────────────────────────────────────────────
BACKEND_API_URL = os.getenv("BACKEND_API_URL", "http://localhost:5000/api")
SCAN_INTERVAL_SECONDS = int(os.getenv("SCAN_INTERVAL_SECONDS", "300"))
ANOMALY_THRESHOLD = float(os.getenv("ANOMALY_THRESHOLD", "0.55"))
RISK_ALERT_THRESHOLD = float(os.getenv("RISK_ALERT_THRESHOLD", "0.50"))
TELEGRAM_BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "")
ADMIN_CHAT_ID = os.getenv("ADMIN_CHAT_ID", "")

# Heatwave thresholds for Delhi-NCR (IMD standard: ≥40°C or ≥4.5°C above normal)
HEATWAVE_TEMP_C = float(os.getenv("HEATWAVE_TEMP_C", "40.0"))
HEATWAVE_DEVIATION_C = float(os.getenv("HEATWAVE_DEVIATION_C", "4.5"))

# In-memory status tracking
last_scan_info = {
    "timestamp": None,
    "districts_scanned": 0,
    "anomalies_detected": 0,
    "alerts_pushed": 0,
    "last_error": None,
}

imd_ingestor = ImdIngestor(state="Delhi NCR")
cwc_ingestor = CwcIngestor(state="Delhi NCR")
open_meteo_ingestor = OpenMeteoIngestor()
windy_ingestor = WindyIngestor()
feature_engineer = FeatureEngineer()
anomaly_detector = AnomalyDetector(anomaly_threshold=min(ANOMALY_THRESHOLD, RISK_ALERT_THRESHOLD))
risk_engine = RiskEngine(propose_threshold=min(ANOMALY_THRESHOLD, RISK_ALERT_THRESHOLD))
spatial_interpolator = SpatialInterpolator(p_power=2.0)
prediction_engine = PredictionEngine()

# In-memory caches for low-latency map and forecast queries
district_telemetry_cache: Dict[str, Dict[str, float]] = {}
district_history_cache: Dict[str, List[Dict[str, Any]]] = {d: [] for d in PRIMARY_STATIONS.keys()}
cached_predictions: List[Dict[str, Any]] = []
cached_grid_layers: Dict[str, List[Dict[str, Any]]] = {}


def normalize_hazard_type(raw_hazard: Optional[str]) -> str:
    """Maps descriptive AI hazard names to canonical backend DisasterEvent types."""
    if not raw_hazard:
        return "Flood"
    lower = raw_hazard.lower()
    if "flash" in lower:
        return "FlashFlood"
    if "flood" in lower or "river" in lower or "inundation" in lower:
        return "Flood"
    if "heat" in lower:
        return "Heatwave"
    if "storm" in lower or "wind" in lower or "squall" in lower:
        return "Storm"
    return raw_hazard


def bootstrap_district_history(district: str) -> List[Dict[str, Any]]:
    """
    Ensures at least 14 sequential telemetry records exist for `district`
    so both XGBoost (>=3) and PyTorch LSTM (>=12) run from scan #1.
    """
    existing = district_history_cache.get(district, [])
    if len(existing) >= 14:
        return existing

    station = PRIMARY_STATIONS.get(district)
    if not station:
        return existing

    try:
        om = open_meteo_ingestor.get_district_telemetry(
            district=district,
            lat=station["lat"],
            lon=station["lng"],
            rain_threshold_mm=station.get("rain_threshold_mm", 64.5),
            discharge_threshold_m3s=station.get("discharge_threshold_m3s", 150.0),
            forecast_days=7,
            past_days=7,
        )
        om_readings = feature_engineer.open_meteo_telemetry_to_readings(
            om,
            discharge_scale=station.get("discharge_scale", 10.0),
            base_river_level=station.get("normal_river_level", 200.0),
        )
        if len(om_readings) >= 12:
            district_history_cache[district] = om_readings + existing[-4:]
            return district_history_cache[district]
    except Exception as exc:
        print(f"[AI Service] Open-Meteo history bootstrap warning for {district}: {exc}")

    # Fallback: pad with baseline snapshots if offline so models can still execute
    base = DISTRICT_BASELINES.get(district, {"normal_rain": 8.0, "normal_temp": 33.0})
    normal_river = station.get("normal_river_level", 200.0)
    seed_rows = [
        {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "district": district,
            "rainfall_mm": float(base.get("normal_rain", 8.0)),
            "temperature_c": float(base.get("normal_temp", 33.0)),
            "wind_speed_kmh": 12.0,
            "river_level_m": float(normal_river),
        }
        for _ in range(14 - len(existing))
    ]
    district_history_cache[district] = seed_rows + existing
    return district_history_cache[district]


def _push_to_backend(endpoint: str, payload: dict, label: str = "") -> bool:
    """Helper: POST to backend API; returns True on success."""
    try:
        res = requests.post(f"{BACKEND_API_URL}{endpoint}", json=payload, timeout=8)
        if res.status_code in [200, 201]:
            return True
        print(f"[AI Service] Backend rejected {label} ({res.status_code}): {res.text[:200]}")
    except Exception as exc:
        print(f"[AI Service] Could not reach backend for {label}: {exc}")
    return False


async def run_scheduled_scan(surge_district: Optional[str] = None):
    """
    Executes a full detection cycle over all Delhi-NCR districts.

    For each district:
      1. Fetches live IMD (weather) + CWC (river gauge) data from OpenWeatherMap
      2. Runs multivariate anomaly scoring (flood + heatwave + storm)
      3. Applies rule-based risk engine to determine if alert proposals are warranted
      4. Pushes telemetry batch & alert proposals to backend MongoDB via REST API
    """
    global last_scan_info
    print(f"\n[AI Service] -- Starting scan at {datetime.now(timezone.utc).isoformat()} --")

    anomalies_found = 0
    alerts_pushed = 0
    readings_to_ingest = []

    for district, base in DISTRICT_BASELINES.items():
        is_surge = (district == surge_district) if surge_district else False

        # â”€â”€ Step 1: Fetch live OWM data â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
        imd_data = imd_ingestor.fetch_district_telemetry(district, simulate_surge=is_surge)
        cwc_info = RIVER_STATIONS.get(district, {
            "river": "Local River",
            "station": f"{district} Gauge",
            "warning_level": 50.0,
            "danger_level": 51.0,
            "normal_level": 48.0,
        })
        cwc_data = cwc_ingestor.fetch_gauge_reading(district, simulate_surge=is_surge)
        cwc_data["normal_level_m"] = cwc_info["normal_level"]

        temp_c = imd_data.get("temperature_c", 0.0)
        rain_mm = imd_data.get("rainfall_mm", 0.0)
        wind_kmh = imd_data.get("wind_speed_kmh", 0.0)
        humidity = imd_data.get("humidity_pct", 50)
        river_m = cwc_data.get("water_level_m", cwc_info["normal_level"])

        # Optional Windy Point Forecast enrichment when WINDY_POINT_FORECAST_KEY is set
        if not is_surge and windy_ingestor.is_configured:
            windy_pt = windy_ingestor.fetch_point_forecast(base["lat"], base["lng"])
            if windy_pt:
                if windy_pt.get("temperature_c") is not None:
                    temp_c = windy_pt["temperature_c"]
                    imd_data["temperature_c"] = temp_c
                if windy_pt.get("wind_speed_kmh") is not None:
                    wind_kmh = windy_pt["wind_speed_kmh"]
                    imd_data["wind_speed_kmh"] = wind_kmh
                if windy_pt.get("rainfall_mm") is not None and windy_pt["rainfall_mm"] > rain_mm:
                    rain_mm = windy_pt["rainfall_mm"]
                    imd_data["rainfall_mm"] = rain_mm

        # Ensure history buffer has 14+ steps for XGBoost + LSTM
        bootstrap_district_history(district)

        # Cache live telemetry reading for spatial interpolator & ML history
        district_telemetry_cache[district] = {
            "rainfall_mm": rain_mm,
            "temperature_c": temp_c,
            "wind_speed_kmh": wind_kmh,
            "river_level_m": river_m,
            "risk_score": 20.0,
        }
        district_history_cache[district].append({
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "district": district,
            "rainfall_mm": rain_mm,
            "temperature_c": temp_c,
            "wind_speed_kmh": wind_kmh,
            "river_level_m": river_m,
        })
        if len(district_history_cache[district]) > 72:
            district_history_cache[district] = district_history_cache[district][-72:]

        # â”€â”€ Step 2: Build telemetry batch for backend â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
        readings_to_ingest.extend([
            {
                "timestamp": imd_data["timestamp"],
                "state": imd_data["state"],
                "district": district,
                "stationId": imd_data["stationId"],
                "stationName": f"{district} IMD Weather Station",
                "location": {"type": "Point", "coordinates": imd_data["coordinates"]},
                "indicator": "rainfall_mm",
                "value": rain_mm,
                "unit": "mm",
                "source": "IMD+OWM",
                "isAnomaly": rain_mm > 50 or is_surge,
                "anomalyScore": 0.85 if is_surge else round(min(1.0, rain_mm / 80.0), 2),
            },
            {
                "timestamp": imd_data["timestamp"],
                "state": imd_data["state"],
                "district": district,
                "stationId": imd_data["stationId"],
                "stationName": f"{district} IMD Weather Station",
                "location": {"type": "Point", "coordinates": imd_data["coordinates"]},
                "indicator": "temperature_c",
                "value": temp_c,
                "unit": "°C",
                "source": "IMD+OWM",
                "isAnomaly": temp_c >= HEATWAVE_TEMP_C,
                "anomalyScore": round(min(1.0, max(0.0, (temp_c - 35.0) / 10.0)), 2),
            },
            {
                "timestamp": imd_data["timestamp"],
                "state": imd_data["state"],
                "district": district,
                "stationId": imd_data["stationId"],
                "stationName": f"{district} IMD Weather Station",
                "location": {"type": "Point", "coordinates": imd_data["coordinates"]},
                "indicator": "wind_speed_kmh",
                "value": wind_kmh,
                "unit": "km/h",
                "source": "IMD+OWM",
                "isAnomaly": wind_kmh >= 60,
                "anomalyScore": round(min(1.0, max(0.0, (wind_kmh - 30.0) / 60.0)), 2),
            },
            {
                "timestamp": cwc_data["timestamp"],
                "state": cwc_data["state"],
                "district": district,
                "stationId": cwc_data["stationId"],
                "stationName": cwc_data["stationName"],
                "location": {"type": "Point", "coordinates": imd_data["coordinates"]},
                "indicator": "river_level_m",
                "value": cwc_data["water_level_m"],
                "unit": "m",
                "warningLevel": cwc_data["warning_level_m"],
                "dangerLevel": cwc_data["danger_level_m"],
                "source": "CWC+OWM",
                "isAnomaly": cwc_data["is_above_warning"] or is_surge,
                "anomalyScore": 0.90 if cwc_data["is_above_danger"] else (0.70 if cwc_data["is_above_warning"] else 0.10),
            },
        ])

        # â”€â”€ Step 3: Anomaly Detection â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
        baseline_stats = {
            "rainfall": {"mean": base["normal_rain"], "std": 12.0},
            "river_level": {"mean": cwc_info["normal_level"], "std": 0.8},
            "temperature": {"mean": base["normal_temp"], "std": 3.5},
        }

        score, features, rec_sev, explanation = anomaly_detector.evaluate_telemetry(
            district, imd_data, cwc_data, baseline_stats
        )
        if district in district_telemetry_cache:
            district_telemetry_cache[district]["risk_score"] = round(score * 100.0, 1)

        # ── Step 4: Heatwave check (independent of flood score) ─────────────────
        heatwave_triggered = False
        if temp_c >= HEATWAVE_TEMP_C or (temp_c - base["normal_temp"]) >= HEATWAVE_DEVIATION_C:
            heatwave_triggered = True
            hw_score = round(min(1.0, 0.55 + (temp_c - HEATWAVE_TEMP_C) * 0.02), 2) if temp_c >= HEATWAVE_TEMP_C \
                else round(min(1.0, 0.55 + (temp_c - base["normal_temp"] - HEATWAVE_DEVIATION_C) * 0.03), 2)
            hw_sev = "Emergency" if temp_c >= 45.0 else ("Warning" if temp_c >= 42.0 else "Watch")
            hw_explanation = (
                f"IMD Heatwave condition: {district} temperature {temp_c}°C "
                f"(normal: {base['normal_temp']}°C, deviation: +{round(temp_c - base['normal_temp'], 1)}°C). "
                f"High humidity ({humidity}%) amplifies heat stress. "
                f"IMD heatwave criteria met (>= {HEATWAVE_TEMP_C}°C or >= {HEATWAVE_DEVIATION_C}°C above normal)."
            )
            hw_actions = [
                f"Issue IMD Heatwave advisory for {district}",
                "Activate cooling centres and public water kiosks",
                "Alert ASHA workers and community health volunteers",
                "Restrict outdoor labour between 11:00 AM - 4:00 PM",
                "Deploy mobile ORS distribution teams at transit hubs",
            ]
            hw_payload = {
                "state": base.get("state", imd_data.get("state", "Delhi NCR")),
                "district": district,
                "hazardType": "Heatwave",
                "score": hw_score,
                "threshold": ANOMALY_THRESHOLD,
                "recommendedSeverity": hw_sev,
                "suggestedCentre": imd_data["coordinates"],
                "suggestedRadiusKm": 20,
                "anomalyFeatures": [
                    {"indicator": "temperature_c", "currentValue": temp_c, "baselineMean": base["normal_temp"],
                     "deviationScore": round((temp_c - base["normal_temp"]) / 3.5, 2), "unit": "°C"},
                    {"indicator": "humidity_pct", "currentValue": humidity, "baselineMean": 55,
                     "deviationScore": round(max(0, (humidity - 55) / 20), 2), "unit": "%"},
                ],
                "explanation": hw_explanation,
                "suggestedActions": hw_actions,
            }
            if _push_to_backend("/ai-alerts/ingest", hw_payload, f"Heatwave alert for {district}"):
                alerts_pushed += 1
                anomalies_found += 1
                print(f"[AI Service] [OK] Heatwave alert pushed for {district} ({temp_c}°C, {hw_sev})")

        # â”€â”€ Step 5: Storm / High Wind check â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
        if wind_kmh >= 60:
            storm_score = round(min(1.0, 0.55 + (wind_kmh - 60) / 80.0), 2)
            storm_sev = "Emergency" if wind_kmh >= 100 else ("Warning" if wind_kmh >= 75 else "Watch")
            storm_explanation = (
                f"High wind speed detected in {district}: {wind_kmh} km/h. "
                f"Storm / squall conditions may disrupt power, transportation, and outdoor activities. "
                f"Combined with {rain_mm}mm rainfall."
            )
            storm_payload = {
                "state": base.get("state", "Delhi NCR"),
                "district": district,
                "hazardType": "Storm",
                "score": storm_score,
                "threshold": ANOMALY_THRESHOLD,
                "recommendedSeverity": storm_sev,
                "suggestedCentre": imd_data["coordinates"],
                "suggestedRadiusKm": 15,
                "anomalyFeatures": [
                    {"indicator": "wind_speed_kmh", "currentValue": wind_kmh, "baselineMean": 20,
                     "deviationScore": round(max(0, (wind_kmh - 20) / 30), 2), "unit": "km/h"},
                ],
                "explanation": storm_explanation,
                "suggestedActions": [
                    f"Issue storm warning advisory for {district}",
                    "Alert NDRF for preventive positioning",
                    "Coordinate with local authorities to secure loose structures",
                ],
            }
            if _push_to_backend("/ai-alerts/ingest", storm_payload, f"Storm alert for {district}"):
                alerts_pushed += 1
                anomalies_found += 1
                print(f"[AI Service] [OK] Storm alert pushed for {district} ({wind_kmh} km/h, {storm_sev})")

        # â”€â”€ Step 6: Flood / Rule-based Risk Assessment â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
        hazard_type = "FlashFlood" if rain_mm > 80 else "Flood"
        decision = risk_engine.evaluate_risk(
            district, hazard_type, score, rec_sev,
            imd_data.get("official_warning"), cwc_data
        )

        if decision["should_propose"]:
            anomalies_found += 1
            payload = {
                "state": base.get("state", imd_data.get("state", "Delhi NCR")),
                "district": district,
                "hazardType": hazard_type,
                "score": score,
                "threshold": ANOMALY_THRESHOLD,
                "recommendedSeverity": decision["final_severity"],
                "suggestedCentre": imd_data["coordinates"],
                "suggestedRadiusKm": 18 if decision["final_severity"] in ["Warning", "Emergency"] else 12,
                "anomalyFeatures": features,
                "explanation": explanation,
                "suggestedActions": decision["suggested_actions"],
            }
            if _push_to_backend("/ai-alerts/ingest", payload, f"Flood alert for {district}"):
                alerts_pushed += 1
                print(f"[AI Service] [OK] {hazard_type} alert pushed for {district} ({decision['final_severity']})")

    # â”€â”€ Step 7: Push telemetry batch to backend â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    if readings_to_ingest:
        ok = _push_to_backend(
            "/hazard-readings/batch",
            {"readings": readings_to_ingest},
            "batch telemetry"
        )
        print(f"[AI Service] Batch telemetry ({len(readings_to_ingest)} readings): {'OK' if ok else 'FAILED'}")

    # Step 8: ML Predictive Forecasting (XGBoost + LSTM Ensemble)
    global cached_predictions, cached_grid_layers
    try:
        predictions = prediction_engine.predict_all_districts(district_history_cache)
        cached_predictions = predictions

        # Sync composite risk score into telemetry cache before grid interpolation
        for pred in predictions:
            dist_name = pred["district"]
            comp_pct = round(pred.get("riskScores", {}).get("composite", 0.0) * 100.0, 1)
            if dist_name in district_telemetry_cache:
                district_telemetry_cache[dist_name]["risk_score"] = max(
                    district_telemetry_cache[dist_name].get("risk_score", 0.0),
                    comp_pct,
                )

        # Push forecast batch to backend
        _push_to_backend(
            "/heatmap/predictions/batch",
            {"predictions": predictions},
            "predictive forecasts"
        )

        # Step 9: Check for High-Risk Predictive Alerts
        for pred in predictions:
            if pred.get("shouldAlert", False):
                canonical_hazard = normalize_hazard_type(pred.get("dominantHazard"))
                preds_map = pred.get("predictions", {})
                anomaly_list = [
                    {
                        "indicator": ind,
                        "currentValue": float(val_obj.get("current", val_obj.get("value", 0.0))),
                        "baselineMean": float(val_obj.get("value", 0.0)),
                        "baselineStd": 0.0,
                        "deviationScore": 0.0,
                        "unit": "mm" if "rain" in ind else ("°C" if "temp" in ind else ("km/h" if "wind" in ind else "m")),
                    }
                    for ind, val_obj in preds_map.items()
                    if isinstance(val_obj, dict)
                ]
                pred_alert = {
                    "state": pred.get("state", "Delhi NCR"),
                    "district": pred["district"],
                    "hazardType": canonical_hazard,
                    "score": pred["riskScores"]["composite"],
                    "threshold": 0.60,
                    "recommendedSeverity": pred.get("predictedSeverity", "Warning"),
                    "suggestedCentre": pred.get("coordinates", [77.25, 28.58]),
                    "suggestedRadiusKm": 15,
                    "isPredictive": True,
                    "predictionHorizon": pred.get("predictionHorizon", "6h"),
                    "predictionDetails": preds_map,
                    "anomalyFeatures": anomaly_list,
                    "riskScores": pred.get("riskScores", {}),
                    "explanation": f"PREDICTIVE EARLY WARNING: {pred.get('explanation', '')}",
                    "suggestedActions": [
                        f"Deploy precautionary measures in {pred['district']} based on 6h ML forecast",
                        "Monitor real-time radar and automated sensor telemetry",
                        "Coordinate emergency response personnel staging",
                    ],
                }
                if _push_to_backend("/ai-alerts/ingest", pred_alert, f"Predictive alert for {pred['district']}"):
                    alerts_pushed += 1
                    anomalies_found += 1
                    print(f"[AI Service] Predictive Alert pushed for {pred['district']} (Composite Risk: {pred['riskScores']['composite']})")

        # Step 10: Precompute Multi-Layer Dense Heatmap Grids
        cached_grid_layers = spatial_interpolator.interpolate_all_layers(district_telemetry_cache)

    except Exception as ml_err:
        print(f"[AI Service] Error in ML prediction/interpolation step: {ml_err}")

    last_scan_info = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "districts_scanned": len(DISTRICT_BASELINES),
        "anomalies_detected": anomalies_found,
        "alerts_pushed": alerts_pushed,
        "last_error": None,
    }
    print(f"[AI Service] -- Scan complete: {len(DISTRICT_BASELINES)} districts, "
          f"{anomalies_found} anomalies, {alerts_pushed} alerts pushed --\n")


# â”€â”€ Background Worker Loop â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async def background_scheduler():
    while True:
        try:
            await run_scheduled_scan()
        except Exception as exc:
            last_scan_info["last_error"] = str(exc)
            print(f"[AI Service] Background worker error: {exc}")
        await asyncio.sleep(SCAN_INTERVAL_SECONDS)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Run an immediate scan on startup, then schedule repeating scans
    asyncio.create_task(background_scheduler())
    yield


# â”€â”€ FastAPI App â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
app = FastAPI(
    title="India Disaster Management â€” AI Anomaly Detection Service (Delhi NCR)",
    description=(
        "Live OWM-backed IMD/CWC telemetry ingestion for Delhi-NCR districts, "
        "multivariate anomaly detection across flood, heatwave, and storm hazards, "
        "and explainable early-warning alert proposals."
    ),
    version="3.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health():
    return {
        "status": "ok",
        "service": "AI Anomaly Detection Microservice v3.0",
        "region": "Delhi NCR",
        "backendUrl": BACKEND_API_URL,
        "anomalyThreshold": ANOMALY_THRESHOLD,
        "heatwaveTrigger": f">= {HEATWAVE_TEMP_C}°C or +{HEATWAVE_DEVIATION_C}°C above normal",
        "lastScan": last_scan_info,
    }


@app.post("/scan")
async def trigger_scan(background_tasks: BackgroundTasks, surge_district: Optional[str] = Query(None)):
    """Triggers an immediate anomaly scan across all Delhi-NCR districts."""
    background_tasks.add_task(run_scheduled_scan, surge_district)
    return {
        "success": True,
        "message": f"Scan task dispatched{f' with surge in {surge_district}' if surge_district else ''}.",
    }


class SurgeRequest(BaseModel):
    district: str
    hazardType: Optional[str] = "Flood"


@app.post("/simulate-surge")
async def simulate_surge(req: SurgeRequest):
    """Simulates an extreme hydrological surge for demonstration and training."""
    await run_scheduled_scan(surge_district=req.district)
    return {
        "success": True,
        "message": f"Extreme weather surge simulated and processed for {req.district}.",
        "district": req.district,
    }


@app.get("/telemetry/{district}")
def get_district_analysis(district: str):
    """Returns live telemetry snapshot and full anomaly calculation for a single district."""
    base = DISTRICT_BASELINES.get(district)
    if not base:
        return {"success": False, "message": f"District '{district}' not tracked. Available: {list(DISTRICT_BASELINES.keys())}"}

    imd_data = imd_ingestor.fetch_district_telemetry(district)
    cwc_info = RIVER_STATIONS.get(district, {
        "river": "Local River", "station": f"{district} Gauge",
        "warning_level": 50.0, "danger_level": 51.0, "normal_level": 48.0,
    })
    cwc_data = cwc_ingestor.fetch_gauge_reading(district)
    cwc_data["normal_level_m"] = cwc_info["normal_level"]

    baseline_stats = {
        "rainfall": {"mean": base["normal_rain"], "std": 12.0},
        "river_level": {"mean": cwc_info["normal_level"], "std": 0.8},
        "temperature": {"mean": base["normal_temp"], "std": 3.5},
    }

    score, features, rec_sev, explanation = anomaly_detector.evaluate_telemetry(
        district, imd_data, cwc_data, baseline_stats
    )

    temp_c = imd_data.get("temperature_c", 0.0)
    wind_kmh = imd_data.get("wind_speed_kmh", 0.0)
    heatwave = temp_c >= HEATWAVE_TEMP_C or (temp_c - base["normal_temp"]) >= HEATWAVE_DEVIATION_C

    return {
        "success": True,
        "district": district,
        "state": base.get("state", "Delhi NCR"),
        "anomalyScore": score,
        "recommendedSeverity": rec_sev,
        "explanation": explanation,
        "features": features,
        "heatwaveTriggered": heatwave,
        "currentTemp_c": temp_c,
        "currentWind_kmh": wind_kmh,
        "imdTelemetry": imd_data,
        "cwcTelemetry": cwc_data,
    }


# ── Heat Map & Predictions Endpoints ─────────────────────────────────────────

@app.get("/heatmap/layers")
def get_heatmap_layers():
    """Returns available layers, units, and scaling ranges for heat map renderers."""
    return {
        "success": True,
        "region": "Delhi NCR",
        "bounds": NCR_BOUNDS,
        "horizons": [
            {"id": "now", "label": "LIVE Now", "offsetHours": 0},
            {"id": "1h", "label": "+1 Hour", "offsetHours": 1},
            {"id": "3h", "label": "+3 Hours", "offsetHours": 3},
            {"id": "6h", "label": "+6 Hours", "offsetHours": 6},
        ],
        "layers": LAYER_SCALES,
    }


class TelegramNotifyRequest(BaseModel):
    title: str
    type: str
    severity: str
    district: Optional[str] = "Delhi"
    state: Optional[str] = "Delhi NCR"
    description: Optional[str] = ""
    broadcastToAll: Optional[bool] = False


@app.post("/telegram/notify")
def notify_telegram_admin(req: TelegramNotifyRequest):
    """Mirrors an admin-published alert notice to the configured Telegram admin chat."""
    if not TELEGRAM_BOT_TOKEN or not ADMIN_CHAT_ID or "your_" in TELEGRAM_BOT_TOKEN:
        return {"success": False, "skipped": True, "message": "Telegram bot not configured"}

    mode_label = "Global Broadcast (All Devices)" if req.broadcastToAll else "Geo-Fenced Zone"
    msg = (
        f"📢 <b>ADMIN ALERT PUBLISHED</b>\n"
        f"━━━━━━━━━━━━━━━━━━━━━━\n"
        f"<b>Title:</b> {html.escape(req.title)}\n"
        f"📍 <b>Location:</b> {html.escape(req.district or '')}, {html.escape(req.state or '')}\n"
        f"⚠️ <b>Hazard:</b> {html.escape(req.type)} | <b>Severity:</b> {html.escape(req.severity)}\n"
        f"📡 <b>Delivery:</b> {html.escape(mode_label)}\n"
    )
    if req.description:
        msg += f"\n📝 {html.escape(req.description[:400])}"

    try:
        resp = requests.post(
            f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage",
            json={"chat_id": ADMIN_CHAT_ID, "text": msg, "parse_mode": "HTML"},
            timeout=8,
        )
        return {"success": resp.status_code == 200, "statusCode": resp.status_code}
    except Exception as exc:
        return {"success": False, "message": str(exc)}


@app.get("/heatmap/grid")
def get_heatmap_grid(layer: str = "rainfall", horizon: str = "now"):
    """
    Returns dense interpolated grid points for the requested layer and horizon.
    Layers: 'rainfall' | 'temperature' | 'wind' | 'river' | 'risk'
    Horizons: 'now' | '1h' | '3h' | '6h'
    """
    horizon_weights = {"1h": 1.0 / 6.0, "3h": 0.5, "6h": 1.0}

    # If looking at future horizon, blend smoothly from live telemetry to 6h ML forecast
    if horizon in horizon_weights and cached_predictions:
        alpha = horizon_weights[horizon]
        station_values = {}
        for p in cached_predictions:
            d = p["district"]
            preds = p.get("predictions", {})
            live = district_telemetry_cache.get(d, {})
            st = PRIMARY_STATIONS.get(d, {"normal_river_level": 200.0, "danger_river_level": 202.0})

            if layer == "rainfall":
                v_now = live.get("rainfall_mm", 0.0)
                v_6h = preds.get("rainfall_mm", {}).get("value", v_now)
                station_values[d] = (1.0 - alpha) * v_now + alpha * v_6h
            elif layer == "temperature":
                v_now = live.get("temperature_c", 32.0)
                v_6h = preds.get("temperature_c", {}).get("value", v_now)
                station_values[d] = (1.0 - alpha) * v_now + alpha * v_6h
            elif layer == "wind":
                v_now = live.get("wind_speed_kmh", 12.0)
                v_6h = preds.get("wind_speed_kmh", {}).get("value", v_now)
                station_values[d] = (1.0 - alpha) * v_now + alpha * v_6h
            elif layer == "risk":
                v_now = live.get("risk_score", 20.0)
                v_6h = p.get("riskScores", {}).get("composite", 0.25) * 100.0
                station_values[d] = (1.0 - alpha) * v_now + alpha * v_6h
            else:  # river (% capacity)
                norm = st["normal_river_level"]
                dang = st["danger_river_level"]
                r_now = live.get("river_level_m", norm)
                r_6h = preds.get("river_level_m", {}).get("value", r_now)
                r_interp = (1.0 - alpha) * r_now + alpha * r_6h
                station_values[d] = max(0.0, min(100.0, ((r_interp - norm) / (dang - norm + 1e-4)) * 100.0))

        pts = spatial_interpolator.interpolate_layer(
            {d: station_values.get(d, 0.0) for d in PRIMARY_STATIONS.keys()},
            layer=layer,
        )
        return {
            "success": True,
            "layer": layer,
            "horizon": horizon,
            "isPredictive": True,
            "count": len(pts),
            "points": pts,
        }

    # Live 'now' grid from current cached layers
    if layer in cached_grid_layers:
        pts = cached_grid_layers[layer]
    else:
        layer_field_map = {
            "rainfall": ("rainfall_mm", 0.0),
            "temperature": ("temperature_c", 32.0),
            "wind": ("wind_speed_kmh", 12.0),
            "risk": ("risk_score", 20.0),
        }
        if layer in layer_field_map:
            field, default_val = layer_field_map[layer]
            station_vals = {
                d: district_telemetry_cache.get(d, {}).get(field, default_val)
                for d in PRIMARY_STATIONS.keys()
            }
        else:
            station_vals = {}
            for d, st in PRIMARY_STATIONS.items():
                norm = st["normal_river_level"]
                dang = st["danger_river_level"]
                actual = district_telemetry_cache.get(d, {}).get("river_level_m", norm)
                station_vals[d] = max(0.0, min(100.0, ((actual - norm) / (dang - norm + 1e-4)) * 100.0))

        pts = spatial_interpolator.interpolate_layer(station_vals, layer=layer)

    return {
        "success": True,
        "layer": layer,
        "horizon": "now",
        "isPredictive": False,
        "count": len(pts),
        "points": pts,
    }


@app.get("/predictions/forecast")
def get_predictions_forecast():
    """Returns 6-hour ensemble predictions with confidence intervals for all districts."""
    global cached_predictions
    if not cached_predictions:
        for d in PRIMARY_STATIONS.keys():
            bootstrap_district_history(d)
        cached_predictions = prediction_engine.predict_all_districts(district_history_cache)

    return {
        "success": True,
        "source": "prediction_engine_ensemble",
        "horizon": "6h",
        "predictions": cached_predictions,
    }


@app.get("/predictions/forecast/grid")
def get_prediction_grid():
    """Returns spatial grid interpolated on predicted composite risk scores."""
    if not cached_predictions:
        get_predictions_forecast()

    risk_map = {
        p["district"]: p.get("riskScores", {}).get("composite", 0.25) * 100.0
        for p in cached_predictions
    }
    pts = spatial_interpolator.interpolate_layer(risk_map, layer="risk")
    return {
        "success": True,
        "layer": "composite_predicted_risk",
        "horizon": "6h",
        "count": len(pts),
        "points": pts,
    }


if __name__ == "__main__":
    import uvicorn
    enable_reload = os.getenv("AI_RELOAD", "false").lower() == "true"
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=enable_reload)

