import { handleAccount } from "./accounts.mjs";

const day = 86400000;
const ownerPattern = /^availability:(device|account):([a-z0-9-]{6,64}):([a-f0-9-]{36})$/;
const iso = n => new Date(n * day).toISOString().slice(0, 10);
function serial(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value)) return NaN;
  const n = Date.parse(value) / day;
  return Number.isInteger(n) && iso(n) === value ? n : NaN;
}

// Public representation: a date and one bit per date. Never serialise the source document.
export function availability({ roster, flights = [] }, from) {
  const first = serial(from);
  const anchor = serial(roster.startDate);
  if (!Number.isFinite(first) || !Number.isFinite(anchor)) return null;
  let blocks = Array.isArray(roster.customBlocks) ? roster.customBlocks.filter(b => Number(b?.days) > 0) : [];
  if (blocks.length < 2) blocks = [
    { type: "day", days: Math.max(1, Number(roster.onDays) || 14) },
    { type: "off", days: Math.max(1, Number(roster.offDays) || 7) }
  ];
  const cycle = blocks.reduce((n, b) => n + Number(b.days), 0);
  if (!Number.isSafeInteger(cycle)) return null;
  const residential = roster.workMode === "residential";
  const travel = new Set(), anchors = [];
  for (const f of residential || !Array.isArray(flights) ? [] : flights) {
    const dep = serial(f?.departureDate);
    if (!Number.isFinite(dep)) continue;
    const arrival = serial(f.arrivalDate);
    const arr = arrival >= dep ? arrival : dep;
    travel.add(dep);
    travel.add(arr);
    const { homeAirport: home, siteAirport: site, flightRosterMode: mode } = roster;
    let direction = f.direction;
    if (f.source && home && f.destination === home) direction = "out";
    else if (f.source && home && f.origin === home) direction = "in";
    if (direction !== "in" || (home && f.origin?.toUpperCase() !== home.toUpperCase()) ||
        (site && f.destination?.toUpperCase() !== site.toUpperCase()) || !["same-day", "next-day"].includes(mode)) continue;
    anchors.push(arr + Number(mode === "next-day"));
    if (mode === "next-day") {
      for (let n = Math.max(first, dep); n <= Math.min(first + 365, arr); n++) travel.add(n);
    }
  }
  anchors.sort((a, b) => a - b);
  let bookedIndex = -1, previousOvernight = false, bits = "";
  for (let n = first - 1; n < first + 366; n++) {
    while (anchors[bookedIndex + 1] <= n) bookedIndex++;
    const booked = anchors[bookedIndex];
    const start = booked + cycle > n ? booked : anchor;
    let pos = ((n - start) % cycle + cycle) % cycle;
    const block = blocks.find(b => { if (pos < Number(b.days)) return true; pos -= Number(b.days); return false; });
    const edit = residential ? roster.shiftEdits?.[iso(n)] : null;
    const type = edit?.type || block?.type;
    if (n >= first) bits += type === "off" && !travel.has(n) && !previousOvernight ? "1" : "0";
    const night = type === "night";
    const hours = roster.shiftHours || {};
    const begins = edit?.start || (night ? hours.nightStart || "19:00" : hours.dayStart || "07:00");
    const ends = edit?.end || (night ? hours.nightEnd || "07:00" : hours.dayEnd || "15:00");
    previousOvernight = residential && type !== "off" && ends <= begins && ends !== "00:00";
  }
  return { from, bits };
}

function reply(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

// POSTs keep all bearer credentials out of request URLs and request logs.
export async function handlePartnerSync(request, env, { encryptSecret, decryptSecret }) {
  const url = new URL(request.url);
  if (request.method !== "POST") return reply({ error: "POST required" }, 405);
  if (request.headers.get("Origin") !== url.origin) return reply({ error: "Origin not allowed" }, 403);
  const bearer = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
  const unavailable = () => reply({ error: "Availability unavailable" }, 404);
  try {
    if (url.pathname === "/api/partner/link") {
      const generation = request.headers.get("X-Share-Generation") || "";
      if (!/^[a-f0-9-]{36}$/.test(generation)) return unavailable();
      let owner;
      if (bearer) {
        if (!/^[a-z0-9-]{6,64}$/.test(bearer)) return unavailable();
        owner = "device:" + bearer;
      } else {
        const path = new URL("/api/account/state", url);
        const res = await handleAccount(new Request(path, { headers: request.headers }), path, env);
        if (!res.ok) return unavailable();
        owner = "account:" + (await res.json()).id;
      }
      const { iv, ct } = await encryptSecret(`availability:${owner}:${generation}`, env);
      return reply({ token: `${iv}.${ct}` });
    }
    const parts = /^([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{40,220})$/.exec(bearer);
    if (url.pathname !== "/api/partner/read" || !parts) return unavailable();
    let source;
    try { source = await decryptSecret({ iv: parts[1], ct: parts[2] }, env); } catch { return unavailable(); }
    const owner = ownerPattern.exec(source);
    if (!owner) return unavailable();
    const doc = owner[1] === "device" ? await env.SWINGMATE_KV.get(`state:${owner[2]}`, "json") :
      await (await env.ACCOUNT_SYNC.get(env.ACCOUNT_SYNC.idFromName(owner[2])).fetch("https://account/calendar")).json();
    if (doc?.state?.roster?.availabilityGeneration !== owner[3]) return unavailable();
    const from = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const projection = availability(doc.state, from);
    return projection ? reply(projection) : unavailable();
  } catch {
    return reply({ error: "Availability temporarily unavailable" }, 503);
  }
}
