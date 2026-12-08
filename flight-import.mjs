const AIRLINES = {
  QF: "Qantas", VA: "Virgin Australia", JQ: "Jetstar", ZL: "Rex",
  QQ: "Alliance", TL: "Airnorth", XR: "Maroomba"
};
const KNOWN_AIRPORTS = /\b(PER|KTA|PHE|ZNE|PBO|BME|KGI|LEA|GTE|KNX|ADL|BNE|SYD|MEL|DRW|TSV|MKY|ROK|ISA)\b/g;
const FLIGHT_NUMBER = /\b(QF|VA|JQ|ZL|QQ|TL|XR)\s*(\d{1,4})\b/i;
const FLIGHT_NUMBERS = new RegExp(FLIGHT_NUMBER.source, "gi");
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const AIRPORT_ZONES = {
  Perth: "PER KTA PHE ZNE PBO BME KGI LEA KNX GET", Darwin: "DRW GTE",
  Brisbane: "BNE TSV MKY ROK ISA CNS", Adelaide: "ADL OLP",
  Sydney: "SYD NTL", Melbourne: "MEL", Hobart: "HBA"
};

function validDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date + "T00:00:00Z");
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === date;
}

function cleanFlightText(text) {
  return String(text || "")
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&rarr;/gi, "->")
    .replace(/\s+/g, " ")
    .trim();
}

function bookingReference(text) {
  return (text.match(/\b(?:booking\s*(?:reference|ref|code)|reference|ref|pnr|confirmation(?:\s*number)?|record\s*locator)\b[:\s#-]+([A-Z0-9]{6})\b/i)?.[1] || "").toUpperCase();
}

function dateFromText(text) {
  const iso = text.match(/\b20\d{2}-\d{2}-\d{2}\b/);
  if (iso) return iso[0];
  const au = text.match(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/);
  if (au) return `${au[3]}-${au[2].padStart(2, "0")}-${au[1].padStart(2, "0")}`;
  const dmy = text.match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s+(20\d{2}))?\b/i);
  if (!dmy) return "";
  const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(dmy[2].toLowerCase()) + 1;
  return `${dmy[3] || new Date().getFullYear()}-${String(month).padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
}

function booking(row, defaultSource = "email-auto-import") {
  const number = String(row.number || "").toUpperCase().replace(/\s+/g, "");
  const origin = String(row.origin || "").trim().toUpperCase();
  const destination = String(row.destination || "").trim().toUpperCase();
  const departureDate = row.departureDate;
  const pnr = String(row.pnr || "").toUpperCase();
  if (!/^[A-Z]{2}\d{1,4}$/.test(number) || !/^[A-Z]{3}$/.test(origin) ||
      !/^[A-Z]{3}$/.test(destination) || origin === destination || !validDate(departureDate)) return null;
  return {
    id: crypto.randomUUID(), number, origin, destination, departureDate,
    arrivalDate: validDate(row.arrivalDate) && row.arrivalDate >= departureDate ? row.arrivalDate : departureDate,
    departureTime: TIME.test(row.departureTime) ? row.departureTime : "",
    arrivalTime: TIME.test(row.arrivalTime) ? row.arrivalTime : "",
    airline: AIRLINES[number.slice(0, 2)] || String(row.airline || "FIFO").slice(0, 48),
    pnr: /^[A-Z0-9]{5,8}$/.test(pnr) ? pnr : "",
    direction: destination === "PER" ? "out" : "in",
    source: defaultSource
  };
}

export function flightLegKey(flight) {
  return [flight.number, flight.departureDate, flight.origin, flight.destination]
    .map(value => String(value || "").replace(/\s+/g, "").toUpperCase()).join("|");
}

function parseSingleFlight(text, departure, arrival) {
  const clean = cleanFlightText(text);
  const number = clean.match(FLIGHT_NUMBER);
  if (!number) return null;
  const route = clean.match(/\(([A-Z]{3})\)\s*(?:->|→|-|to)\s*[^()]*\(([A-Z]{3})\)/) ||
    clean.match(/\b([A-Z]{3})\s*(?:->|→|-|to)\s*([A-Z]{3})\b/) || [null, ...(clean.match(KNOWN_AIRPORTS) || [])];
  const times = [...clean.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)(?!\d)(?:\s*([AP]M)\b)?/gi)].map(([, h, m, meridiem]) => {
    const hour = meridiem ? Number(h) % 12 + (meridiem.toUpperCase() === "PM" ? 12 : 0) : Number(h);
    return `${String(hour).padStart(2, "0")}:${m}`;
  });
  const leave = calendarLocal(departure, route[1]);
  const land = calendarLocal(arrival, route[2]);
  return booking({
    number: number[1] + number[2], origin: route[1], destination: route[2],
    departureDate: leave?.date || dateFromText(clean), departureTime: leave?.time || times[0],
    arrivalDate: land?.date, arrivalTime: land?.time || times[1],
    pnr: bookingReference(clean)
  });
}

function calendarTiming(event, property) {
  const dateTime = new RegExp(`^${property}(?:;[^:\\r\\n]*)?:(\\d{4})(\\d{2})(\\d{2})T(\\d{2})(\\d{2})(?:\\d{2})?(Z)?`, "mi").exec(event);
  return dateTime ? { date: `${dateTime[1]}-${dateTime[2]}-${dateTime[3]}`, time: `${dateTime[4]}:${dateTime[5]}`, utc: Boolean(dateTime[6]) } : null;
}

function calendarLocal(value, airport) {
  if (!value?.utc || !validDate(value.date) || !TIME.test(value.time)) return value;
  const zone = Object.keys(AIRPORT_ZONES).find(name => AIRPORT_ZONES[name].split(" ").includes(airport));
  if (!zone) return value;
  const instant = new Date(`${value.date}T${value.time}:00Z`);
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: `Australia/${zone}`, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(instant);
  const clock = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { date: `${clock.year}-${clock.month}-${clock.day}`, time: `${clock.hour}:${clock.minute}` };
}

function decodeBookingEmail(raw) {
  // MIME base64 is common in saved .eml messages. Decode only textual itinerary parts.
  return raw.replace(/^Content-Type:[ \t]*(?:text\/(?:plain|html|calendar)|application\/ics)\b[^\r\n]*(?:\r?\n[^\r\n]+)*\r?\n\r?\n([A-Za-z0-9+/=\s]+?)(?=\r?\n--|(?![\s\S]))/gim,
    (part, encoded) => {
      if (!/^Content-Transfer-Encoding:\s*base64\s*$/im.test(part.split(/\r?\n\r?\n/, 1)[0])) return part;
      try {
        const bytes = Uint8Array.from(atob(encoded.replace(/\s+/g, "")), char => char.charCodeAt(0));
        return new TextDecoder().decode(bytes);
      } catch { return part; }
    });
}

export function extractFlightsFromText(raw) {
  const text = decodeBookingEmail(String(raw || "")).replace(/=\r?\n/g, "").replace(/=3D/gi, "=");
  const reference = bookingReference(cleanFlightText(text));
  const legs = new Map();
  function add(flight) {
    if (!flight) return;
    flight.pnr ||= reference;
    const key = flightLegKey(flight);
    const existing = legs.get(key);
    // Multipart emails often contain two copies of each flight.
    if (!existing || (!existing.departureTime && flight.departureTime)) legs.set(key, flight);
  }

  const calendar = text.replace(/\r?\n[ \t]/g, "");
  for (const event of calendar.matchAll(/BEGIN:VEVENT([\s\S]*?)END:VEVENT/gi)) {
    const departure = calendarTiming(event[1], "DTSTART");
    const arrival = calendarTiming(event[1], "DTEND");
    if (!departure) continue;
    const fields = [...event[1].matchAll(/^(?:SUMMARY|LOCATION|DESCRIPTION)(?:;[^:\r\n]*)?:([^\r\n]+)/gmi)];
    add(parseSingleFlight(fields.map(field => field[1]).join(" "), departure, arrival));
  }
  if (legs.size) return [...legs.values()];

  // Keep itinerary rows separate so dates and routes don't leak between legs.
  const rows = text.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\b[^>]*\/?>|<\/(?:div|p|tr|li)>/gi, "\n").split(/\r?\n/);
  for (const row of rows) {
    if ([...row.matchAll(FLIGHT_NUMBERS)].length === 1) add(parseSingleFlight(row));
  }
  const clean = cleanFlightText(text);
  const markers = [...clean.matchAll(FLIGHT_NUMBERS)];
  if (markers.length > 1) {
    const completeNumbers = new Set([...legs.values()].map(flight => flight.number));
    for (let i = 0; i < markers.length; i++) {
      if (completeNumbers.has(markers[i][0].replace(/\s/g, "").toUpperCase())) continue;
      add(parseSingleFlight(clean.slice(markers[i].index, markers[i + 1]?.index)));
    }
  } else if (!legs.size && markers.length === 1) {
    add(parseSingleFlight(clean));
  }
  return [...legs.values()];
}

export function readScreenshotFlights(response) {
  const text = typeof response === "string" ? response : "";
  let rows = [];
  try {
    const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
    rows = Array.isArray(parsed) ? (typeof parsed[0] === "string" ? [parsed] : parsed) :
      Array.isArray(parsed?.flights) ? parsed.flights : [parsed];
  } catch {
    // A long itinerary can reach the response limit. Keep complete leg rows only.
    for (const match of text.matchAll(/\[[^\[\]]*\]/g)) {
      try { rows.push(JSON.parse(match[0])); } catch {}
    }
    if (!rows.length) return extractFlightsFromText(text).map(flight => ({ ...flight, source: "screenshot" }));
  }
  const unique = new Map();
  for (const row of rows.slice(0, 20)) {
    const [number, origin, destination, departureDate, departureTime, arrivalDate, arrivalTime, pnr] = Array.isArray(row) ? row : [];
    const record = Array.isArray(row) ? { number, origin, destination, departureDate, departureTime, arrivalDate, arrivalTime, pnr } : row;
    const flight = record && booking(record, "screenshot");
    if (flight) unique.set(flightLegKey(flight), flight);
  }
  return [...unique.values()];
}

export function readFlightScreenshotText(raw, today) {
  const airports = { Perth: "PER", Karratha: "KTA", "Port Hedland": "PHE", Newman: "ZNE", "Paraburdoo": "PBO",
    Broome: "BME", Kalgoorlie: "KGI", Learmonth: "LEA", "Groote Eylandt": "GTE", Kununurra: "KNX" };
  const heading = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*[,\s]+)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?(?:[,\s]+(20\d{2}))?$/i;
  const inferredYear = Number(today.slice(0, 4));
  const blocks = [[]];
  for (const line of String(raw || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
    const date = heading.exec(line);
    if (date) {
      const day = dateFromText(`${date[1]} ${date[2]} ${date[3] || inferredYear}`);
      const next = !date[3] && day < today ? `${inferredYear + 1}${day.slice(4)}` : day;
      blocks.push([next]);
    } else {
      blocks.at(-1).push(line);
    }
  }
  const flights = new Map();
  for (const block of blocks) {
    let text = block.join("\n");
    for (const [city, code] of Object.entries(airports)) {
      const name = new RegExp(`\\b${city}\\b(?!\\s*\\(?${code}\\b)`, "gi");
      text = text.replace(name, code);
    }
    const date = validDate(block[0]) ? block[0] : "";
    // Use the date heading only within its own card, including when the flight number is last.
    const parsed = date && [...text.matchAll(FLIGHT_NUMBERS)].length === 1
      ? [parseSingleFlight(text)].filter(Boolean) : extractFlightsFromText(date ? text.slice(date.length + 1) : text);
    for (const flight of parsed) flights.set(flightLegKey(flight), { ...flight, source: "screenshot" });
  }
  return [...flights.values()];
}
