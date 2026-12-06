// SwingMate Cloudflare Worker — Serves Static Assets + Auto-Imports Forwarded Flight Emails via Cloudflare Email Routing
const MAX_EMAIL_BYTES = 512 * 1024; // 512 KB cap to prevent unbounded memory buffering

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
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers": "Content-Type"
    }
  });
}

function validCode(code) {
  return typeof code === "string" && /^[a-z0-9-]{6,32}$/i.test(code);
}

async function readBoundedText(stream, maxBytes) {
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

function extractFlightsFromText(raw) {
  const text = String(raw || "").replace(/=\r?\n/g, "").replace(/=3D/gi, "=");
  const flights = [];

  // 1. Check for embedded ICS VEVENT blocks (CTM / FCM / Qantas invites)
  const vevents = text.split("BEGIN:VEVENT").slice(1);
  for (const ev of vevents) {
    const sum = (ev.match(/SUMMARY[^:]*:([^\r\n]+)/i) || [])[1] || "";
    const desc = (ev.match(/DESCRIPTION[^:]*:([^\r\n]+)/i) || [])[1] || "";
    const dtS = ev.match(/DTSTART[^:]*:(\d{8})T(\d{4})/i);
    const dtE = ev.match(/DTEND[^:]*:(\d{8})T(\d{4})/i);
    const parsed = parseSingleFlight(sum + " " + desc);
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

function parseSingleFlight(text) {
  const clean = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const fm = clean.match(/\b(QF|VA|JQ|ZL|QQ|TL|XR)\s?(\d{2,4})\b/i);
  if (!fm) return null;

  const pnrM = clean.match(/(?:ref|pnr|booking|confirmation)[:\s#-]*([A-Z0-9]{6})\b/i);
  const rm = clean.match(/\b([A-Z]{3})\s*(?:->|→|-|to)\s*([A-Z]{3})\b/);
  let origin = rm ? rm[1] : "";
  let dest = rm ? rm[2] : "";
  if (!origin || !dest) {
    const codes = clean.match(/\b(PER|KTA|PHE|ZNE|PBO|BME|KGI|LEA|GTE|KNX|ADL|BNE|SYD|MEL|DRW|TSV|MKY|ROK|ISA)\b/g) || [];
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
    const dm = clean.match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s+(20\d{2}))?\b/i);
    if (dm) {
      const mos = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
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

export default {
  // Inbound Email Worker handler (Cloudflare Email Routing -> Send to Worker)
  async email(message, env, ctx) {
    try {
      const to = (message.to || "").toLowerCase();
      // Match flights+<code>@domain.com or <code>@domain.com
      const plusM = to.match(/\+([a-z0-9-]{6,32})@/);
      const localM = to.match(/^([a-z0-9-]{6,32})@/);
      const syncCode = plusM ? plusM[1] : (localM ? localM[1] : null);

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
          expirationTtl: 60 * 60 * 24 * 180 // 180 days
        })
      );
      console.log(JSON.stringify({ event: "email_imported", syncCode, count: parsed.length }));
    } catch (err) {
      console.error(JSON.stringify({ event: "email_error", error: String(err) }));
    }
  },

  // HTTP handler: API routes + Static Assets fallback
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return json({ ok: true });
    }

    // Health check so frontend knows Cloudflare Email Sync is active
    if (url.pathname === "/api/health") {
      return json({ ok: true, emailSync: Boolean(env.SWINGMATE_KV) });
    }

    // GET /api/flights/:code -> return auto-imported flights
    const mGet = url.pathname.match(/^\/api\/flights\/([a-z0-9-]{6,32})$/i);
    if (mGet && request.method === "GET") {
      if (!env.SWINGMATE_KV) return json({ error: "KV not configured" }, 503);
      const code = mGet[1].toLowerCase();
      const flights = (await env.SWINGMATE_KV.get(`flights:${code}`, "json")) || [];
      return json({ flights });
    }

    // DELETE /api/flights/:code -> clear synced queue after client merges
    if (mGet && request.method === "DELETE") {
      if (!env.SWINGMATE_KV) return json({ error: "KV not configured" }, 503);
      await env.SWINGMATE_KV.delete(`flights:${mGet[1].toLowerCase()}`);
      return json({ ok: true });
    }

    // Serve SwingMate PWA static assets
    return env.ASSETS.fetch(request);
  }
};
