// SwingMate Cloudflare Worker — Static Assets, Silent Sync, Email Routing & Lock-Screen Alerts
import { handlePartnerSync } from "./partner-sync.mjs";
import { handleAccount, isAccountCallback } from "./accounts.mjs";
import { extractFlightsFromText, flightLegKey, readScreenshotFlights } from "../flight-import.mjs";
export { AccountSync } from "./accounts.mjs";
export { extractFlightsFromText };
const MAX_EMAIL_BYTES = 512 * 1024;
const MAX_STATE_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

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

  if (roster.workMode === "residential") {
    const hours = roster.shiftHours || {};
    const stamp = new Date(stateDoc.updatedAt || Date.now()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    for (let day = 0; day < 90; day++) {
      const date = addDaysUTC(todayPerth, day);
      let offset = (mod + day) % cyc;
      const block = blocks.find(b => { if (offset < b.days) return true; offset -= b.days; return false; });
      const edit = roster.shiftEdits?.[date];
      const type = edit?.type || block?.type;
      if (type !== "day" && type !== "night") continue;
      const night = type === "night";
      const start = edit?.start || (night ? hours.nightStart || "19:00" : hours.dayStart || "07:00");
      const end = edit?.end || (night ? hours.nightEnd || "07:00" : hours.dayEnd || "15:00");
      lines.push("BEGIN:VEVENT", `UID:local-${date}@swingmate`, `DTSTAMP:${stamp}`,
        `DTSTART:${formatICSLdt(date, start)}`, `DTEND:${formatICSLdt(end <= start ? addDaysUTC(date, 1) : date, end)}`,
        `SUMMARY:${night ? "Night shift" : "Work shift"}`, "END:VEVENT");
    }
    return [...lines, "END:VCALENDAR", ""].join("\r\n");
  }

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

async function sendWebPush(sub, payloadObj, env, ttl = 86400) {
  const jwt = await signVapidJwt(sub.endpoint, env);
  const body = await encryptWebPush(payloadObj, sub);
  return fetch(sub.endpoint, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(ttl)
    },
    body
  });
}

const SMOKO_GRACE_MS = 5 * 60000;

function validSmokoSubscription(sub) {
  try {
    const u = new URL(sub.endpoint);
    const trusted = /^(?:fcm\.googleapis\.com|(?:[\w-]+\.)*push\.apple\.com|(?:[\w-]+\.)*push\.services\.mozilla\.com|(?:[\w-]+\.)*notify\.windows\.com)$/i;
    return u.protocol === "https:" && !u.username && !u.password && !u.port && trusted.test(u.hostname) &&
      /^[\w-]{87}$/.test(sub.keys.p256dh) && /^[\w-]{22}$/.test(sub.keys.auth);
  } catch { return false; }
}

// One replaceable alarm per device capability; no idle polling or roster scans.
export class SmokoReminder {
  constructor(ctx, env) { this.storage = ctx.storage; this.env = env; }

  async fetch(request) {
    if (request.method === "DELETE") {
      await this.storage.transaction(async tx => {
        await tx.delete("pending");
        await tx.deleteAlarm();
      });
      return json({ ok: true });
    }
    const { at, times = [at], shiftDate, subscription } = await request.json();
    const shiftStart = Date.parse(`${shiftDate}T00:00:00Z`);
    if (!Array.isArray(times) || !times.length || times.length > 3 || times[0] !== at ||
        times.some((t,i) => !Number.isSafeInteger(t) || t <= Date.now() || t > Date.now() + 60 * 86400000 ||
          (i > 0 && t <= times[i-1]) || t < shiftStart - 14 * 3600000 || t > shiftStart + 60 * 3600000) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(shiftDate) || !Number.isFinite(shiftStart) ||
        new Date(shiftStart).toISOString().slice(0, 10) !== shiftDate ||
        at < shiftStart - 14 * 3600000 || at > shiftStart + 60 * 3600000 ||
        !validSmokoSubscription(subscription)) return json({ error: "Invalid shift, break time or push subscription." }, 400);
    await this.storage.transaction(async tx => {
      await tx.put("pending", { at, remaining: times.slice(1), shiftDate, subscription });
      await tx.setAlarm(at);
    });
    return json({ ok: true, at, shiftDate });
  }

  async alarm() {
    // Claim before dispatch: an alarm retry must never send a second break alert.
    const reminder = await this.storage.transaction(async tx => {
      const pending = await tx.get("pending");
      if (!pending) return;
      if (pending.at > Date.now()) { await tx.setAlarm(pending.at); return; }
      const [next, ...remaining] = pending.remaining || [];
      if (next) {
        await tx.put("pending", {...pending, at: next, remaining});
        await tx.setAlarm(next);
      } else await tx.delete("pending");
      return pending;
    });
    if (!reminder) return;
    const ttl = Math.floor((reminder.at + SMOKO_GRACE_MS - Date.now()) / 1000);
    if (ttl <= 0) return;
    const result = await sendWebPush(reminder.subscription, {
      title: "Smoko time", body: `Break reminder for your ${reminder.shiftDate} shift.`,
      tag: `smoko-${reminder.shiftDate}`, url: "/"
    }, this.env, ttl);
    if (!result.ok) console.warn("Smoko push not accepted:", result.status);
  }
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
    const dup = mergedF.some(x => flightLegKey(x) === flightLegKey(f));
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
      const dup = stateFlights.some(x => flightLegKey(x) === flightLegKey(f));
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

function extractGmailParts(payload, out, calendarAttachments) {
  if (!payload) return;
  if (payload.body?.data && (!payload.mimeType || payload.mimeType.startsWith("text/") || payload.mimeType === "application/ics")) {
    out.push(decodeB64UrlText(payload.body.data));
  } else if (payload.body?.attachmentId && payload.body.size <= MAX_EMAIL_BYTES &&
      (/\.ics$/i.test(payload.filename || "") || ["text/calendar", "application/ics"].includes(payload.mimeType))) {
    calendarAttachments.push(payload.body.attachmentId);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) extractGmailParts(part, out, calendarAttachments);
  }
}

async function syncProviderForUser(provider, syncCode, accessToken, env, manual = false) {
  const allFound = [];
  let incomplete = false;
  if (provider === "google") {
    const q = '{filename:ics "flight itinerary" "flight booking" "e-ticket" ({Qantas Virgin Alliance "Network Aviation" CTM FCM Rex Jetstar Airnorth} {flight booking itinerary confirmation})} newer_than:1y';
    const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}&maxResults=${manual ? 25 : 15}`;
    const listRes = await fetch(listUrl, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!listRes.ok) throw new Error(`Gmail search failed (${listRes.status})`);
    const listData = await listRes.json();
    const msgs = Array.isArray(listData.messages) ? listData.messages : [];
    let attachmentsRemaining = 5;
    for (const m of msgs) {
      const messageUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(m.id)}`;
      const headers = { Authorization: `Bearer ${accessToken}` };
      const msgRes = await fetch(`${messageUrl}?format=full`, { headers });
      if (!msgRes.ok) {
        incomplete = true;
        continue;
      }
      const msgData = await msgRes.json();
      const subj =
        (msgData.payload?.headers || []).find((h) => h.name?.toLowerCase() === "subject")?.value || "";
      const parts = [];
      const calendarAttachments = [];
      extractGmailParts(msgData.payload, parts, calendarAttachments);
      for (const id of calendarAttachments.slice(0, attachmentsRemaining)) {
        attachmentsRemaining--;
        try {
          const attachment = await fetch(`${messageUrl}/attachments/${encodeURIComponent(id)}`, { headers });
          if (!attachment.ok) { incomplete = true; continue; }
          parts.push(decodeB64UrlText((await attachment.json()).data));
        } catch { incomplete = true; }
      }
      const parsed = extractFlightsFromText(`${subj}\n${parts.join("\n")}`);
      for (const f of parsed) {
        f.source = "gmail-auto-import";
        allFound.push(f);
      }
    }
  } else if (provider === "microsoft") {
    const keywords = [
      "from:Qantas", "subject:Qantas", "subject:itinerary", "subject:flight", "subject:booking",
      "subject:e-ticket", "from:Virgin", "from:Alliance", "from:CTM", "from:FCM", "from:Rex", "from:Jetstar", "from:Airnorth"
    ];
    const searchQ = `"${keywords.join(" OR ")}"`;
    const endpoint = `https://graph.microsoft.com/v1.0/me/messages?$search=${encodeURIComponent(searchQ)}&$top=${manual ? 25 : 10}&$select=id,subject,receivedDateTime,body`;
    const res = await fetch(endpoint, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) throw new Error(`Outlook search failed (${res.status})`);
    const data = await res.json();
    const cutoff = Date.now() - 365 * 86400000;
    for (const m of Array.isArray(data.value) ? data.value : []) {
      if (m.receivedDateTime && Date.parse(m.receivedDateTime) < cutoff) continue;
      const parsed = extractFlightsFromText(`${m.subject || ""}\n${m.body?.content || ""}`);
      for (const f of parsed) {
        f.source = "outlook-auto-import";
        allFound.push(f);
      }
    }
  }
  const added = await mergeFlightsIntoKV(syncCode, allFound, env);
  if (incomplete) throw new Error("Some Gmail booking messages could not be read");
  return added;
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

      ctx.waitUntil(mergeFlightsIntoKV(syncCode, parsed, env));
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
    if (url.pathname === "/api/partner/link" || url.pathname === "/api/partner/read") {
      const limit = await rateLimitCheck(env, `partner:${request.headers.get("CF-Connecting-IP") || "unknown"}`, 120, 60000);
      if (!limit.allowed) return rateLimited(limit);
      return handlePartnerSync(request, env, {encryptSecret, decryptSecret});
    }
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
      return Response.redirect(`${url.origin}/?v=49&tab=Flights&connected=google`, 302);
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
      return Response.redirect(`${url.origin}/?v=49&tab=Flights&connected=microsoft`, 302);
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
        'Extract every visible flight leg, including outbound and return. Reply only with a JSON array of rows: [flight number, origin IATA, destination IATA, departure date YYYY-MM-DD, departure time HH:MM, arrival date YYYY-MM-DD, arrival time HH:MM, booking code]. Use empty strings for missing values. Do not invent flights or departure dates. Reply [] if none.';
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

      const flights = readScreenshotFlights(aiText);
      if (!flights.length) return json({ error: "Could not read a dated flight from that screenshot" }, 422);
      return json({ flights, flight: flights[0] });
    }

    // Calendar apps receive a read-only capability, never the device backup code.
    if (url.pathname === "/api/calendar-link" && request.method === "POST") {
      if (request.headers.get("Origin") !== url.origin) return json({error: "Origin not allowed"}, 403);
      let source;
      if (url.searchParams.has("account")) {
        const profile = await handleAccount(new Request(url.origin + "/api/account/state", {headers: request.headers}), new URL("/api/account/state", url), env);
        if (!profile.ok) return profile;
        source = "account:" + (await profile.json()).id;
      } else {
        const code = url.searchParams.get("device") || "";
        if (!/^[a-z0-9-]{6,64}$/.test(code)) return json({error: "Invalid device"}, 400);
        source = "device:" + code;
      }
      const {iv, ct} = await encryptSecret("calendar:" + source, env);
      return json({path: `/api/calendar/${iv}.${ct}.ics`});
    }
    const feed = url.pathname.match(/^\/api\/calendar\/([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{30,160})\.ics$/);
    if (feed && request.method === "GET") {
      let source;
      try { source = await decryptSecret({iv: feed[1], ct: feed[2]}, env); } catch { return json({error: "Unknown calendar"}, 404); }
      const owner = /^calendar:(device|account):([a-z0-9-]{6,64})$/.exec(source);
      if (!owner) return json({error: "Unknown calendar"}, 404);
      let doc, flights = [];
      if (owner[1] === "account") {
        const stub = env.ACCOUNT_SYNC.get(env.ACCOUNT_SYNC.idFromName(owner[2]));
        doc = await (await stub.fetch("https://account/calendar")).json();
      } else {
        doc = await env.SWINGMATE_KV.get(`state:${owner[2]}`, "json");
        if (doc?.state?.roster?.workMode !== "residential") flights = await env.SWINGMATE_KV.get(`flights:${owner[2]}`, "json");
      }
      if (!doc?.state?.roster) return json({error: "Calendar unavailable"}, 404);
      return new Response(buildSyncICS(doc, flights, url.origin), {headers: {"Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "no-store"}});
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
    if (url.pathname === "/api/smoko") {
      if (!["PUT", "DELETE"].includes(request.method)) return json({ error: "Method not allowed" }, 405);
      if (request.headers.get("Origin") !== url.origin) return json({ error: "Origin not allowed" }, 403);
      const capability = request.headers.get("Authorization") || "";
      if (!/^Bearer [a-f0-9-]{36}$/.test(capability)) return json({ error: "Device token required" }, 401);
      if (!env.SMOKO_REMINDERS || (request.method === "PUT" && (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY))) {
        return json({ error: "Smoko push is unavailable. Set a phone alarm instead." }, 503);
      }
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const limit = await rateLimitCheck(env, `smoko:${ip}`, 60, 600000);
      if (!limit.allowed) return rateLimited(limit);
      let body;
      if (request.method === "PUT") {
        try {
          body = JSON.parse(await readBoundedText(request.body, 8192));
          if (!body || typeof body !== "object") throw new Error();
        } catch { return json({ error: "Invalid reminder" }, 400); }
      }
      const stub = env.SMOKO_REMINDERS.get(env.SMOKO_REMINDERS.idFromName(capability));
      return stub.fetch("https://smoko/reminder", { method: request.method, body: JSON.stringify(body) });
    }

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
        const inboxes = [];
        for (const prov of ["microsoft", "google"]) {
          const key = `oauth:${prov}:${code}`;
          const rec = await env.SWINGMATE_KV.get(key, "json");
          if (!rec) continue;
          try {
            const refreshTok = await decryptSecret(rec.encRefresh, env);
            if (!refreshTok) throw new Error("Inbox credentials could not be read");
            const tokData = await refreshAccessToken(prov, refreshTok, env);
            if (tokData.error === "invalid_grant") {
              inboxes.push({ provider: prov, status: "reconnect" });
              continue;
            }
            if (!tokData.access_token) throw new Error("Inbox access could not be refreshed");
            if (tokData.refresh_token && tokData.refresh_token !== refreshTok) {
              rec.encRefresh = await encryptSecret(tokData.refresh_token, env);
              await env.SWINGMATE_KV.put(key, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 365 });
            }
            await syncProviderForUser(prov, code, tokData.access_token, env, url.searchParams.get("scan") === "1");
            inboxes.push({ provider: prov, status: "checked" });
          } catch (err) {
            inboxes.push({ provider: prov, status: "failed" });
            console.error(JSON.stringify({ event: "live_sync_error", provider: prov, error: String(err) }));
          }
        }
        const flights = (await env.SWINGMATE_KV.get(`flights:${code}`, "json")) || [];
        return json({ flights, inboxes });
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
