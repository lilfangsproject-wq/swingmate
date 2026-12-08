// SwingMate Cloudflare Worker — Static Assets, Silent Sync, Email Routing & Lock-Screen Alerts
import { handleAccount, isAccountCallback } from "./accounts.mjs";
export { AccountSync } from "./accounts.mjs";
const MAX_EMAIL_BYTES = 512 * 1024;
const MAX_STATE_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const AIRLINE_MAP = {
  QF: "Qantas",
  VA: "Virgin Australia",
  JQ: "Jetstar",
  ZL: "Rex",
  QQ: "Alliance",
  TL: "Airnorth",
  XR: "Maroomba"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
      "access-control-allow-headers": "Content-Type"
    }
  });
}

function validCode(code) {
  return typeof code === "string" && /^[a-z0-9-]{6,64}$/i.test(code);
}

// Best-effort rate limiting. Fixed window per key.
// - Costly routes (persist=true) use KV so the limit holds across isolates (fails open on KV error).
// - Everything else uses a per-isolate in-memory counter (no KV write cost on frequent routes).
const RL_MEM = new Map();
async function rateLimitCheck(env, key, limit, windowMs, persist = false) {
  const now = Date.now();
  const bucket = Math.floor(now / windowMs);
  const retryAfter = Math.max(1, Math.ceil(((bucket + 1) * windowMs - now) / 1000));
  if (persist && env.SWINGMATE_KV) {
    try {
      const kvKey = `rl:${key}:${bucket}`;
      const used = Number(await env.SWINGMATE_KV.get(kvKey)) || 0;
      if (used >= limit) return { allowed: false, retryAfter };
      await env.SWINGMATE_KV.put(kvKey, String(used + 1), { expirationTtl: Math.max(60, Math.ceil(windowMs / 1000) * 2) });
      return { allowed: true, retryAfter: 0 };
    } catch {
      return { allowed: true, retryAfter: 0 };
    }
  }
  if (RL_MEM.size > 5000) {
    for (const [k, v] of RL_MEM) if (v.bucket !== bucket) RL_MEM.delete(k);
    if (RL_MEM.size > 5000) RL_MEM.clear();
  }
  const memKey = `${key}:${windowMs}`;
  const cur = RL_MEM.get(memKey);
  if (!cur || cur.bucket !== bucket) {
    RL_MEM.set(memKey, { bucket, count: 1 });
    return { allowed: true, retryAfter: 0 };
  }
  cur.count += 1;
  return cur.count > limit ? { allowed: false, retryAfter } : { allowed: true, retryAfter: 0 };
}

function rateLimited(rl) {
  const res = json({ error: "Rate limited", retryAfter: rl.retryAfter }, 429);
  res.headers.set("Retry-After", String(rl.retryAfter));
  return res;
}

function cleanICS(s) {
  return String(s == null ? "" : s).replace(/[\r\n]+/g, " ").replace(/([,;\\])/g, "\\$1").trim();
}

function parseISOUTC(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function toISOUTC(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function addDaysUTC(iso, n) {
  const d = parseISOUTC(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return toISOUTC(d);
}

function formatICSLdt(iso, hhmm) {
  const d = String(iso || "").replace(/-/g, "");
  const parts = String(hhmm || "06:00").split(":");
  const hh = String(Math.max(0, Math.min(23, Number(parts[0]) || 0))).padStart(2, "0");
  const mm = String(Math.max(0, Math.min(59, Number(parts[1]) || 0))).padStart(2, "0");
  return `${d}T${hh}${mm}00`;
}

function addHoursICSLdt(iso, hhmm, addHours) {
  const d = parseISOUTC(iso);
  const parts = String(hhmm || "06:00").split(":");
  const hh = Number(parts[0]);
  const mm = Number(parts[1]);
  d.setUTCHours(Number.isFinite(hh) ? hh : 6, Number.isFinite(mm) ? mm : 0, 0, 0);
  d.setTime(d.getTime() + addHours * 3600000);
  return `${toISOUTC(d).replace(/-/g, "")}T${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}00`;
}

export function buildSyncICS(stateDoc, extraFlights = [], origin = "https://fifo.8368872.xyz") {
  const st = stateDoc?.state || {};
  const roster = st.roster || {};
  const siteSuffix = roster.siteName ? ` · ${roster.siteName}` : "";
  const calName = roster.siteName ? `SwingMate (${roster.siteName})` : "SwingMate Roster";
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//SwingMate//LiveCalendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${cleanICS(calName)}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H"
  ];

  // Perth (+08:00) current date baseline
  const perthNow = new Date(Date.now() + 8 * 3600000);
  const todayPerth = toISOUTC(perthNow);
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(roster.startDate || "") ? roster.startDate : todayPerth;

  const customBlocks = Array.isArray(roster.customBlocks) && roster.customBlocks.length >= 2
    ? roster.customBlocks.filter(b => Number(b?.days) > 0)
    : null;
  const blocks = customBlocks && customBlocks.length >= 2
    ? customBlocks.map(b => ({ type: b.type === "night" ? "night" : b.type === "off" ? "off" : "day", days: Number(b.days) }))
    : [
        { type: "day", days: Math.max(1, Number(roster.onDays) || 14) },
        { type: "off", days: Math.max(1, Number(roster.offDays) || 7) }
      ];
  const cyc = blocks.reduce((a, b) => a + b.days, 0);
  const diffDays = Math.round((parseISOUTC(todayPerth) - parseISOUTC(startDate)) / 86400000);
  const mod = ((diffDays % cyc) + cyc) % cyc;
  const cycle0Start = addDaysUTC(todayPerth, -mod);

  for (let c = 0; c < 12; c++) {
    let cursor = addDaysUTC(cycle0Start, c * cyc);
    for (let bi = 0; bi < blocks.length; bi++) {
      const blk = blocks[bi];
      const endExcl = addDaysUTC(cursor, blk.days);
      const summary = blk.type === "off"
        ? "R&R"
        : blk.type === "night"
        ? `Night Shift${siteSuffix}`
        : (customBlocks ? `Day Shift${siteSuffix}` : `On Site${siteSuffix}`);
      lines.push(
        "BEGIN:VEVENT",
        `UID:roster-${c}-${bi}-${cursor}@swingmate`,
        `DTSTART;VALUE=DATE:${cursor.replace(/-/g, "")}`,
        `DTEND;VALUE=DATE:${endExcl.replace(/-/g, "")}`,
        `SUMMARY:${cleanICS(summary)}`,
        "END:VEVENT"
      );
      cursor = endExcl;
    }
  }

  const seen = new Set();
  const mergedFlights = [];
  for (const f of [...(Array.isArray(st.flights) ? st.flights : []), ...(Array.isArray(extraFlights) ? extraFlights : [])]) {
    if (!f || !f.departureDate) continue;
    const dedup = `${(f.number || "").toUpperCase()}|${f.departureDate}|${(f.origin || "").toUpperCase()}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    mergedFlights.push(f);
  }

  mergedFlights.forEach((f, idx) => {
    const depTime = f.departureTime || "06:00";
    const dtStart = formatICSLdt(f.departureDate, depTime);
    let dtEnd;
    if (f.arrivalTime) {
      const arrDate = f.arrivalDate || f.departureDate;
      dtEnd = formatICSLdt(arrDate, f.arrivalTime);
      if (dtEnd <= dtStart) {
        dtEnd = !f.arrivalDate ? formatICSLdt(addDaysUTC(f.departureDate, 1), f.arrivalTime) : addHoursICSLdt(f.departureDate, depTime, 2);
      }
    } else {
      dtEnd = addHoursICSLdt(f.departureDate, depTime, 2);
    }
    const route = `${f.origin || ""}→${f.destination || ""}`;
    const summary = `✈ ${f.number || "Flight"}${route !== "→" ? ` ${route}` : ""}${f.seat ? ` · Seat ${f.seat}` : ""}`;
    const desc = [
      f.airline || "FIFO",
      f.direction === "out" ? "Fly home" : "Fly in",
      f.pnr ? `Booking ref: ${f.pnr}` : "",
      f.seat ? `Seat: ${f.seat}` : ""
    ].filter(Boolean).join(" · ");
    const grabUrl = `${origin}/?tab=Flights&grab=${encodeURIComponent(f.id || "")}&num=${encodeURIComponent(f.number || "")}&date=${encodeURIComponent(f.departureDate || "")}`;
    lines.push(
      "BEGIN:VEVENT",
      `UID:flight-${cleanICS(f.id || idx)}@swingmate`,
      `DTSTART:${dtStart}`,
      `DTEND:${dtEnd}`,
      `SUMMARY:${cleanICS(summary)}`,
      `DESCRIPTION:${cleanICS(desc)}`,
      `URL;VALUE=URI:${grabUrl}`,
      "END:VEVENT"
    );
  });

  lines.push("END:VCALENDAR");
  return lines.join("\r\n");
}

async function readBoundedText(stream, maxBytes) {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.push(value.slice(0, value.byteLength - (total - maxBytes)));
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(out);
}

export function extractFlightsFromText(raw) {
  const text = String(raw || "")
    .replace(/=\r?\n/g, "")
    .replace(/=3D/gi, "=");
  const flights = [];

  // 1. Check for embedded ICS VEVENT blocks (CTM / FCM / Qantas invites)
  const vevents = text.split("BEGIN:VEVENT").slice(1);
  for (const ev of vevents) {
    const sum = (ev.match(/SUMMARY[^:]*:([^\r\n]+)/i) || [])[1] || "";
    const desc = (ev.match(/DESCRIPTION[^:]*:([^\r\n]+)/i) || [])[1] || "";
    const loc = (ev.match(/LOCATION[^:]*:([^\r\n]+)/i) || [])[1] || "";
    const dtS = ev.match(/DTSTART[^:]*:(\d{8})T(\d{4})/i);
    const dtE = ev.match(/DTEND[^:]*:(\d{8})T(\d{4})/i);
    const parsed = parseSingleFlight(`${sum} ${loc} ${desc}`);
    if (parsed && dtS) {
      parsed.departureDate = `${dtS[1].slice(0, 4)}-${dtS[1].slice(4, 6)}-${dtS[1].slice(6, 8)}`;
      parsed.departureTime = `${dtS[2].slice(0, 2)}:${dtS[2].slice(2, 4)}`;
      if (dtE) {
        parsed.arrivalDate = `${dtE[1].slice(0, 4)}-${dtE[1].slice(4, 6)}-${dtE[1].slice(6, 8)}`;
        parsed.arrivalTime = `${dtE[2].slice(0, 2)}:${dtE[2].slice(2, 4)}`;
      }
      flights.push(parsed);
    }
  }
  if (flights.length > 0) return flights;

  // Keep itinerary rows separate so dates and routes don't leak between legs.
  const rows = text.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\b[^>]*\/?>|<\/(?:div|p|tr|li)>/gi, "\n").split(/\r?\n/);
  const flightNumbers = /\b(?:QF|VA|JQ|ZL|QQ|TL|XR)\s?\d{2,4}\b/gi;
  const unique = new Map();
  const reference = bookingReference(cleanFlightText(text));
  function addLeg(row) {
    const flight = parseSingleFlight(row, { strict: true });
    if (!flight) return;
    flight.pnr ||= reference;
    unique.set(`${flight.number}|${flight.departureDate}|${flight.origin}|${flight.destination}`, flight);
  }
  for (const row of rows) {
    if ([...row.matchAll(flightNumbers)].length === 1) addLeg(row);
  }
  const clean = cleanFlightText(text);
  const markers = [...clean.matchAll(flightNumbers)];
  if (markers.length > 1) {
    const completeNumbers = new Set([...unique.values()].map(flight => flight.number));
    for (let i = 0; i < markers.length; i++) {
      // Don't reparse leg numbers already captured from a complete itinerary row.
      if (completeNumbers.has(markers[i][0].replace(/\s/g, "").toUpperCase())) continue;
      const row = clean.slice(markers[i].index, markers[i + 1]?.index);
      addLeg(row);
    }
  } else if (!unique.size && markers.length === 1) {
    addLeg(clean);
  }
  return [...unique.values()];
}

function cleanFlightText(text) {
  return String(text || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&rarr;/gi, "->")
    .replace(/\s+/g, " ")
    .trim();
}

function bookingReference(clean) {
  return (clean.match(/\b(?:booking\s*(?:reference|ref|code)|reference|ref|pnr|confirmation(?:\s*number)?|record\s*locator)\b[:\s#-]+([A-Z0-9]{6})\b/i)?.[1] || "").toUpperCase();
}

export function parseSingleFlight(text, { strict = false } = {}) {
  const clean = cleanFlightText(text);
  const fm = clean.match(/\b(QF|VA|JQ|ZL|QQ|TL|XR)\s?(\d{2,4})\b/i);
  if (!fm) return null;

  // Match "PER -> KTA", "PER to KTA", or "Perth (PER) to Karratha (KTA)"
  const parenRm = clean.match(/\(([A-Z]{3})\)\s*(?:->|→|-|to)\s*[^()]*\(([A-Z]{3})\)/);
  const rm = parenRm || clean.match(/\b([A-Z]{3})\s*(?:->|→|-|to)\s*([A-Z]{3})\b/);
  let origin = rm ? rm[1] : "";
  let dest = rm ? rm[2] : "";
  if (!origin || !dest) {
    const codes =
      clean.match(
        /\b(PER|KTA|PHE|ZNE|PBO|BME|KGI|LEA|GTE|KNX|ADL|BNE|SYD|MEL|DRW|TSV|MKY|ROK|ISA)\b/g
      ) || [];
    if (codes.length >= 2) {
      origin = origin || codes[0];
      dest = dest || codes[1];
    }
  }

  const times = clean.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g) || [];
  let depDate = "";
  const isoM = clean.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (isoM) {
    depDate = isoM[1];
  } else {
    const au = clean.match(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/);
    const dm = !au && clean.match(
      /\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s+(20\d{2}))?\b/i
    );
    if (au) {
      depDate = `${au[3]}-${au[2].padStart(2, "0")}-${au[1].padStart(2, "0")}`;
    } else if (dm) {
      const mos = {
        jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
        jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12"
      };
      const yr = dm[3] || String(new Date().getFullYear());
      depDate = `${yr}-${mos[dm[2].toLowerCase().slice(0, 3)]}-${String(dm[1]).padStart(2, "0")}`;
    }
  }

  const parsedDate = new Date(`${depDate}T00:00:00Z`);
  if (strict && (!origin || !dest || origin === dest || !Number.isFinite(+parsedDate) ||
      parsedDate.toISOString().slice(0, 10) !== depDate)) return null;
  depDate ||= new Date().toISOString().slice(0, 10);
  const code = fm[1].toUpperCase();
  return {
    id: crypto.randomUUID(),
    direction: dest === "PER" ? "out" : "in",
    airline: AIRLINE_MAP[code] || "FIFO",
    number: code + fm[2],
    pnr: bookingReference(clean),
    origin: origin || "PER",
    destination: dest || "SITE",
    departureDate: depDate,
    departureTime: times[0] ? times[0].padStart(5, "0") : strict ? "" : "06:00",
    arrivalDate: depDate,
    arrivalTime: times[1] ? times[1].padStart(5, "0") : strict ? "" : "08:00",
    source: "email-auto-import"
  };
}

// --- Web Push Helpers (RFC 8292 VAPID ES256 + RFC 8291 aes128gcm) ---
function b64uEncode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64uDecode(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(...arrays) {
  let len = 0;
  for (const a of arrays) len += a.byteLength;
  const out = new Uint8Array(len);
  let offset = 0;
  for (const a of arrays) {
    out.set(a instanceof Uint8Array ? a : new Uint8Array(a), offset);
    offset += a.byteLength;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, dataBytes));
}

async function signVapidJwt(endpoint, env) {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const sub = env.VAPID_SUBJECT || "mailto:alerts@8368872.xyz";
  const te = new TextEncoder();
  const header = b64uEncode(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64uEncode(te.encode(JSON.stringify({ aud, exp, sub })));
  const unsigned = `${header}.${payload}`;
  const jwk = JSON.parse(env.VAPID_PRIVATE_KEY);
  const privKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privKey,
    te.encode(unsigned)
  );
  return `${unsigned}.${b64uEncode(sig)}`;
}

async function encryptWebPush(payloadObj, sub) {
  const te = new TextEncoder();
  const uaPubBytes = b64uDecode(sub.keys.p256dh);
  const authBytes = b64uDecode(sub.keys.auth);

  const uaKey = await crypto.subtle.importKey(
    "raw",
    uaPubBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const asPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const asPubBytes = new Uint8Array(await crypto.subtle.exportKey("raw", asPair.publicKey));
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asPair.privateKey, 256)
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prkKey = await hmacSha256(authBytes, ecdhSecret);
  const keyInfo = concatBytes(te.encode("WebPush: info\0"), uaPubBytes, asPubBytes, new Uint8Array([1]));
  const ikm = await hmacSha256(prkKey, keyInfo);

  const prk = await hmacSha256(salt, ikm);
  const cekFull = await hmacSha256(prk, concatBytes(te.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])));
  const cek = cekFull.slice(0, 16);
  const nonceFull = await hmacSha256(prk, concatBytes(te.encode("Content-Encoding: nonce\0"), new Uint8Array([1])));
  const nonce = nonceFull.slice(0, 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const plaintext = concatBytes(te.encode(JSON.stringify(payloadObj)), new Uint8Array([2]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, plaintext)
  );

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  const header = concatBytes(salt, rs, new Uint8Array([asPubBytes.length]), asPubBytes);
  return concatBytes(header, ciphertext);
}

async function sendWebPush(sub, payloadObj, env) {
  const jwt = await signVapidJwt(sub.endpoint, env);
  const body = await encryptWebPush(payloadObj, sub);
  return fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400"
    },
    body
  });
}

// --- AES-256-GCM Token Encryption Helpers ---
async function getTokenAesKey(env) {
  if (!env.TOKEN_ENC_KEY) throw new Error("TOKEN_ENC_KEY missing");
  const secret = env.TOKEN_ENC_KEY;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encryptSecret(plaintext, env) {
  let key;
  try { key = await getTokenAesKey(env); }
  catch (e) { throw new Error("TOKEN_ENC_KEY_missing"); }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext))
  );
  return { iv: b64uEncode(iv), ct: b64uEncode(ct) };
}

async function decryptSecret(encObj, env) {
  if (!encObj || !encObj.iv || !encObj.ct) return null;
  let key;
  try { key = await getTokenAesKey(env); }
  catch (e) { throw new Error("TOKEN_ENC_KEY_missing"); }
  const iv = b64uDecode(encObj.iv);
  const ct = b64uDecode(encObj.ct);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return new TextDecoder().decode(pt);
}

// --- OAuth Inbox Sync Helpers (Gmail & Microsoft Outlook/Hotmail) ---
async function mergeFlightsIntoKV(syncCode, incoming, env) {
  if (!env.SWINGMATE_KV || !incoming || incoming.length === 0) return 0;
  let added = 0;

  // 1. Merge into flights:<syncCode>
  const fKey = `flights:${syncCode}`;
  const existingF = (await env.SWINGMATE_KV.get(fKey, "json")) || [];
  const mergedF = [...existingF];
  for (const f of incoming) {
    const dup = mergedF.some(
      (x) => x.number === f.number && x.departureDate === f.departureDate && x.origin === f.origin
    );
    if (!dup) {
      mergedF.push(f);
      added++;
    }
  }
  if (added > 0) {
    await env.SWINGMATE_KV.put(fKey, JSON.stringify(mergedF.slice(-50)), {
      expirationTtl: 60 * 60 * 24 * 180
    });
  }

  // 2. Merge directly into state:<syncCode> so auto-sync & push cron see them immediately
  const sKey = `state:${syncCode}`;
  const stateDoc = await env.SWINGMATE_KV.get(sKey, "json");
  if (stateDoc && stateDoc.state && typeof stateDoc.state === "object") {
    const stateFlights = Array.isArray(stateDoc.state.flights) ? [...stateDoc.state.flights] : [];
    let stateAdded = 0;
    for (const f of incoming) {
      const dup = stateFlights.some(
        (x) => x.number === f.number && x.departureDate === f.departureDate && x.origin === f.origin
      );
      if (!dup) {
        stateFlights.push(f);
        stateAdded++;
      }
    }
    if (stateAdded > 0) {
      stateDoc.state.flights = stateFlights.slice(-50);
      stateDoc.updatedAt = Date.now();
      await env.SWINGMATE_KV.put(sKey, JSON.stringify(stateDoc), {
        expirationTtl: 60 * 60 * 24 * 365
      });
    }
  }

  return added;
}

function decodeB64UrlText(str) {
  if (!str) return "";
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(b64uDecode(str));
  } catch {
    return "";
  }
}

function extractGmailParts(payload, out = []) {
  if (!payload) return out;
  if (payload.body && payload.body.data && (!payload.mimeType || payload.mimeType.startsWith("text/"))) {
    out.push(decodeB64UrlText(payload.body.data));
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) extractGmailParts(part, out);
  }
  return out;
}

async function syncProviderForUser(provider, syncCode, accessToken, env) {
  const allFound = [];
  if (provider === "google") {
    const q = '(Qantas OR Virgin OR Alliance OR "Network Aviation" OR CTM OR FCM) (flight OR booking OR itinerary OR confirmation) newer_than:90d';
    const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}&maxResults=15`;
    const listRes = await fetch(listUrl, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!listRes.ok) return 0;
    const listData = await listRes.json();
    const msgs = Array.isArray(listData.messages) ? listData.messages : [];
    for (const m of msgs) {
      const msgRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(m.id)}?format=full`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!msgRes.ok) continue;
      const msgData = await msgRes.json();
      const subj =
        (msgData.payload?.headers || []).find((h) => h.name?.toLowerCase() === "subject")?.value || "";
      const parts = extractGmailParts(msgData.payload);
      const parsed = extractFlightsFromText(`${subj}\n${parts.join("\n")}`);
      for (const f of parsed) {
        f.source = "gmail-auto-import";
        allFound.push(f);
      }
    }
  } else if (provider === "microsoft") {
    const seenIds = new Set();
    const msgs = [];
    const keywords = [
      "Qantas", "Virgin Australia", "Alliance", "Network Aviation", "CTM", "FCM", "Rex", "Jetstar", "Airnorth",
      "itinerary", "booking confirmation", "e-ticket"
    ];
    const searchQ = keywords.map(k => `"${k}"`).join(" OR ");
    const endpoints = [
      `https://graph.microsoft.com/v1.0/me/messages?$search=${encodeURIComponent(searchQ)}&$top=10&$select=id,subject,receivedDateTime,body`,
    ];
    for (const ep of endpoints) {
      try {
        const res = await fetch(ep, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (!res.ok) continue;
        const data = await res.json();
        for (const m of (Array.isArray(data.value) ? data.value : [])) {
          if (m.id && !seenIds.has(m.id)) {
            seenIds.add(m.id);
            msgs.push(m);
          }
        }
      } catch {}
    }
    const cutoff = Date.now() - 90 * 86400000;
    for (const m of msgs) {
      if (m.receivedDateTime && Date.parse(m.receivedDateTime) < cutoff) continue;
      const parsed = extractFlightsFromText(`${m.subject || ""}\n${m.body?.content || ""}`);
      for (const f of parsed) {
        f.source = "outlook-auto-import";
        allFound.push(f);
      }
    }
  }
  return mergeFlightsIntoKV(syncCode, allFound, env);
}

async function refreshAccessToken(provider, refreshToken, env) {
  if (provider === "google") {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID || "",
        client_secret: env.GOOGLE_CLIENT_SECRET || "",
        refresh_token: refreshToken,
        grant_type: "refresh_token"
      })
    });
    return res.json();
  }
  const res = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.MS_CLIENT_ID || "",
      client_secret: env.MS_CLIENT_SECRET || "",
      refresh_token: refreshToken,
      grant_type: "refresh_token",
      scope: "offline_access Mail.Read"
    })
  });
  return res.json();
}

export default {
  // Inbound Email Worker handler (Cloudflare Email Routing -> Send to Worker)
  async email(message, env, ctx) {
    try {
      const to = (message.to || "").toLowerCase();
      const plusM = to.match(/\+([a-z0-9-]{6,64})@/);
      const localM = to.match(/^([a-z0-9-]{6,64})@/);
      const syncCode = plusM ? plusM[1] : localM ? localM[1] : null;

      if (!validCode(syncCode) || !env.SWINGMATE_KV) {
        console.log(JSON.stringify({ event: "email_skipped", reason: "invalid_code_or_kv", to }));
        return;
      }

      const rawText = await readBoundedText(message.raw, MAX_EMAIL_BYTES);
      const parsed = extractFlightsFromText(rawText);
      if (parsed.length === 0) {
        console.log(JSON.stringify({ event: "email_no_flight", syncCode }));
        return;
      }

      const key = `flights:${syncCode}`;
      const existing = (await env.SWINGMATE_KV.get(key, "json")) || [];
      const merged = [...existing];
      for (const f of parsed) {
        const dup = merged.some(
          (x) => x.number === f.number && x.departureDate === f.departureDate && x.origin === f.origin
        );
        if (!dup) merged.push(f);
      }

      ctx.waitUntil(
        env.SWINGMATE_KV.put(key, JSON.stringify(merged.slice(-50)), {
          expirationTtl: 60 * 60 * 24 * 180
        })
      );
      console.log(JSON.stringify({ event: "email_imported", syncCode, count: parsed.length }));
    } catch (err) {
      console.error(JSON.stringify({ event: "email_error", error: String(err) }));
    }
  },

  // Cron trigger: 1) sync connected Gmail/Outlook inboxes, 2) send T-80h & T-24h push alerts
  async scheduled(event, env, ctx) {
    if (!env.SWINGMATE_KV) return;

    // 1. Poll connected OAuth inboxes (skipped, fail closed, if TOKEN_ENC_KEY is not configured)
    let oauthCursor;
    if (!env.TOKEN_ENC_KEY) console.error(JSON.stringify({ event: "token_enc_key_missing", detail: "OAuth inbox sync skipped" }));
    else do {
      const oList = await env.SWINGMATE_KV.list({ prefix: "oauth:", cursor: oauthCursor });
      oauthCursor = oList.list_complete ? undefined : oList.cursor;
      for (const item of oList.keys) {
        const parts = item.name.split(":");
        if (parts.length !== 3) continue;
        const provider = parts[1];
        const code = parts[2];
        if ((provider === "google" && (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET)) ||
            (provider === "microsoft" && (!env.MS_CLIENT_ID || !env.MS_CLIENT_SECRET))) {
          continue;
        }
        try {
          const rec = await env.SWINGMATE_KV.get(item.name, "json");
          const refreshTok = await decryptSecret(rec?.encRefresh, env);
          if (!refreshTok) continue;
          const tokData = await refreshAccessToken(provider, refreshTok, env);
          if (tokData.error === "invalid_grant") {
            await env.SWINGMATE_KV.delete(item.name);
            continue;
          }
          if (!tokData.access_token) continue;
          if (tokData.refresh_token && tokData.refresh_token !== refreshTok) {
            rec.encRefresh = await encryptSecret(tokData.refresh_token, env);
            await env.SWINGMATE_KV.put(item.name, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 365 });
          }
          await syncProviderForUser(provider, code, tokData.access_token, env);
        } catch (err) {
          console.error(JSON.stringify({ event: "oauth_cron_error", provider, code, error: String(err) }));
        }
      }
    } while (oauthCursor);

    // 2. Send T-80h & T-24h Web Push alerts
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return;
    const now = Date.now();
    let cursor;

    do {
      const list = await env.SWINGMATE_KV.list({ prefix: "push:", cursor });
      cursor = list.list_complete ? undefined : list.cursor;

      for (const item of list.keys) {
        const code = item.name.slice(5);
        const [sub, stateDoc, emailedFlights] = await Promise.all([
          env.SWINGMATE_KV.get(item.name, "json"),
          env.SWINGMATE_KV.get(`state:${code}`, "json"),
          env.SWINGMATE_KV.get(`flights:${code}`, "json")
        ]);

        if (!sub || !sub.endpoint) continue;

        const stateFlights = Array.isArray(stateDoc?.state?.flights) ? stateDoc.state.flights : [];
        const extraFlights = Array.isArray(emailedFlights) ? emailedFlights : [];
        const allFlights = [...stateFlights, ...extraFlights];

        for (const f of allFlights) {
          if (!f || !f.departureDate) continue;
          const timeStr = (f.departureTime || "06:00").slice(0, 5);
          const depMs = Date.parse(`${f.departureDate}T${timeStr}:00+08:00`);
          if (Number.isNaN(depMs)) continue;

          const sp = stateDoc?.state?.seatPref || {};
          const prefTxt = [sp.zone && sp.zone !== "Any" ? sp.zone : "", sp.position && sp.position !== "Any" ? sp.position : ""].filter(Boolean).join(" ");
          const prefNote = prefTxt ? ` — grab ${prefTxt}` : "";
          const grabUrl = `/?tab=Flights&grab=${encodeURIComponent(f.id || "")}&num=${encodeURIComponent(f.number || "")}&date=${encodeURIComponent(f.departureDate || "")}`;
          const isQantas = /qantas/i.test(f.airline || "") || /^QF\s*\d/i.test(f.number || "");
          const windows = [
            {
              kind: "t24",
              target: depMs - 24 * 3600000,
              title: `Check online check-in — ${f.number}`,
              body: `Check the airline’s check-in window for ${f.number} (${f.origin} to ${f.destination})${prefNote}.${f.pnr ? " Code: " + f.pnr : ""}`
            }
          ];
          if (isQantas) {
            windows.push({
              kind: "t80",
              target: depMs - 80 * 3600000,
              title: `Check Qantas seats — ${f.number}`,
              body: `Check Manage Booking for available seats on ${f.number} (${f.origin} to ${f.destination})${prefNote}.${f.pnr ? " Code: " + f.pnr : ""}`
            });
          }

          for (const w of windows) {
            if (now >= w.target - 5 * 60000 && now <= w.target + 20 * 60000) {
              const sentKey = `sent:${code}:${f.id || f.number + f.departureDate}:${w.kind}`;
              const already = await env.SWINGMATE_KV.get(sentKey);
              if (already) continue;

              try {
                const resp = await sendWebPush(sub, { title: w.title, body: w.body, url: grabUrl }, env);
                if (resp.status === 404 || resp.status === 410) {
                  await env.SWINGMATE_KV.delete(item.name);
                  break;
                }
                if (resp.ok || resp.status === 201) {
                  await env.SWINGMATE_KV.put(sentKey, "1", { expirationTtl: 60 * 60 * 24 * 14 });
                }
              } catch (err) {
                console.error(JSON.stringify({ event: "push_error", code, error: String(err) }));
              }
            }
          }
        }
      }
    } while (cursor);
  },

  // HTTP handler: API routes + Static Assets fallback
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/account" || url.pathname.startsWith("/api/account/") || isAccountCallback(url)) return handleAccount(request, url, env);
    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return json({ ok: true });
    }

    // Health check
    if (url.pathname === "/api/health") {
      return json({
        ok: true,
        emailSync: Boolean(env.SWINGMATE_KV),
        pushEnabled: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY),
        aiEnabled: Boolean(env.AI),
        emailDomain: env.EMAIL_DOMAIN || "8368872.xyz"
      });
    }

    // OAuth: Start Google / Gmail
    if (url.pathname === "/api/auth/google" && request.method === "GET") {
      const code = (url.searchParams.get("code") || "").toLowerCase();
      if (!validCode(code) || !env.SWINGMATE_KV) {
        return Response.redirect(`${url.origin}/?tab=Flights&auth_err=invalid_code`, 302);
      }
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.TOKEN_ENC_KEY) {
        return Response.redirect(`${url.origin}/?tab=Flights&auth_err=not_configured`, 302);
      }
      const nonce = crypto.randomUUID();
      await env.SWINGMATE_KV.put(
        `oauth_state:${nonce}`,
        JSON.stringify({ syncCode: code, provider: "google" }),
        { expirationTtl: 600 }
      );
      const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authUrl.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
      authUrl.searchParams.set("redirect_uri", `${url.origin}/api/auth/google/callback`);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", "https://www.googleapis.com/auth/gmail.readonly");
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent");
      authUrl.searchParams.set("state", nonce);
      return Response.redirect(authUrl.toString(), 302);
    }

    // OAuth: Google Callback
    if (url.pathname === "/api/auth/google/callback" && request.method === "GET") {
      const authCode = url.searchParams.get("code");
      const nonce = url.searchParams.get("state");
      if (!authCode || !nonce || !env.SWINGMATE_KV) {
        return Response.redirect(`${url.origin}/?tab=Flights&auth_err=cancelled`, 302);
      }
      const st = await env.SWINGMATE_KV.get(`oauth_state:${nonce}`, "json");
      await env.SWINGMATE_KV.delete(`oauth_state:${nonce}`);
      if (!st || st.provider !== "google" || !validCode(st.syncCode)) {
        return Response.redirect(`${url.origin}/?tab=Flights&auth_err=cancelled`, 302);
      }
      const tokRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code: authCode,
          client_id: env.GOOGLE_CLIENT_ID || "",
          client_secret: env.GOOGLE_CLIENT_SECRET || "",
          redirect_uri: `${url.origin}/api/auth/google/callback`,
          grant_type: "authorization_code"
        })
      });
      const tokData = await tokRes.json();
      if (!tokData.access_token) {
        return Response.redirect(`${url.origin}/?tab=Flights&auth_err=token_failed`, 302);
      }
      if (tokData.refresh_token) {
        const encRefresh = await encryptSecret(tokData.refresh_token, env);
        await env.SWINGMATE_KV.put(
          `oauth:google:${st.syncCode}`,
          JSON.stringify({ encRefresh, connectedAt: Date.now() }),
          { expirationTtl: 60 * 60 * 24 * 365 }
        );
      }
      ctx.waitUntil(syncProviderForUser("google", st.syncCode, tokData.access_token, env));
      return Response.redirect(`${url.origin}/?tab=Flights&connected=google`, 302);
    }

    // OAuth: Start Microsoft / Outlook
    if (url.pathname === "/api/auth/microsoft" && request.method === "GET") {
      const code = (url.searchParams.get("code") || "").toLowerCase();
      if (!validCode(code) || !env.SWINGMATE_KV) {
        return Response.redirect(`${url.origin}/?tab=Flights&auth_err=invalid_code`, 302);
      }
      if (!env.MS_CLIENT_ID || !env.MS_CLIENT_SECRET || !env.TOKEN_ENC_KEY) {
        return Response.redirect(`${url.origin}/?tab=Flights&auth_err=not_configured`, 302);
      }
      const nonce = crypto.randomUUID();
      await env.SWINGMATE_KV.put(
        `oauth_state:${nonce}`,
        JSON.stringify({ syncCode: code, provider: "microsoft" }),
        { expirationTtl: 600 }
      );
      const authUrl = new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
      authUrl.searchParams.set("client_id", env.MS_CLIENT_ID);
      authUrl.searchParams.set("redirect_uri", `${url.origin}/api/auth/microsoft/callback`);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", "offline_access Mail.Read");
      authUrl.searchParams.set("prompt", "select_account");
      authUrl.searchParams.set("state", nonce);
      return Response.redirect(authUrl.toString(), 302);
    }

    // OAuth: Microsoft Callback
    if (url.pathname === "/api/auth/microsoft/callback" && request.method === "GET") {
      const authCode = url.searchParams.get("code");
      const nonce = url.searchParams.get("state");
      if (!authCode || !nonce || !env.SWINGMATE_KV) {
        return Response.redirect(`${url.origin}/?tab=Flights&auth_err=cancelled`, 302);
      }
      const st = await env.SWINGMATE_KV.get(`oauth_state:${nonce}`, "json");
      await env.SWINGMATE_KV.delete(`oauth_state:${nonce}`);
      if (!st || st.provider !== "microsoft" || !validCode(st.syncCode)) {
        return Response.redirect(`${url.origin}/?tab=Flights&auth_err=cancelled`, 302);
      }
      const tokRes = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code: authCode,
          client_id: env.MS_CLIENT_ID || "",
          client_secret: env.MS_CLIENT_SECRET || "",
          redirect_uri: `${url.origin}/api/auth/microsoft/callback`,
          grant_type: "authorization_code",
          scope: "offline_access Mail.Read"
        })
      });
      const tokData = await tokRes.json();
      if (!tokData.access_token) {
        return Response.redirect(`${url.origin}/?tab=Flights&auth_err=token_failed`, 302);
      }
      if (tokData.refresh_token) {
        const encRefresh = await encryptSecret(tokData.refresh_token, env);
        await env.SWINGMATE_KV.put(
          `oauth:microsoft:${st.syncCode}`,
          JSON.stringify({ encRefresh, connectedAt: Date.now() }),
          { expirationTtl: 60 * 60 * 24 * 365 }
        );
      }
      ctx.waitUntil(syncProviderForUser("microsoft", st.syncCode, tokData.access_token, env));
      return Response.redirect(`${url.origin}/?tab=Flights&connected=microsoft`, 302);
    }

    // OAuth status: GET /api/auth/status/:syncCode
    const mAuthStatus = url.pathname.match(/^\/api\/auth\/status\/([a-z0-9-]{6,64})$/i);
    if (mAuthStatus && request.method === "GET") {
      if (!env.SWINGMATE_KV) return json({ google: false, microsoft: false });
      const code = mAuthStatus[1].toLowerCase();
      const [gRec, mRec] = await Promise.all([
        env.SWINGMATE_KV.get(`oauth:google:${code}`),
        env.SWINGMATE_KV.get(`oauth:microsoft:${code}`)
      ]);
      return json({
        google: Boolean(gRec),
        microsoft: Boolean(mRec),
        googleConfigured: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
        microsoftConfigured: Boolean(env.MS_CLIENT_ID && env.MS_CLIENT_SECRET)
      });
    }

    // OAuth disconnect: POST /api/auth/disconnect/:syncCode
    const mAuthDisc = url.pathname.match(/^\/api\/auth\/disconnect\/([a-z0-9-]{6,64})$/i);
    if (mAuthDisc && request.method === "POST") {
      if (!env.SWINGMATE_KV) return json({ error: "Storage not configured" }, 503);
      const code = mAuthDisc[1].toLowerCase();
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const discL = await rateLimitCheck(env, `disc:${ip}`, 20, 600000);
      if (!discL.allowed) return rateLimited(discL);
      let provider = "all";
      try {
        const body = JSON.parse(await readBoundedText(request.body, 1024));
        if (body && body.provider) provider = body.provider;
      } catch {}
      if (provider === "google" || provider === "all") {
        await env.SWINGMATE_KV.delete(`oauth:google:${code}`);
      }
      if (provider === "microsoft" || provider === "all") {
        await env.SWINGMATE_KV.delete(`oauth:microsoft:${code}`);
      }
      return json({ ok: true });
    }

    // Workers AI Screenshot Parser: POST /api/parse-screenshot
    if (url.pathname === "/api/parse-screenshot" && request.method === "POST") {
      if (!env.AI) return json({ error: "Image reader not configured" }, 503);
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const ssL = await rateLimitCheck(env, `screenshot:${ip}`, 10, 3600000, true);
      if (!ssL.allowed) return rateLimited(ssL);
      const raw = await readBoundedText(request.body, MAX_IMAGE_BYTES);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return json({ error: "Invalid request" }, 400);
      }
      const dataUrl = body?.imageDataUrl;
      if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
        return json({ error: "Missing image" }, 400);
      }
      const promptText =
        'Extract the flight booking from this screenshot. Reply ONLY with a single JSON object with keys: number (e.g. "QF1862"), airline (e.g. "Qantas"), pnr (6-char booking code or ""), origin (3-letter airport code like "PER"), destination (3-letter airport code like "KTA"), departureDate ("YYYY-MM-DD"), departureTime ("HH:MM" 24h), arrivalTime ("HH:MM" 24h). If no flight is visible, reply with {}.';
      let aiText = "";
      try {
        const res = await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: promptText },
                { type: "image_url", image_url: { url: dataUrl } }
              ]
            }
          ],
          max_tokens: 300
        });
        aiText = res?.response || res?.choices?.[0]?.message?.content || "";
      } catch {
        try {
          const b64 = dataUrl.split(",")[1] || "";
          const bin = atob(b64);
          const bytes = new Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const res2 = await env.AI.run("@cf/llava-hf/llava-1.5-7b-hf", {
            image: bytes,
            prompt: promptText,
            max_tokens: 300
          });
          aiText = res2?.description || res2?.response || "";
        } catch (err2) {
          return json({ error: "Could not read screenshot" }, 500);
        }
      }

      let flight = null;
      try {
        const jm = aiText.match(/\{[\s\S]*\}/);
        if (jm) {
          const obj = JSON.parse(jm[0]);
          if (obj && (obj.number || (obj.origin && obj.destination))) {
            const code = String(obj.number || "").slice(0, 2).toUpperCase();
            flight = {
              id: crypto.randomUUID(),
              direction: String(obj.destination || "").toUpperCase() === "PER" ? "out" : "in",
              airline: obj.airline || AIRLINE_MAP[code] || "FIFO",
              number: String(obj.number || "FLIGHT").toUpperCase().replace(/\s+/g, ""),
              pnr: String(obj.pnr || "").toUpperCase().slice(0, 8),
              origin: String(obj.origin || "PER").toUpperCase().slice(0, 4),
              destination: String(obj.destination || "SITE").toUpperCase().slice(0, 4),
              departureDate: /^\d{4}-\d{2}-\d{2}$/.test(obj.departureDate || "")
                ? obj.departureDate
                : new Date().toISOString().slice(0, 10),
              departureTime: /^\d{2}:\d{2}$/.test(obj.departureTime || "") ? obj.departureTime : "06:00",
              arrivalDate: /^\d{4}-\d{2}-\d{2}$/.test(obj.departureDate || "")
                ? obj.departureDate
                : new Date().toISOString().slice(0, 10),
              arrivalTime: /^\d{2}:\d{2}$/.test(obj.arrivalTime || "") ? obj.arrivalTime : "08:00",
              source: "screenshot"
            };
          }
        }
      } catch {}

      if (!flight) {
        const fallback = extractFlightsFromText(aiText);
        if (fallback.length > 0) {
          flight = fallback[0];
          flight.source = "screenshot";
        }
      }
      if (!flight) return json({ error: "Could not read a flight from that screenshot" }, 422);
      return json({ flight });
    }

    // Live Calendar Subscription: GET /api/ics/:syncCode(.ics)
    const mIcs = url.pathname.match(/^\/api\/ics\/([a-z0-9-]{6,64})(?:\.ics)?$/i);
    if (mIcs && request.method === "GET") {
      if (!env.SWINGMATE_KV) return json({ error: "Storage not configured" }, 503);
      const code = mIcs[1].toLowerCase();
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const rl = await rateLimitCheck(env, `ics:${ip}`, 90, 3600000);
      if (!rl.allowed) return rateLimited(rl);
      const [stateDoc, extraFlights] = await Promise.all([
        env.SWINGMATE_KV.get(`state:${code}`, "json"),
        env.SWINGMATE_KV.get(`flights:${code}`, "json")
      ]);
      const icsBody = buildSyncICS(stateDoc, extraFlights || [], url.origin);
      return new Response(icsBody, {
        status: 200,
        headers: {
          "content-type": "text/calendar; charset=utf-8",
          "content-disposition": `inline; filename="swingmate-${code}.ics"`,
          "cache-control": "no-store, max-age=0",
          "access-control-allow-origin": "*"
        }
      });
    }

    // Silent Auto-Sync: GET/PUT /api/state/:syncCode
    const mState = url.pathname.match(/^\/api\/state\/([a-z0-9-]{6,64})$/i);
    if (mState) {
      if (!env.SWINGMATE_KV) return json({ error: "Storage not configured" }, 503);
      const code = mState[1].toLowerCase();
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const rl = await rateLimitCheck(env, `state:${ip}`, 120, 60000);
      if (!rl.allowed) return rateLimited(rl);
      const rlc = await rateLimitCheck(env, `statecode:${code}`, 240, 60000);
      if (!rlc.allowed) return rateLimited(rlc);
      if (request.method === "GET") {
        const doc = await env.SWINGMATE_KV.get(`state:${code}`, "json");
        return json({ state: doc?.state || null, updatedAt: doc?.updatedAt || 0 });
      }
      if (request.method === "PUT") {
        const raw = await readBoundedText(request.body, MAX_STATE_BYTES);
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          return json({ error: "Invalid payload" }, 400);
        }
        if (!body || typeof body.state !== "object" || body.state === null) {
          return json({ error: "Missing state object" }, 400);
        }
        const updatedAt = Number(body.updatedAt) || Date.now();
        await env.SWINGMATE_KV.put(
          `state:${code}`,
          JSON.stringify({ state: body.state, updatedAt }),
          { expirationTtl: 60 * 60 * 24 * 365 }
        );
        return json({ ok: true, updatedAt });
      }
      if (request.method === "DELETE") {
        await env.SWINGMATE_KV.delete(`state:${code}`);
        await env.SWINGMATE_KV.delete(`flights:${code}`);
        await env.SWINGMATE_KV.delete(`push:${code}`);
        for (const prov of ["google", "microsoft"]) {
          await env.SWINGMATE_KV.delete(`oauth:${prov}:${code}`);
        }
        return json({ ok: true });
      }
    }

    // Web Push public key
    if (url.pathname === "/api/push/key" && request.method === "GET") {
      return json({ publicKey: env.VAPID_PUBLIC_KEY || "" });
    }

    // Web Push subscribe/unsubscribe
    const mPush = url.pathname.match(/^\/api\/push\/subscribe\/([a-z0-9-]{6,64})$/i);
    if (mPush) {
      if (!env.SWINGMATE_KV) return json({ error: "Storage not configured" }, 503);
      const code = mPush[1].toLowerCase();
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const recvL = await rateLimitCheck(env, `push:${ip}`, 60, 3600000);
      if (!recvL.allowed) return rateLimited(recvL);
      if (request.method === "POST") {
        const raw = await readBoundedText(request.body, 8192);
        let sub;
        try {
          sub = JSON.parse(raw);
        } catch {
          return json({ error: "Invalid subscription" }, 400);
        }
        if (!sub || typeof sub.endpoint !== "string" || !sub.endpoint.startsWith("https://") || !sub.keys?.p256dh || !sub.keys?.auth) {
          return json({ error: "Invalid push subscription" }, 400);
        }
        await env.SWINGMATE_KV.put(`push:${code}`, JSON.stringify(sub), {
          expirationTtl: 60 * 60 * 24 * 365
        });
        return json({ ok: true });
      }
      if (request.method === "DELETE") {
        await env.SWINGMATE_KV.delete(`push:${code}`);
        return json({ ok: true });
      }
    }

    // GET / DELETE /api/flights/:code -> trigger live OAuth inbox check + return flights
    const mGet = url.pathname.match(/^\/api\/flights\/([a-z0-9-]{6,64})$/i);
    if (mGet) {
      if (!env.SWINGMATE_KV) return json({ error: "Storage not configured" }, 503);
      const code = mGet[1].toLowerCase();
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const rl = await rateLimitCheck(env, `flights:${ip}`, 240, 3600000);
      if (!rl.allowed) return rateLimited(rl);
      if (request.method === "GET") {
      for (const prov of ["microsoft", "google"]) {
        const key = `oauth:${prov}:${code}`;
        const rec = await env.SWINGMATE_KV.get(key, "json");
        if (!rec?.encRefresh) continue;
        try {
          const refreshTok = await decryptSecret(rec.encRefresh, env);
          if (!refreshTok) continue;
          const tokData = await refreshAccessToken(prov, refreshTok, env);
          if (tokData.access_token) {
            if (tokData.refresh_token && tokData.refresh_token !== refreshTok) {
              rec.encRefresh = await encryptSecret(tokData.refresh_token, env);
              await env.SWINGMATE_KV.put(key, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 365 });
            }
            await syncProviderForUser(prov, code, tokData.access_token, env);
          }
        } catch (err) {
          console.error(JSON.stringify({ event: "live_sync_error", prov, code, error: String(err) }));
        }
      }
      const flights = (await env.SWINGMATE_KV.get(`flights:${code}`, "json")) || [];
      return json({ flights });
      }
      if (request.method === "DELETE") {
        await env.SWINGMATE_KV.delete(`flights:${code}`);
        return json({ ok: true });
      }
    }

    // Serve SwingMate PWA static assets
    return env.ASSETS.fetch(request);
  }
};
