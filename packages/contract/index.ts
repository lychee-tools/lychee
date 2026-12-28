/** Browser-safe contract for services, operations, and the chat protocol. */
export { defineService, isService, type AuditCallback, type AuditEntry, type AuditEntryOf, type AuditEvent, type AuditEvents,
  type JsonValue, type Operation, type Service, type ServiceDefinition, type SummarizeAudit } from "./service.js";
export { createServiceScope, type ServiceClientContext, type ServiceContext, type ServiceScope, type ServiceScopeOptions } from "./service-scope.js";
export type { JsonSchema, JsonSchemaObject, SchemaValue } from "./schema.js";
export * from "./chat.js";
