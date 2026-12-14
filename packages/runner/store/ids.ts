import { randomBytes } from "node:crypto";
import { RunnerError, error } from "../errors.ts";

/** Shared generated run ID format. Public queries keep the broader historical ID acceptance in value.ts. */
export const RUN_ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
export const RUN_ID_BODY_LENGTH = 8;
export const RUN_ID_ATTEMPTS = 100;

/** Internal entropy seam for deterministic allocation tests; not part of the public SDK. */
export const runIdEntropy = { bytes: (length: number): Uint8Array => randomBytes(length) };

function candidate(): string {
  const bytes = runIdEntropy.bytes(RUN_ID_BODY_LENGTH);
  if (bytes.length !== RUN_ID_BODY_LENGTH) throw new Error("Invalid entropy length");
  let body = "", hasDigit = false;
  for (const byte of bytes) {
    // The alphabet length is 32, and 32 divides 256, so byte % 32 is unbiased.
    const character = RUN_ID_ALPHABET[byte % RUN_ID_ALPHABET.length]!;
    body += character;
    hasDigit ||= character >= "0" && character <= "9";
  }
  if (!hasDigit) return "";
  return `r${body}`;
}

/** Draw candidates until one is free; `isTaken` answers by name only. */
export async function allocateRunId(isTaken: (runId: string) => Promise<boolean>): Promise<string> {
  try {
    for (let attempt = 0; attempt < RUN_ID_ATTEMPTS; attempt++) {
      const runId = candidate();
      if (runId && !await isTaken(runId)) return runId;
    }
    throw new Error("Run ID namespace exhausted");
  } catch (cause) {
    throw RunnerError.is(cause) ? cause : error("IO_FAILED", "run-id", cause);
  }
}
