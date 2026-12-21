import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";

async function writePdf(path: string, pages: number) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  for (let page = 0; page < pages; page++) pdf.addPage();
  await writeFile(path, await pdf.save({ useObjectStreams: false }), { flag: "wx" });
}

// Populate only the caller's fresh scratch directory, outside the Job's audit trail.
export async function prepareDemo(root: string, { occupiedDestination = false } = {}) {
  await mkdir(join(root, "inbox"), { recursive: true });
  await writePdf(join(root, "inbox", "report.pdf"), 3);
  await writePdf(join(root, "inbox", "ticket.pdf"), 1);
  if (occupiedDestination) {
    const output = join(root, "split", "report.pdf");
    await mkdir(output, { recursive: true });
    await writePdf(join(output, "first.pdf"), 1);
  }
}
