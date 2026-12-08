const MONEY = "(?:\\$\\s*)?(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)";
const LABELS = {
  hourlyRate: "base hourly rate|ordinary hourly rate|hourly rate",
  flatDayRate: "flat day rate|daily rate|day rate",
  annualSalary: "annual base salary|annual salary|salary per annum",
  gross: "gross pay|total gross pay|total gross",
  net: "net pay|take.home pay|amount paid"
};

export function extractPayFigures(text) {
  const candidates = Object.fromEntries(Object.keys(LABELS).map(key => [key, new Set()]));
  const labels = Object.entries(LABELS).map(([key, label]) =>
    [key, new RegExp(`^(?:${label})\\s*[:=]?\\s*${MONEY}(?:\\s*(?:AUD|per hour|\\/hr|per day|\\/day|per annum|p\\.a\\.))?\\s*$`, "i")]
  );
  const ordinary = new RegExp(`^(?:ordinary hours|ordinary time|base hours)\\s+${MONEY}\\s+${MONEY}\\s+${MONEY}$`, "i");
  const value = amount => Number(amount.replace(/,/g, ""));
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim().replace(/\s+/g, " ");
    for (const [key, pattern] of labels) {
      const matched = pattern.exec(line);
      if (matched && value(matched[1]) > 0 && value(matched[1]) <= 10000000) candidates[key].add(value(matched[1]));
    }
    const row = ordinary.exec(line);
    if (row) {
      const [hours, rate, total] = row.slice(1).map(value);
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
    await worker.setParameters({ tessedit_pageseg_mode: tesseract.PSM.AUTO });
    return (await worker.recognize(source)).data.text;
  };
  try {
    return await Promise.race([scan(), failure, new Promise((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(new Error("Photo scan timed out.")); }, 45000);
    })]);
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

async function readPhoto(file, onProgress) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new Error("This photo format couldn’t be opened. Try a screenshot, JPEG or PNG.");
    });
    const canvas = imageCanvas(image.naturalWidth, image.naturalHeight);
    const context = canvas.getContext("2d", { alpha: false });
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return extractPayFigures(await scanImage(canvas, onProgress));
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function readPayslip(file, onProgress) {
  if (file.size > 20 * 1024 * 1024) throw new Error("Choose a payslip under 20 MB.");
  if (/\.txt$/i.test(file.name) || file.type === "text/plain") return extractPayFigures(await file.text());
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
    const figures = extractPayFigures(pages.join("\n"));
    if (Object.keys(figures).length || pages.some(text => text.trim().length > 80)) return figures;
    if (doc.numPages > 4) throw new Error("Choose a scanned payslip with four pages or fewer.");
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const original = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 2400 / Math.max(original.width, original.height) });
      const canvas = imageCanvas(viewport.width, viewport.height);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      pages[i - 1] = await scanImage(canvas, progress => onProgress?.((i - 1 + progress) / doc.numPages));
    }
    return extractPayFigures(pages.join("\n"));
  } finally {
    await loading.destroy();
  }
}
