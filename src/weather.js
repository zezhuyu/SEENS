/**
 * Weather context — uses wttr.in (free, no API key).
 * Cached for 30 minutes. Returns a short string for the DJ system prompt.
 */

import { listeningNow } from './listening.js';
import { getLocation } from './location.js';

let cache = null;
let cacheExpiry = 0;
let cacheKey = '';
let pending;
const locationKey = () => listeningNow()?.area || getLocation();
export function cachedWeather() {
  return cacheKey === locationKey() && Date.now() < cacheExpiry ? cache : null;
}
const TTL = 30 * 60 * 1000;

const openMeteoCode = (code) => {
  if (code === 0) return 113;
  if ([1, 2].includes(code)) return 116;
  if (code === 3) return 122;
  if ([45, 48].includes(code)) return 248;
  if ([51, 53, 55].includes(code)) return 263;
  if ([56, 57].includes(code)) return 281;
  if ([61, 63].includes(code)) return 293;
  if (code === 65) return 305;
  if ([66, 67].includes(code)) return 311;
  if ([71, 73, 75].includes(code)) return 323;
  if (code === 77) return 227;
  if ([80, 81].includes(code)) return 353;
  if (code === 82) return 359;
  if (code === 95) return 389;
  if ([96, 99].includes(code)) return 395;
  return 122;
};

async function fetchOpenMeteo(location) {
  let place;
  if (/^-?[\d.]+,-?[\d.]+$/.test(location)) {
    const [latitude,longitude] = location.split(',').map(Number);
    place = {latitude,longitude,name:'Nearby'};
  } else {
    const geo = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location.split(',')[0])}&count=1&language=en&format=json`, { signal: AbortSignal.timeout(5000) });
    if (!geo.ok) return null;
    const places = (await geo.json()).results ?? [];
    const country = location.split(',').at(-1).trim();
    place = places.find(p=>p.country===country) || places[0];
  }
  if (!place) return null;
  const forecast = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,weather_code&timezone=auto`, { signal: AbortSignal.timeout(5000) });
  if (!forecast.ok) return null;
  const current = (await forecast.json()).current;
  if (!current || current.temperature_2m == null) return null;
  return {
    city: place.name,
    country: place.country ?? '',
    tempC: Number(current.temperature_2m),
    code: openMeteoCode(Number(current.weather_code)),
  };
}

export async function getWeather() {
  const location = locationKey();
  if (!location) return null;
  if (cachedWeather()) return cache;
  if (pending?.location === location) return pending.job;
  const job = loadWeather(location).then(value=>{
    if (location !== locationKey() || pending?.job !== job) return null;
    cache = value;
    cacheKey = location;
    cacheExpiry = Date.now()+TTL;
    return value;
  }).finally(()=>{ if (pending?.job === job) pending = null; });
  pending = {location,job};
  return job;
}

async function loadWeather(location) {
  try {
    const res = await fetch(`https://wttr.in/${encodeURIComponent(location)}?format=j1`, {
      headers: { 'User-Agent': 'SeensRadio/1.0' }, signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const data = await res.json();
      const current = data.current_condition?.[0];
      if (current && Number.isFinite(Number(current.temp_C))) {
        const area = data.nearest_area?.[0];
        return { city: area?.areaName?.[0]?.value || (location.includes(',') ? 'Nearby' : location), country: area?.country?.[0]?.value ?? '', tempC: Number(current.temp_C), code: Number(current.weatherCode) };

      }
    }
  } catch (err) {
    console.warn('[Weather] wttr.in failed, trying Open-Meteo:', err.message);
  }

  try {
    return await fetchOpenMeteo(location);
  } catch (err) {
    console.warn('[Weather] Open-Meteo failed:', err.message);
    return null;
  }
}

export function clearWeatherCache() { cache = null; cacheExpiry = 0; pending = null; }
