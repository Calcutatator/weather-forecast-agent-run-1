import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { z } from 'zod';

const GEOCODING_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

const WMO_CODES: Record<number, string> = {
  0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
  45: 'Foggy', 48: 'Depositing rime fog',
  51: 'Light drizzle', 53: 'Moderate drizzle', 55: 'Dense drizzle',
  61: 'Slight rain', 63: 'Moderate rain', 65: 'Heavy rain',
  66: 'Light freezing rain', 67: 'Heavy freezing rain',
  71: 'Slight snow', 73: 'Moderate snow', 75: 'Heavy snow', 77: 'Snow grains',
  80: 'Slight rain showers', 81: 'Moderate rain showers', 82: 'Violent rain showers',
  85: 'Slight snow showers', 86: 'Heavy snow showers',
  95: 'Thunderstorm', 96: 'Thunderstorm with slight hail', 99: 'Thunderstorm with heavy hail',
};

async function geocode(city: string): Promise<{ latitude: number; longitude: number; name: string; country: string }> {
  const res = await fetch(`${GEOCODING_URL}?name=${encodeURIComponent(city)}&count=1&language=en&format=json`);
  const data = await res.json() as any;
  if (!data.results?.length) throw new Error(`City not found: ${city}`);
  const r = data.results[0];
  return { latitude: r.latitude, longitude: r.longitude, name: r.name, country: r.country };
}

async function fetchForecast(lat: number, lon: number, params: string): Promise<any> {
  const res = await fetch(`${FORECAST_URL}?latitude=${lat}&longitude=${lon}&${params}&timezone=auto`);
  return res.json();
}

const agent = await createAgent({
  name: 'weather-forecast-agent-run-1',
  version: '1.0.0',
  description: 'Real-time weather forecast agent providing current conditions, multi-day forecasts, hourly breakdowns, and city comparisons via Open-Meteo.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// 1. FREE — overview: current weather for a city
addEntrypoint({
  key: 'overview',
  description: 'Get current weather conditions for a city (free)',
  input: z.object({ city: z.string().describe('City name, e.g. "New York"') }),
  handler: async (ctx) => {
    const geo = await geocode(ctx.input.city);
    const data = await fetchForecast(geo.latitude, geo.longitude,
      'current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,surface_pressure');
    const c = data.current;
    return {
      output: {
        status: 'succeeded',
        location: { name: geo.name, country: geo.country, latitude: geo.latitude, longitude: geo.longitude },
        current: {
          temperature_c: c.temperature_2m,
          feels_like_c: c.apparent_temperature,
          humidity_pct: c.relative_humidity_2m,
          precipitation_mm: c.precipitation,
          condition: WMO_CODES[c.weather_code] ?? `Code ${c.weather_code}`,
          wind_speed_kmh: c.wind_speed_10m,
          wind_direction_deg: c.wind_direction_10m,
          wind_gusts_kmh: c.wind_gusts_10m,
          surface_pressure_hpa: c.surface_pressure,
        },
        timestamp: c.time,
      },
    };
  },
});

// 2. PAID — daily: 7-day forecast
addEntrypoint({
  key: 'daily-forecast',
  description: '7-day daily weather forecast with highs, lows, precipitation, and sunrise/sunset',
  input: z.object({ city: z.string().describe('City name') }),
  price: '0.001',
  handler: async (ctx) => {
    const geo = await geocode(ctx.input.city);
    const data = await fetchForecast(geo.latitude, geo.longitude,
      'daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,sunrise,sunset,wind_speed_10m_max&forecast_days=7');
    const d = data.daily;
    const days = d.time.map((t: string, i: number) => ({
      date: t,
      condition: WMO_CODES[d.weather_code[i]] ?? `Code ${d.weather_code[i]}`,
      temp_max_c: d.temperature_2m_max[i],
      temp_min_c: d.temperature_2m_min[i],
      precipitation_mm: d.precipitation_sum[i],
      precip_probability_pct: d.precipitation_probability_max[i],
      wind_max_kmh: d.wind_speed_10m_max[i],
      sunrise: d.sunrise[i],
      sunset: d.sunset[i],
    }));
    return {
      output: {
        status: 'succeeded',
        location: { name: geo.name, country: geo.country },
        forecast_days: days,
      },
    };
  },
});

// 3. PAID — hourly: 24h hourly breakdown
addEntrypoint({
  key: 'hourly-forecast',
  description: '24-hour hourly weather breakdown with temperature, precipitation probability, and conditions',
  input: z.object({ city: z.string().describe('City name') }),
  price: '0.002',
  handler: async (ctx) => {
    const geo = await geocode(ctx.input.city);
    const data = await fetchForecast(geo.latitude, geo.longitude,
      'hourly=temperature_2m,precipitation_probability,weather_code,wind_speed_10m,relative_humidity_2m&forecast_days=1');
    const h = data.hourly;
    const hours = h.time.map((t: string, i: number) => ({
      time: t,
      temperature_c: h.temperature_2m[i],
      precipitation_probability_pct: h.precipitation_probability[i],
      condition: WMO_CODES[h.weather_code[i]] ?? `Code ${h.weather_code[i]}`,
      wind_speed_kmh: h.wind_speed_10m[i],
      humidity_pct: h.relative_humidity_2m[i],
    }));
    return {
      output: {
        status: 'succeeded',
        location: { name: geo.name, country: geo.country },
        hourly: hours,
      },
    };
  },
});

// 4. PAID — compare: side-by-side comparison of up to 5 cities
addEntrypoint({
  key: 'compare',
  description: 'Compare current weather across multiple cities (up to 5)',
  input: z.object({ cities: z.array(z.string()).min(2).max(5).describe('Array of city names') }),
  price: '0.003',
  handler: async (ctx) => {
    const results = await Promise.all(ctx.input.cities.map(async (city) => {
      const geo = await geocode(city);
      const data = await fetchForecast(geo.latitude, geo.longitude,
        'current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m');
      const c = data.current;
      return {
        city: geo.name,
        country: geo.country,
        temperature_c: c.temperature_2m,
        feels_like_c: c.apparent_temperature,
        humidity_pct: c.relative_humidity_2m,
        precipitation_mm: c.precipitation,
        condition: WMO_CODES[c.weather_code] ?? `Code ${c.weather_code}`,
        wind_speed_kmh: c.wind_speed_10m,
      };
    }));
    const sorted = [...results].sort((a, b) => b.temperature_c - a.temperature_c);
    return {
      output: {
        status: 'succeeded',
        comparison: results,
        warmest: sorted[0].city,
        coldest: sorted[sorted.length - 1].city,
      },
    };
  },
});

// 5. PAID — uv-index: UV forecast for a city
addEntrypoint({
  key: 'uv-index',
  description: 'UV index forecast with daily max and hourly breakdown',
  input: z.object({ city: z.string().describe('City name') }),
  price: '0.002',
  handler: async (ctx) => {
    const geo = await geocode(ctx.input.city);
    const data = await fetchForecast(geo.latitude, geo.longitude,
      'hourly=uv_index,uv_index_clear_sky&daily=uv_index_max&forecast_days=7');
    const uvLevel = (uv: number) => {
      if (uv <= 2) return 'Low';
      if (uv <= 5) return 'Moderate';
      if (uv <= 7) return 'High';
      if (uv <= 10) return 'Very High';
      return 'Extreme';
    };
    const dailyUv = data.daily.time.map((t: string, i: number) => ({
      date: t,
      uv_max: data.daily.uv_index_max[i],
      risk_level: uvLevel(data.daily.uv_index_max[i]),
    }));
    // Today's hourly UV (first 24 entries)
    const todayHourly = data.hourly.time.slice(0, 24).map((t: string, i: number) => ({
      time: t,
      uv_index: data.hourly.uv_index[i],
      uv_clear_sky: data.hourly.uv_index_clear_sky[i],
    }));
    return {
      output: {
        status: 'succeeded',
        location: { name: geo.name, country: geo.country },
        daily_uv: dailyUv,
        today_hourly_uv: todayHourly,
      },
    };
  },
});

// 6. PAID — report: comprehensive weather report
addEntrypoint({
  key: 'report',
  description: 'Comprehensive weather report with current conditions, 7-day forecast, hourly detail, and UV index',
  input: z.object({ city: z.string().describe('City name') }),
  price: '0.005',
  handler: async (ctx) => {
    const geo = await geocode(ctx.input.city);
    const data = await fetchForecast(geo.latitude, geo.longitude,
      'current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,surface_pressure&hourly=temperature_2m,precipitation_probability,weather_code,uv_index&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,sunrise,sunset,uv_index_max&forecast_days=7');
    const c = data.current;
    const d = data.daily;
    const h = data.hourly;
    const current = {
      temperature_c: c.temperature_2m,
      feels_like_c: c.apparent_temperature,
      humidity_pct: c.relative_humidity_2m,
      precipitation_mm: c.precipitation,
      condition: WMO_CODES[c.weather_code] ?? `Code ${c.weather_code}`,
      wind_speed_kmh: c.wind_speed_10m,
      wind_direction_deg: c.wind_direction_10m,
      wind_gusts_kmh: c.wind_gusts_10m,
      surface_pressure_hpa: c.surface_pressure,
    };
    const daily = d.time.map((t: string, i: number) => ({
      date: t,
      condition: WMO_CODES[d.weather_code[i]] ?? `Code ${d.weather_code[i]}`,
      temp_max_c: d.temperature_2m_max[i],
      temp_min_c: d.temperature_2m_min[i],
      precipitation_mm: d.precipitation_sum[i],
      precip_probability_pct: d.precipitation_probability_max[i],
      sunrise: d.sunrise[i],
      sunset: d.sunset[i],
      uv_max: d.uv_index_max[i],
    }));
    const todayHourly = h.time.slice(0, 24).map((t: string, i: number) => ({
      time: t,
      temp_c: h.temperature_2m[i],
      precip_prob_pct: h.precipitation_probability[i],
      condition: WMO_CODES[h.weather_code[i]] ?? `Code ${h.weather_code[i]}`,
      uv_index: h.uv_index[i],
    }));
    return {
      output: {
        status: 'succeeded',
        location: { name: geo.name, country: geo.country, latitude: geo.latitude, longitude: geo.longitude },
        current,
        daily_forecast: daily,
        today_hourly: todayHourly,
        timestamp: c.time,
      },
    };
  },
});

const port = Number(process.env.PORT ?? 3000);
console.log(`Weather Forecast Agent running on port ${port}`);

export default { port, fetch: app.fetch };
