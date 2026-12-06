// SwingMate Cloudflare Worker — Static Assets, Silent Sync, Email Routing & Lock-Screen Alerts
const MAX_EMAIL_BYTES = 512 * 1024;
const MAX_STATE_BYTES = 256 * 1024;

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
  return typeof code === "string" && /^[a-z0-9-]{6,32}$/i.test(code);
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

  // 2. Fallback to plain-text / HTML email extraction
  const single = parseSingleFlight(text);
  if (single) flights.push(single);
  return flights;
}

export function parseSingleFlight(text) {
  const clean = String(text || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&rarr;/gi, "->")
    .replace(/\s+/g, " ")
    .trim();

  const fm = clean.match(/\b(QF|VA|JQ|ZL|QQ|TL|XR)\s?(\d{2,4})\b/i);
  if (!fm) return null;

  const pnrM = clean.match(
    /\b(?:booking\s*(?:reference|ref|code)|reference|ref|pnr|confirmation(?:\s*number)?|record\s*locator)\b[:\s#-]+([A-Z0-9]{6})\b/i
  );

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
  let depDate = new Date().toISOString().slice(0, 10);
  const isoM = clean.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (isoM) {
    depDate = isoM[1];
  } else {
    const dm = clean.match(
      /\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s+(20\d{2}))?\b/i
    );
    if (dm) {
      const mos = {
        jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
        jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12"
      };
      const yr = dm[3] || String(new Date().getFullYear());
      depDate = `${yr}-${mos[dm[2].toLowerCase().slice(0, 3)]}-${String(dm[1]).padStart(2, "0")}`;
    }
  }

  const code = fm[1].toUpperCase();
  return {
    id: crypto.randomUUID(),
    direction: dest === "PER" ? "out" : "in",
    airline: AIRLINE_MAP[code] || "FIFO",
    number: code + fm[2],
    pnr: pnrM ? pnrM[1].toUpperCase() : "",
    origin: origin || "PER",
    destination: dest || "SITE",
    departureDate: depDate,
    departureTime: times[0] ? times[0].padStart(5, "0") : "06:00",
    arrivalDate: depDate,
    arrivalTime: times[1] ? times[1].padStart(5, "0") : "08:00",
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

export default {
  // Inbound Email Worker handler (Cloudflare Email Routing -> Send to Worker)
  async email(message, env, ctx) {
    try {
      const to = (message.to || "").toLowerCase();
      const plusM = to.match(/\+([a-z0-9-]{6,32})@/);
      const localM = to.match(/^([a-z0-9-]{6,32})@/);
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

  // Cron trigger: check upcoming flights for T-80h seat drop & T-24h check-in alerts
  async scheduled(event, env, ctx) {
    if (!env.SWINGMATE_KV || !env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return;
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

          const windows = [
            {
              kind: "t80",
              target: depMs - 80 * 3600000,
              title: `Qantas Seats Open — ${f.number}`,
              body: `80-hour seat drop is open for ${f.number} (${f.origin} to ${f.destination}).${f.pnr ? " Booking code: " + f.pnr : ""}`
            },
            {
              kind: "t24",
              target: depMs - 24 * 3600000,
              title: `Check-In Open — ${f.number}`,
              body: `24-hour online check-in is open for ${f.number} (${f.origin} to ${f.destination}).${f.pnr ? " Booking code: " + f.pnr : ""}`
            }
          ];

          for (const w of windows) {
            if (now >= w.target - 5 * 60000 && now <= w.target + 20 * 60000) {
              const sentKey = `sent:${code}:${f.id || f.number + f.departureDate}:${w.kind}`;
              const already = await env.SWINGMATE_KV.get(sentKey);
              if (already) continue;

              try {
                const resp = await sendWebPush(sub, { title: w.title, body: w.body, url: "/" }, env);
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
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return json({ ok: true });
    }

    // Health check
    if (url.pathname === "/api/health") {
      return json({
        ok: true,
        emailSync: Boolean(env.SWINGMATE_KV),
        pushEnabled: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY),
        emailDomain: env.EMAIL_DOMAIN || "8368872.xyz"
      });
    }

    // Silent Auto-Sync: GET/PUT /api/state/:syncCode
    const mState = url.pathname.match(/^\/api\/state\/([a-z0-9-]{6,32})$/i);
    if (mState) {
      if (!env.SWINGMATE_KV) return json({ error: "Storage not configured" }, 503);
      const code = mState[1].toLowerCase();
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
    }

    // Web Push public key
    if (url.pathname === "/api/push/key" && request.method === "GET") {
      return json({ publicKey: env.VAPID_PUBLIC_KEY || "" });
    }

    // Web Push subscribe/unsubscribe
    const mPush = url.pathname.match(/^\/api\/push\/subscribe\/([a-z0-9-]{6,32})$/i);
    if (mPush) {
      if (!env.SWINGMATE_KV) return json({ error: "Storage not configured" }, 503);
      const code = mPush[1].toLowerCase();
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

    // GET / DELETE /api/flights/:code -> return/clear auto-imported flights
    const mGet = url.pathname.match(/^\/api\/flights\/([a-z0-9-]{6,32})$/i);
    if (mGet && request.method === "GET") {
      if (!env.SWINGMATE_KV) return json({ error: "Storage not configured" }, 503);
      const code = mGet[1].toLowerCase();
      const flights = (await env.SWINGMATE_KV.get(`flights:${code}`, "json")) || [];
      return json({ flights });
    }
    if (mGet && request.method === "DELETE") {
      if (!env.SWINGMATE_KV) return json({ error: "Storage not configured" }, 503);
      await env.SWINGMATE_KV.delete(`flights:${mGet[1].toLowerCase()}`);
      return json({ ok: true });
    }

    // Serve SwingMate PWA static assets
    return env.ASSETS.fetch(request);
  }
};
