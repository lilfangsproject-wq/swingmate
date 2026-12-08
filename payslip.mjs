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

export async function readPayslip(file) {
  if (file.size > 8 * 1024 * 1024) throw new Error("Choose a PDF, text, or image file under 8 MB.");
  if (/\.txt$/i.test(file.name) || file.type === "text/plain") return extractPayFigures(await file.text());
  const isImage = /\.(png|jpe?g)$/i.test(file.name) || file.type?.startsWith("image/");
  if (isImage) throw new Error("Choose a PDF, text, or image payslip. Images require manual rate entry — no automatic extraction.");
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") throw new Error("Choose a PDF or text payslip.");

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
    if (!pages.join("").trim()) throw new Error("No selectable text found. Use a text PDF or enter your pay manually.");
    return extractPayFigures(pages.join("\n"));
  } finally {
    await loading.destroy();
  }
}
