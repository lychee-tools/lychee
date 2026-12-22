import { defineService, type AuditCallback, type SchemaValue } from "@lychee-tools/contract";
function assert(ok: unknown): asserts ok {
  if (!ok) throw new Error("Service fixture must preserve definition and client identity.");
}
const audits = { read: { description: "Observed read.", payloadSchema: {
  type: "object", properties: { count: { type: "number" } }, required: ["count"],
} } } as const;
type Entry = import("@lychee-tools/contract").AuditEntryOf<typeof audits>;
interface Client {
  read(request: { readonly id: string | number }): Promise<{ text: string; detail: number }>;
  write(request: { count: number }): boolean;
  zero(): boolean;
  extra(request: {count: number}, required: string): boolean;
  two(request: {count: number}, second?: string): boolean;
  value: string;
}
const client: Client = {
  async read({ id }) { return { text: String(id), detail: 1 }; },
  write({ count }) { return count > 0; }, zero() { return false; },
  extra({count}) { return count > 0; }, two({count}) { return count > 0; },
  value: "not callable",
};
const createClient = async (audit: AuditCallback<Entry>): Promise<Client> => { await audit({event:"read",payload:{ count: 1 }}); return client; };
const input = { type: "object", required: ["id"], properties: { id: { type: "string" } }, additionalProperties:false } as const;
// Open result: valid structural widening and the extra detail is JSON-valid.
const output = { type: "object", required: ["text"], properties: { text: { type: "string" } } } as const;
const valid = { kind:"read", description:"Read", inputSchema: input, outputSchema: output } as const;
const def = { description: "Test", audits, createClient };
const good = defineService({ ...def, summarizeAudit: async entries => { for await (const e of entries) { const only: "read" = e.event; void only; } return {count:1}; },
  operations: { read: valid,
    write: { kind:"write", description:"Write", inputSchema: { type: "object", required: ["count"], properties: {count:{ type: "number" }} } as const, outputSchema: { type: "boolean" } as const },
    two: { kind:"read", description:"Two", inputSchema: { type: "object", required: ["count"], properties: {count:{ type: "number" }} } as const, outputSchema: { type: "boolean" } as const },
  },
});
const count: Promise<{count:number}> = good.summarizeAudit((async function*(): AsyncIterable<Entry> {})());
const typedInput: SchemaValue<NonNullable<typeof good.operations>["read"]["inputSchema"]> = {id:"1"};
const scoped: Client = await good.createClient(async () => {});
assert(scoped === client);
assert(defineService(def) === def);
assert(JSON.stringify(Reflect.ownKeys(defineService(def))) === JSON.stringify(Reflect.ownKeys(def)));
void count; void typedInput;
function checkAuditTypes() {
  // @ts-expect-error a default audit callback accepts an object payload, not an array
  const invalidEntry: import("@lychee-tools/contract").AuditEntry = {event:"read", payload: []};
  void invalidEntry;
  const badFactory = async (audit: (entry: { event: "read"; payload: number }) => Promise<void>) => { void audit; return client; };
  // @ts-expect-error a custom Service cannot declare a scalar audit payload
  defineService({ ...def, createClient: badFactory });
}
void checkAuditTypes;
// No signature is supplied to the members of the returned object by the schemas.
defineService({description:"No contextual client methods", audits: {},
  async createClient() { return {
    // @ts-expect-error implicit any; annotate the client parameter independently
    read(x) { return {text:String(x)}; },
    async [Symbol.asyncDispose]() {},
  }; },
  operations: {
    // @ts-expect-error a schema does not repair the untyped client parameter
    read: valid,
  },
});
function negatives() {
  defineService({ ...def, operations: {
    // @ts-expect-error unknown key
    reaad: valid,
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error symbol keys are not operations
    [Symbol.asyncDispose]: { kind:"read",description:"Lifecycle only",inputSchema:{ type: "object", properties: {} } as const,outputSchema:{ not: {} } as const },
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error kind is a closed union
    read: {...valid,kind:"query"},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error a schema must be an object
    read: {...valid,inputSchema:"an arbitrary string"},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error input type wider/wrong
    read: {...valid, inputSchema: { type: "object", required: ["id"], properties: {id:{ type: "boolean" }} } as const},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error a union is checked as a whole
    read: {...valid, inputSchema: { type: "object", required: ["id"], properties: {id:{ anyOf: [{ type: "string" },{ type: "boolean" }] }} } as const},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error Ajv's nullable keyword allows null, which Client.read does not accept
    read: {...valid, inputSchema: { ...input, properties: { id: { type: "string", nullable: true } }}},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error output narrows actual result incorrectly
    read: {...valid,outputSchema:{ type: "object", required: ["text"], properties: {text:{ type: "string", const: "fixed" }} } as const},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error properties are optional unless listed in required
    read: {...valid,inputSchema:{type:"object",properties:{id:{type:"string"}}}},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error a result must be a schema object, not a boolean root
    read: {...valid,outputSchema:true},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error the request must declare an object root
    read: {...valid,inputSchema:{ type: "string" }},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error root $ref is only supported in the result document
    read: {...valid,inputSchema:{ ...input, $ref: "#" }},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error the result lacks a required field, even though extra fields would be accepted
    read: {...valid,outputSchema:{ type: "object", properties: { message: { type: "string" } }, required: ["message"] }},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error a string data property
    value: valid,
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error lifecycle of a no-args method is not the one-object ABI
    zero: {...valid,outputSchema:{ type: "boolean" } as const},
  } });
  defineService({ ...def, operations: {
    // @ts-expect-error a second required argument
    extra: {...valid,outputSchema:{ type: "boolean" } as const,inputSchema:{ type: "object", required: ["count"], properties: {count:{ type: "number" }} } as const},
  } });
}
// Specifying only the client type cannot erase the operation map's validation.
function explicitClient() {
  defineService<Client>({ description: "Programmatic client", audits: {}, async createClient() { return client; } });
  const explicit = { description: "Explicit client", audits: {}, async createClient() { return client; } };
  defineService<Client>({ ...explicit,
    // @ts-expect-error an explicit partial generic list cannot supply an unchecked map
    operations: { reaad: valid },
  });
  defineService<Client>({ ...explicit,
    // @ts-expect-error symbol keys are not operations
    operations: { [Symbol.asyncDispose]: valid },
  });
  defineService<Client>({ ...explicit,
    // @ts-expect-error this input and output do not match Client.read
    operations: { read: { ...valid, inputSchema: { type: "object", required: ["id"], properties: { id: { type: "boolean" } } } as const, outputSchema: { type: "number" } as const } },
  });
  defineService<Client>({ ...explicit,
    // @ts-expect-error operation entries must be declarations
    operations: { read: false },
  });
}
void negatives; void explicitClient;
