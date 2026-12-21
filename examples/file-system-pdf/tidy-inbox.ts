import { posix } from "node:path";
import type { Job } from "@lychee-tools/runner";
import type { ClockClient } from "@lychee-tools/service-clock";
import { FileSystemError, type FileSystemClient } from "@lychee-tools/service-file-system";
import { PdfError, type PdfClient } from "@lychee-tools/service-pdf";

export const tidyInbox: Job<{ clock: ClockClient; files: FileSystemClient; pdf: PdfClient }> = {
  jobId: "tidy-pdf-inbox",
  async execute({ clock, files, pdf }, logger) {
    // Keep one archive date even if processing crosses midnight.
    const { localDate } = await clock.now({});
    const archiveDirectory = `archive/${localDate}`;
    const entries = await files.list({ path: "inbox" });
    await files.createDirectory({ path: archiveDirectory, parents: true });
    await logger.info("Archive prepared", { localDate });
    for (const { path, type, ctime: listedCtime } of entries) {
      if (type !== "file" || !path.toLowerCase().endsWith(".pdf")) continue;
      const name = posix.basename(path);
      try {
        const { totalPages, ctime: readCtime } = await pdf.countPages({ path });
        if (totalPages > 1) {
          const output = `split/${name}`;
          await files.createDirectory({ path: output, parents: true });
          await pdf.split({
            source: { path, ctime: readCtime },
            parts: [
              { destination: `${output}/first.pdf`, pages: "1" },
              { destination: `${output}/remaining.pdf`, pages: totalPages === 2 ? "2" : `2-${totalPages}` },
            ],
          });
        }
        // Move checks the original listing. Do not silently refresh a stale write precondition.
        await files.move({ path, ctime: listedCtime, destination: `${archiveDirectory}/${name}` });
        await logger.info("Archived PDF", { path, totalPages });
      } catch (error) {
        if (error instanceof FileSystemError || error instanceof PdfError) {
          const { code } = error;
          if (code === "REVALIDATE") {
            await logger.warning("Re-list or re-read before retrying; inspect any outputs first", { path, code });
          } else if (code === "ALREADY_EXISTS") {
            await logger.warning("Review the occupied destination before retrying", { path, code });
          }
        }
        // A logged warning alone doesn't fail a Job. Rethrow to publish JOB_FAILED.
        throw error;
      }
    }
  },
};
