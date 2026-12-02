"""
Optional Windy.com Point Forecast API v2 Ingestor

Activates automatically when WINDY_POINT_FORECAST_KEY is set in the environment.
Note: Windy Map Forecast (embed2.html) uses a separate JWT token, whereas the
Windy Point Forecast REST API (POST https://api.windy.com/api/point-forecast/v2)
requires a Point Forecast API key. When absent, this client returns None so the
zero-cost Open-Meteo (ECMWF/GFS + GloFAS) ingestor provides numerical forecasts.
"""

import os
import math
import logging
from typing import Dict, Any, Optional

import requests
from dotenv import load_dotenv

load_dotenv()

logger = logging.getLogger(__name__)

WINDY_POINT_FORECAST_KEY = os.getenv("WINDY_POINT_FORECAST_KEY", "").strip()
WINDY_POINT_FORECAST_URL = "https://api.windy.com/api/point-forecast/v2"


class WindyIngestor:
    """Optional client for Windy Point Forecast API v2."""

    def __init__(self, api_key: Optional[str] = None, timeout: int = 12):
        self.api_key = (api_key or WINDY_POINT_FORECAST_KEY).strip()
        self.timeout = timeout

    @property
    def is_configured(self) -> bool:
        return bool(self.api_key and "your_" not in self.api_key)

    def fetch_point_forecast(
        self, lat: float, lon: float, model: str = "gfs"
    ) -> Optional[Dict[str, Any]]:
        """
        Fetches a point forecast from Windy.com if WINDY_POINT_FORECAST_KEY is set.
        Returns normalized latest metrics {temperature_c, wind_speed_kmh, rainfall_mm}
        or None if unconfigured/unavailable.
        """
        if not self.is_configured:
            return None

        payload = {
            "lat": round(lat, 4),
            "lon": round(lon, 4),
            "model": model,
            "parameters": ["temp", "wind", "precip"],
            "levels": ["surface"],
            "key": self.api_key,
        }
        try:
            resp = requests.post(
                WINDY_POINT_FORECAST_URL,
                json=payload,
                timeout=self.timeout,
            )
            if resp.status_code != 200:
                logger.info(
                    f"[WindyIngestor] Point Forecast HTTP {resp.status_code}: {resp.text[:120]}"
                )
                return None

            data = resp.json()
            temps_k = data.get("temp-surface") or []
            u_wind = data.get("wind_u-surface") or []
            v_wind = data.get("wind_v-surface") or []
            precip = data.get("past3hprecip-surface") or []

            temp_c = round(float(temps_k[0]) - 273.15, 1) if temps_k else None
            wind_kmh = None
            if u_wind and v_wind:
                speed_ms = math.hypot(float(u_wind[0]), float(v_wind[0]))
                wind_kmh = round(speed_ms * 3.6, 1)
            rain_mm = round(float(precip[0]), 2) if precip else 0.0

            return {
                "source": f"Windy.com ({model.upper()})",
                "temperature_c": temp_c,
                "wind_speed_kmh": wind_kmh,
                "rainfall_mm": rain_mm,
                "raw": data,
            }
        except requests.RequestException as exc:
            logger.info(f"[WindyIngestor] Point Forecast unavailable: {exc.__class__.__name__}")
            return None
