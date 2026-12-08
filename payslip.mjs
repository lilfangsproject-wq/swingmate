const MONEY = "(?:\\$\\s*)?((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,4}|,\\d{4})?)";
const LABELS = {
  hourlyRate: "base hourly rate|ordinary hourly rate|hourly pay rate|hourly rate|rate per hour",
  flatDayRate: "flat day rate|daily rate|day rate",
  annualSalary: "annual base salary|annual salary|salary per annum",
  gross: "gross pay|total gross pay|total gross|gross earnings",
  net: "net pay|take.home pay|amount paid|net earnings|net payment"
};

export function extractPayFigures(text) {
  const candidates = Object.fromEntries(Object.keys(LABELS).map(key => [key, new Set()]));
  const rateRow = "(?:ordinary(?: hours| time| earnings| pay)?|base(?: hours| rate| pay)|normal(?: hours)?|standard hours|regular hours|ordinary time earnings)";
  const suffix = "(?:\\s*(?:AUD|per hour|\\/hr|per day|\\/day|per annum|p\\.a\\.))?";
  const labels = Object.entries(LABELS).map(([key, label]) =>
    [key, new RegExp(`^(?:${label})\\s*[:=]?\\s*(?:${MONEY}${suffix})?$`, "i")]
  );
  const amountOnly = new RegExp(`^${MONEY}${suffix}$`, "i");
  const ordinary = new RegExp(`^${rateRow}\\s+${MONEY}(?:\\s*(?:hours?|hrs?))?\\s+${MONEY}\\s+${MONEY}(?:\\s|$)`, "i");
  const earningsHeader = /^gross taxable income post tax earnings post tax deductions tax net income$/i;
  const tableAmount = /^(?:00|[+-]?(?:\d{1,3}(?:,\d{3})+|\d*)\.\d{2})$/;
  const value = amount => Number(/^\d+,\d{4}$/.test(amount) ? amount.replace(",", ".") : amount.replace(/,/g, ""));
  const lines = String(text).split(/\r?\n/).map(line =>
    line.trim().replace(/[|¦]/g, " ").replace(/\s+/g, " ")
  ).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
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
    const row = ordinary.exec(line);
    if (row) {
      const [hours, rate, total] = row.slice(1, 4).map(value);
      if (hours > 0 && rate > 0 && rate <= 10000 && Math.abs(hours * rate - total) <= 0.02) {
        candidates.hourlyRate.add(rate);
      }
    }
  }
  return Object.fromEntries(Object.entries(candidates)
    .filter(([, values]) => values.size === 1)
    .map(([key, values]) => [key, values.values().next().value]));
}

async function scanImage(source, onProgress) {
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
    const figures = extractPayFigures(first);
    const adpSummary = /^Normal\s+/im.test(first) && /taxable income/i.test(first);
    if ((figures.hourlyRate || figures.flatDayRate || figures.annualSalary) &&
        (!adpSummary || (figures.gross && figures.net))) return first;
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
  return { figures: extractPayFigures(text), hasText: /\p{L}|\d/u.test(text) };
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
