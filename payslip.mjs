const MONEY = "(?:\\$\\s*)?((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,4}|,\\d{4})?)";
const LABELS = {
  hourlyRate: "base hourly rate|ordinary hourly rate|hourly pay rate|hourly rate|rate per hour",
  flatDayRate: "flat day rate|daily rate|day rate",
  annualSalary: "annual base salary|annual salary|salary per annum",
  gross: "gross pay|total gross pay|total gross|gross earnings",
  net: "net pay|take.home pay|amount paid|net earnings|net payment"
};

const AU_DATE = "(\\d{1,2}\\s*[/.-]\\s*\\d{1,2}\\s*[/.-]\\s*(?:20\\d{2}|\\d{2}))";
const PERIOD_RANGE = new RegExp(`^\\s*${AU_DATE}\\s*(?:to|[-–—])\\s*${AU_DATE}(?!\\d)`, "i");

function payslipDate(text) {
  const [day, month, rawYear] = text.split(/[/.-]/).map(part => part.trim());
  const year = rawYear.length === 2 ? `20${rawYear}` : rawYear;
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === iso ? iso : "";
}

function extractPayslip(text) {
  const candidates = Object.fromEntries(Object.keys(LABELS).map(key => [key, new Set()]));
  const rateRow = "(?:ordinary(?: hours| time| earnings| pay)?|base(?: hours| rate| pay)|normal(?: hours)?|standard hours|regular hours|ordinary time earnings)";
  const overtimeRow = "(?:(?:overtime|over time|o\\/?time|oftime|ot)(?:\\s+(?:\\d+(?:\\.\\d+)?%?|hours?))?)";
  const nightRow = "(?:night (?:loading|premium|shif(?:t)? (?:loading|premium|\\d+(?:\\.\\d+)?\\s*%)))";
  const suffix = "(?:\\s*(?:AUD|per hour|\\/hr|per day|\\/day|per annum|p\\.a\\.))?";
  const labels = Object.entries(LABELS).map(([key, label]) =>
    [key, new RegExp(`^(?:${label})\\s*[:=]?\\s*(?:${MONEY}${suffix})?$`, "i")]
  );
  const amountOnly = new RegExp(`^${MONEY}${suffix}$`, "i");
  const earningsPatterns = { regular: rateRow, overtime: overtimeRow, night: nightRow };
  const earnings = { regular: new Map(), overtime: new Map(), night: new Map() };
  const rowPatterns = Object.entries(earningsPatterns).map(([kind, pattern]) => [
    kind, new RegExp(`^(${pattern})\\s+${MONEY}(?:\\s*(?:hours?|hrs?))?\\s+${MONEY}\\s+${MONEY}(?:\\s|$)`, "i")
  ]);
  const allowances = new Set();
  const superRates = new Set();
  const periods = new Map();
  const allowance = new RegExp(`^(?:daily allowance|allowance per day)\\s*[:=]?\\s*${MONEY}${suffix}$`, "i");
  const superRate = /^(?:super(?:annuation)?(?: contribution)? rate|employer super(?:annuation)?)\s*[:=]?\s*(\d{1,2}(?:\.\d{1,2})?)\s*%$/i;
  const earningsHeader = /^gross taxable income post tax earnings post tax deductions tax net income$/i;
  const tableAmount = /^(?:00|[+-]?(?:\d{1,3}(?:,\d{3})+|\d*)\.\d{2})$/;
  const value = amount => Number(/^\d+,\d{4}$/.test(amount) ? amount.replace(",", ".") : amount.replace(/,/g, ""));
  const lines = String(text).split(/\r?\n/).map(line =>
    line.trim().replace(/[|¦]/g, " ").replace(/\s+/g, " ")
  ).filter(Boolean);
  // A pay period or a total number of hours does not establish a repeating roster.
  const patterns = new Map();
  const startDates = new Set();
  for (const line of lines) {
    const cycle = /^(?:roster|rotation|shift pattern)(?: pattern)?\s*[:=-]\s*(\d{1,2})\s*(?:days?\s*)?on\s*[,/-]?\s*(\d{1,2})\s*(?:days?\s*)?off\.?$/i.exec(line);
    if (cycle && +cycle[1] > 0 && +cycle[1] <= 90 && +cycle[2] > 0 && +cycle[2] <= 90) {
      patterns.set(`${+cycle[1]}/${+cycle[2]}`, { on: +cycle[1], off: +cycle[2] });
    }
    const start = /^(?:rotation start|roster start|first day of rotation)(?: date)?\s*[:=-]\s*(\d{1,2}[/.-]\d{1,2}[/.-]20\d{2})$/i.exec(line);
    if (start && payslipDate(start[1])) startDates.add(payslipDate(start[1]));
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const periodLabel = /^pay(?:roll)? period\b\s*:?\s*/i.exec(line);
    const range = periodLabel && (PERIOD_RANGE.exec(line.slice(periodLabel[0].length)) || PERIOD_RANGE.exec(lines[i + 1] || ""));
    if (range) {
      const from = payslipDate(range[1]), to = payslipDate(range[2]);
      if (from && to && from <= to) periods.set(`${from}:${to}`, { from, to });
    }
    // ADP puts period totals under a six-column header; don't pick up YTD or bank figures.
    if (earningsHeader.test(line)) {
      const amounts = (lines[i + 1] || "").split(" ");
      if (amounts.length === 6 && amounts.every(amount => tableAmount.test(amount))) {
        for (const [key, index] of [["gross", 0], ["net", 5]]) {
          const total = value(amounts[index]);
          if (total > 0 && total <= 10000000) candidates[key].add(total);
        }
      }
    }
    for (const [key, pattern] of labels) {
      const matched = pattern.exec(line);
      const amount = matched && (matched[1] || amountOnly.exec(lines[i + 1] || "")?.[1]);
      if (amount && value(amount) > 0 && value(amount) <= 10000000) candidates[key].add(value(amount));
    }
    const allowanceAmount = allowance.exec(line);
    if (allowanceAmount && value(allowanceAmount[1]) <= 10000) allowances.add(value(allowanceAmount[1]));
    const superPercent = superRate.exec(line);
    if (superPercent && Number(superPercent[1]) > 0 && Number(superPercent[1]) <= 30) superRates.add(Number(superPercent[1]));
    for (const [kind, pattern] of rowPatterns) {
      const row = pattern.exec(line);
      if (!row) continue;
      const [hours, rate, total] = row.slice(2, 5).map(value);
      if (hours <= 0 || hours > 744 || rate <= 0 || rate > 10000 || Math.abs(hours * rate - total) > 0.020001) continue;
      const label = kind === "overtime" ? row[1].toLowerCase().replace(/^(?:overtime|over time|o\/?time|oftime|ot)/, "ot") :
        row[1].toLowerCase();
      const readings = earnings[kind].get(label) || new Map();
      readings.set(`${hours}:${rate}:${total}`, { hours, rate, total });
      earnings[kind].set(label, readings);
      if (kind === "regular") candidates.hourlyRate.add(rate);
    }
  }
  const figures = Object.fromEntries(Object.entries(candidates)
    .filter(([, values]) => values.size === 1)
    .map(([key, values]) => [key, values.values().next().value]));
  const totals = {};
  for (const [kind, rows] of Object.entries(earnings)) {
    if (!rows.size || [...rows.values()].some(readings => readings.size !== 1)) continue;
    const unique = new Map();
    for (const readings of rows.values()) {
      for (const [key, row] of readings) unique.set(key, row);
    }
    totals[kind] = [...unique.values()].reduce((sum, row) => ({
      hours: sum.hours + row.hours, pay: sum.pay + row.total, unroundedPay: sum.unroundedPay + row.hours * row.rate
    }), { hours: 0, pay: 0, unroundedPay: 0 });
  }
  return {
    rosterPattern: patterns.size === 1 ? patterns.values().next().value : null,
    rosterStart: startDates.size === 1 ? startDates.values().next().value : "",
    figures, totals, period: periods.size === 1 ? periods.values().next().value : undefined,
    dailyAllowance: allowances.size === 1 ? allowances.values().next().value : undefined,
    superRate: superRates.size === 1 ? superRates.values().next().value : undefined
  };
}

export function extractPayFigures(text) {
  return extractPayslip(text).figures;
}

async function scanImage(source, onProgress, singlePass = false) {
  const { default: tesseract } = await import("./vendor/ocr/tesseract.esm.min.js");
  const assets = new URL("./vendor/ocr/", import.meta.url);
  let worker;
  let timer;
  let expired = false;
  let first = "";
  let rejectWorker;
  const failure = new Promise((_, reject) => { rejectWorker = reject; });
  const scan = async () => {
    worker = await tesseract.createWorker("eng", 1, {
      workerPath: new URL("worker.min.js", assets).href,
      corePath: new URL("tesseract-core-lstm.wasm.js", assets).href,
      langPath: assets.href,
      workerBlobURL: false,
      errorHandler: error => rejectWorker(new Error(String(error))),
      logger: ({ status, progress }) => {
        if (!expired && status === "recognizing text") onProgress?.(progress);
      }
    });
    if (expired) { await worker.terminate(); return ""; }
    await worker.setParameters({ tessedit_pageseg_mode: tesseract.PSM.AUTO, preserve_interword_spaces: "1" });
    first = (await worker.recognize(source)).data.text;
    if (singlePass) return first;
    const figures = extractPayFigures(first);
    const adpSummary = /^Normal\s+/im.test(first) && /taxable income/i.test(first);
    if ((figures.hourlyRate || figures.flatDayRate || figures.annualSalary) && !adpSummary) return first;
    await worker.setParameters({ tessedit_pageseg_mode: tesseract.PSM.SINGLE_BLOCK });
    const second = (await worker.recognize(source)).data.text;
    return first.trim() === second.trim() ? first : [first, second].join("\n\n");
  };
  try {
    return await Promise.race([scan(), failure, new Promise((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(new Error("Photo scan timed out.")); }, 45000);
    })]);
  } catch (error) {
    if (first.trim()) return first;
    throw error;
  } finally {
    clearTimeout(timer);
    if (worker) await worker.terminate();
  }
}

export function scanScreenshotText(canvas) {
  return scanImage(canvas, undefined, true);
}

function imageCanvas(width, height) {
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 2600 / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  return canvas;
}

function screenshotPage(image) {
  const width = image.naturalWidth, height = image.naturalHeight;
  const probe = document.createElement("canvas");
  probe.width = 64;
  probe.height = 128;
  const context = probe.getContext("2d", { willReadFrequently: true });
  context.drawImage(image, 0, 0, probe.width, probe.height);
  const pixels = context.getImageData(0, 0, probe.width, probe.height).data;
  const lightRows = [];
  for (let y = 0; y < probe.height; y++) {
    let light = 0;
    for (let x = 0; x < probe.width; x++) {
      const offset = (y * probe.width + x) * 4;
      if (pixels[offset + 3] > 220 && Math.min(pixels[offset], pixels[offset + 1], pixels[offset + 2]) > 215) light++;
    }
    if (light > probe.width * 0.72) lightRows.push(y);
  }
  const top = lightRows[0], bottom = lightRows[lightRows.length - 1];
  // Crop only when a broad light page is surrounded by clear margins, as in a phone screenshot.
  if (top >= 5 && bottom <= probe.height - 6 && lightRows.length > probe.height * 0.35) {
    const start = Math.max(0, Math.floor((top - 2) * height / probe.height));
    const end = Math.min(height, Math.ceil((bottom + 3) * height / probe.height));
    return { width, height: end - start, top: start };
  }
  return { width, height, top: 0 };
}

async function readPhoto(file, onProgress) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new Error("This photo format couldn’t be opened. Try a screenshot, JPEG or PNG.");
    });
    const page = screenshotPage(image);
    const scale = Math.max(1, Math.min(3, 2400 / Math.max(page.width, page.height)));
    const canvas = imageCanvas(page.width * scale, page.height * scale);
    const context = canvas.getContext("2d", { alpha: false });
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, page.top, page.width, page.height, 0, 0, canvas.width, canvas.height);
    return await scanImage(canvas, onProgress);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function readPayslipDocument(file, onProgress) {
  const text = await readPayslipText(file, onProgress);
  return { ...extractPayslip(text), hasText: /\p{L}|\d/u.test(text) };
}

export async function readPayslip(file, onProgress) {
  return (await readPayslipDocument(file, onProgress)).figures;
}

async function readPayslipText(file, onProgress) {
  if (file.size > 20 * 1024 * 1024) throw new Error("Choose a payslip under 20 MB.");
  if (/\.txt$/i.test(file.name) || file.type === "text/plain") return file.text();
  const isImage = /\.(png|jpe?g|heic|heif|webp|avif)$/i.test(file.name) ||
    /^image\/(png|jpeg|heic|heif|webp|avif)$/.test(file.type);
  if (isImage) return readPhoto(file, onProgress);
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") throw new Error("Choose a photo, PDF or text payslip.");

  const pdfjs = await import("./vendor/pdfjs/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
  const loading = pdfjs.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    useWasm: false,
    enableXfa: false
  });
  try {
    const doc = await loading.promise;
    if (doc.numPages > 12) throw new Error("Choose a single payslip with 12 pages or fewer.");
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const content = await (await doc.getPage(i)).getTextContent();
      pages.push(content.items.map(item => (item.str || "") + (item.hasEOL ? "\n" : " ")).join(""));
    }
    const text = pages.join("\n");
    const figures = extractPayFigures(text);
    if (Object.keys(figures).length || pages.some(pageText => pageText.trim().length > 80)) return text;
    if (doc.numPages > 4) throw new Error("Choose a scanned payslip with four pages or fewer.");
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const original = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 2400 / Math.max(original.width, original.height) });
      const canvas = imageCanvas(viewport.width, viewport.height);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      pages[i - 1] = await scanImage(canvas, progress => onProgress?.((i - 1 + progress) / doc.numPages));
    }
    return pages.join("\n");
  } finally {
    await loading.destroy();
  }
}
