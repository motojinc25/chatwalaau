"""Weather tools for the Weather Agent (CTR-0027, PRP-0017).

Provides geocoding and weather data via Open-Meteo APIs (free, no API key required).
Tools are registered as MAF function tools: plain callables whose parameters carry
Annotated[..., Field(...)] metadata. MAF converts them to FunctionTool at build time,
and that plain-callable form is what makes them ``never_require`` (UDR-0161 D1) --
this module has never used a ``@tool`` decorator, and the sentence that said it did
contradicted a shipped decision (PRP-0185).
"""

from collections import OrderedDict
from dataclasses import asdict
import json
import logging
import threading
import time
from typing import Annotated

import httpx
from pydantic import Field

from app.weather.models import Coordinates, Location

logger = logging.getLogger(__name__)

# Open-Meteo API endpoints (free, no API key required)
GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search"
WEATHER_URL = "https://api.open-meteo.com/v1/forecast"

# PRP-0297 (UDR-0277 D1, CTR-0027 v4): one shared client for every weather call. Connections are kept and reused,
# so a call rarely needs a new TLS handshake or a new outbound port (App Service SNAT). Only setting up a connection
# (TCP connect or TLS handshake) is tried again, up to CONNECT_RETRIES times; every call is a read-only GET. The
# worst case (3 x 4 s connect + 10 s read) stays under the 30 s limit of POST /api/openui/query.
CONNECT_TIMEOUT = 4.0
READ_TIMEOUT = 10.0
CONNECT_RETRIES = 2
# PRP-0297 (UDR-0277 D2): successful city lookups are kept in this process for a day; failures are never kept.
GEOCODE_TTL_SECONDS = 24 * 60 * 60
GEOCODE_CACHE_MAX = 256

_client: httpx.Client | None = None
_client_lock = threading.Lock()
_geocode_cache: OrderedDict[tuple[str, str], tuple[float, Location]] = OrderedDict()
_geocode_lock = threading.Lock()


def _http() -> httpx.Client:
    """The shared weather HTTP client, created on first use."""
    global _client
    with _client_lock:
        if _client is None:
            _client = httpx.Client(
                timeout=httpx.Timeout(READ_TIMEOUT, connect=CONNECT_TIMEOUT),
                transport=httpx.HTTPTransport(retries=CONNECT_RETRIES),
            )
        return _client


def _get_json(url: str, params: dict) -> dict:
    response = _http().get(url, params=params)
    response.raise_for_status()
    return response.json()


def _geocode_city(city: str, country: str = "") -> Location:
    """Convert city name to coordinates (Open-Meteo geocoding API, kept for a day per city and country)."""
    key = (city.strip().casefold(), country.strip().upper())
    now = time.monotonic()
    with _geocode_lock:
        hit = _geocode_cache.get(key)
        if hit and now - hit[0] < GEOCODE_TTL_SECONDS:
            _geocode_cache.move_to_end(key)
            return hit[1]
    location = _lookup_city(city, country)
    with _geocode_lock:
        _geocode_cache[key] = (now, location)
        _geocode_cache.move_to_end(key)
        while len(_geocode_cache) > GEOCODE_CACHE_MAX:
            _geocode_cache.popitem(last=False)
    return location


def _lookup_city(city: str, country: str) -> Location:
    params = {"name": city, "count": "5", "language": "en", "format": "json"}
    data = _get_json(GEOCODING_URL, params)

    if "results" not in data or not data["results"]:
        msg = f"City '{city}' not found. Please check the spelling or try a different city name."
        raise ValueError(msg)

    results = data["results"]
    location = results[0]
    if country:
        for result in results:
            if result.get("country_code", "").upper() == country.upper():
                location = result
                break

    return Location(
        name=location["name"],
        country=location.get("country", ""),
        region=location.get("admin1", ""),
        coordinates=Coordinates(
            latitude=location["latitude"],
            longitude=location["longitude"],
        ),
    )


def _fetch_current_weather(coords: Coordinates) -> dict:
    """Fetch current weather from Open-Meteo API."""
    params = {
        "latitude": str(coords.latitude),
        "longitude": str(coords.longitude),
        "current": [
            "temperature_2m",
            "relative_humidity_2m",
            "apparent_temperature",
            "weather_code",
            "wind_speed_10m",
            "wind_direction_10m",
            "precipitation",
        ],
        "timezone": "auto",
    }
    return _get_json(WEATHER_URL, params)


def _fetch_weekly_forecast(coords: Coordinates) -> dict:
    """Fetch 7-day daily forecast from Open-Meteo API."""
    params = {
        "latitude": str(coords.latitude),
        "longitude": str(coords.longitude),
        "daily": [
            "temperature_2m_max",
            "temperature_2m_min",
            "weather_code",
            "precipitation_sum",
            "precipitation_probability_max",
        ],
        "timezone": "auto",
        "forecast_days": 7,
    }
    return _get_json(WEATHER_URL, params)


def _get_weather_description(weather_code: int) -> str:
    """Convert WMO weather code to human-readable description."""
    weather_codes = {
        0: "Clear sky",
        1: "Mainly clear",
        2: "Partly cloudy",
        3: "Overcast",
        45: "Foggy",
        48: "Depositing rime fog",
        51: "Light drizzle",
        53: "Moderate drizzle",
        55: "Dense drizzle",
        56: "Light freezing drizzle",
        57: "Dense freezing drizzle",
        61: "Slight rain",
        63: "Moderate rain",
        65: "Heavy rain",
        66: "Light freezing rain",
        67: "Heavy freezing rain",
        71: "Slight snow fall",
        73: "Moderate snow fall",
        75: "Heavy snow fall",
        77: "Snow grains",
        80: "Slight rain showers",
        81: "Moderate rain showers",
        82: "Violent rain showers",
        85: "Slight snow showers",
        86: "Heavy snow showers",
        95: "Thunderstorm",
        96: "Thunderstorm with slight hail",
        99: "Thunderstorm with heavy hail",
    }
    return weather_codes.get(weather_code, "Unknown")


def weather_geocode_city(
    city: Annotated[str, Field(description="The city name (e.g., 'London', 'New York', 'Tokyo')")],
    country: Annotated[str, Field(description="Optional country code to disambiguate (e.g., 'US', 'UK', 'JP')")] = "",
) -> str:
    """Get latitude and longitude for a city. Use when you need coordinates for a place name."""
    try:
        location = _geocode_city(city, country)
        logger.info("Geocoded '%s' -> %s, %s (%s)", city, location.name, location.country, location.coordinates)
        return json.dumps(asdict(location))
    except ValueError as e:
        # PRP-0295 (UDR-0275 D5): a failed lookup is visible in the log (a visual's Query depends on it).
        logger.warning("Geocoding '%s' failed: %s", city, e)
        # PRP-0296 (UDR-0276 D1, CTR-0027 v3): errors are reported in the JSON result, like the other weather tools.
        return json.dumps({"error": str(e)})
    except httpx.HTTPError as e:
        logger.warning("Geocoding '%s' failed: %s: %s", city, type(e).__name__, e)
        return json.dumps({"error": f"Error fetching coordinates: {e}"})


def weather_get_current(
    latitude: Annotated[float, Field(description="Latitude (-90 to 90)")],
    longitude: Annotated[float, Field(description="Longitude (-180 to 180)")],
    location_name: Annotated[str, Field(description="Human-readable location name for display")] = "",
) -> str:
    """Get the current weather at a location given its latitude and longitude."""
    try:
        coords = Coordinates(latitude=latitude, longitude=longitude)
        data = _fetch_current_weather(coords)
        current = data["current"]
        units = data["current_units"]
        weather_desc = _get_weather_description(current["weather_code"])

        label = location_name or f"({coords.latitude:.2f}, {coords.longitude:.2f})"
        result = {
            "location": f"Current Weather at {label}",
            "conditions": weather_desc,
            "temperature": f"{current['temperature_2m']}{units['temperature_2m']}",
            "feelsLike": f"{current['apparent_temperature']}{units['apparent_temperature']}",
            "humidity": f"{current['relative_humidity_2m']}{units['relative_humidity_2m']}",
            "wind": (
                f"{current['wind_speed_10m']} {units['wind_speed_10m']} "
                f"from {current['wind_direction_10m']}{units['wind_direction_10m']}"
            ),
            "precipitation": f"{current['precipitation']} {units['precipitation']}",
            "dataTime": f"{current['time']} ({data['timezone']})",
        }
        logger.info("Weather fetched for %s: %s, %s", label, weather_desc, result["temperature"])
        return json.dumps(result)
    except httpx.HTTPError as e:
        return json.dumps({"error": f"Error fetching weather data: {e}"})


def weather_get_forecast(
    latitude: Annotated[float, Field(description="Latitude (-90 to 90)")],
    longitude: Annotated[float, Field(description="Longitude (-180 to 180)")],
    location_name: Annotated[str, Field(description="Human-readable location name for display")] = "",
) -> str:
    """Get the 7-day weather forecast at a location given its latitude and longitude."""
    try:
        coords = Coordinates(latitude=latitude, longitude=longitude)
        data = _fetch_weekly_forecast(coords)
        daily = data["daily"]
        units = data["daily_units"]

        label = location_name or f"({coords.latitude:.2f}, {coords.longitude:.2f})"
        days = [
            {
                "date": daily["time"][i],
                "conditions": _get_weather_description(daily["weather_code"][i]),
                "tempMax": f"{daily['temperature_2m_max'][i]}{units['temperature_2m_max']}",
                "tempMin": f"{daily['temperature_2m_min'][i]}{units['temperature_2m_min']}",
                "precipitation": f"{daily['precipitation_sum'][i]} {units['precipitation_sum']}",
                "precipitationProbability": f"{daily['precipitation_probability_max'][i]}{units['precipitation_probability_max']}",
            }
            for i in range(len(daily["time"]))
        ]

        result = {
            "location": f"Weekly Forecast at {label}",
            "timezone": data["timezone"],
            "days": days,
        }
        logger.info("Forecast fetched for %s: %d days", label, len(days))
        return json.dumps(result)
    except httpx.HTTPError as e:
        return json.dumps({"error": f"Error fetching forecast: {e}"})
