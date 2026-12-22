import assert from "node:assert/strict";
import Ajv from "ajv";
import type { AuditEntry } from "@lychee-tools/contract";
import { createGmailService } from "@lychee-tools/service-gmail";
import { credentials } from "./fixtures.ts";

const ajv = new Ajv({ strict: true });
const { audits } = createGmailService({ credentials });
const validators = new Map(Object.entries(audits).map(([event, declaration]) => [event, ajv.compile(declaration.payloadSchema)]));

export function assertGmailAuditPayloads(entries: readonly AuditEntry[]) {
  for (const { event, payload } of entries) {
    const validate = validators.get(event);
    assert.ok(validate, `Unexpected audit event: ${event}`);
    assert.ok(validate(payload), `${event}: ${ajv.errorsText(validate.errors)}`);
  }
}
