// A radio session has one active listening context. Never persist positions.
const modes = {
  home: [0.45, 'warm, familiar and relaxed'],
  office: [0.35, 'steady, unobtrusive focus music'],
  school: [0.32, 'low-distraction study music'],
  room: [0.4, 'relaxed, intimate arrangements'],
  road: [0.72, 'rhythmic songs with a steady pulse'],
  stationary: [null, 'no known venue'],
  unknown: [null, 'no known venue'],
};
let current;
export function listeningNow() {
  if (current && current.expires <= Date.now()) current = null;
  return current;
}
export function updateListening({clientId,place,lat=null,lon=null}) {
  if (typeof clientId !== 'string' || !clientId || clientId.length > 128) return false;
  if (place === 'off') {
    if (current?.clientId === clientId) current = null;
    return true;
  }
  if (typeof place !== 'string' || !Object.hasOwn(modes,place)) return false;
  let area = '';
  if (lat != null || lon != null) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat)>90 || Math.abs(lon)>180) return false;
    area = [lat,lon].map(n=>Math.round(n*20)/20).join(',');
  }
  current = {clientId,place,area,expires:Date.now()+15*60_000};
  return true;
}
export function endListening() { current = null; }

// Weather services use different numeric codes. The local ranker expects WMO.
/** @returns {[number|null,string]} */
export function conditions(code) {
  if (code === 113) return [0,'clear'];
  if (code === 116) return [2,'partly cloudy'];
  if ([119,122].includes(code)) return [3,'overcast'];
  if ([143,248,260].includes(code)) return [45,'fog'];
  if ([200,386,389,392,395].includes(code)) return [95,'thunderstorms'];
  if ([179,182,185,227,230,281,284,311,314,317,320,323,326,329,332,335,338,350,362,365,368,371,374,377].includes(code)) return [71,'snow or ice'];
  if ([263,266,293,296].includes(code)) return [51,'light rain'];
  if ([176,299,302,305,308].includes(code)) return [61,'rain'];
  if ([353,356,359].includes(code)) return [80,'showers'];
  return [null,''];
}
export function listeningProfile(weather, preference = 'auto', place = listeningNow()?.place || 'unknown') {
  const [code,sky] = conditions(weather?.code);
  const [base,style] = modes[place];
  const shift = code === 0 ? .08 : code >= 45 ? -.08 : 0;
  const energy = ({low:.2,medium:.5,high:.85,focus:.35})[preference] ??
    (base == null && !shift ? null : (base ?? .5)+shift);
  const venue = place === 'road' ? 'in transit (mode of travel unknown)' :
    place === 'stationary' ? 'stationary (indoors unknown)' : place;
  const description = [
    weather && [weather.city,sky,weather.tempC+'°C'].filter(Boolean).join(', '),
    place !== 'unknown' && 'Listening context: '+venue,
    base != null && preference === 'auto' && 'Favor '+style,
    energy != null && 'Target energy '+energy.toFixed(2)+' of 1',
  ].filter(Boolean).join('. ');
  return {place,code,energy,description};
}
