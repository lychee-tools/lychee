import { createAuditScope, createClient, createService, type Service, type AuditCallback, type SchemaValue } from "@lychee-tools/contract";
const audits = { read: { description: "Observed read.", payloadSchema: {
  type: "object", properties: { count: { type: "number" } }, required: ["count"],
} } } as const;
type Entry = import("@lychee-tools/contract").AuditEntryOf<typeof audits>;
interface Client {
  read(request: { readonly id: string | number }): Promise<{ text: string; detail: number }>;
  write(request: { count: number }): Promise<boolean>;
  zero(): Promise<boolean>;
  extra(request: {count: number}, required: string): Promise<boolean>;
  two(request: {count: number}, second?: string): Promise<boolean>;
}
const client: Client = {
  async read({ id }) { return { text: String(id), detail: 1 }; },
  write({ count }) { return Promise.resolve(count > 0); }, async zero() { return false; },
  async extra({count}) { return count > 0; }, async two({count}) { return count > 0; },
};
const clientFactory = async (audit: AuditCallback<Entry>): Promise<Client> => { await audit({event:"read",payload:{ count: 1 }}); return client; };
const input = { type: "object", required: ["id"], properties: { id: { type: "string" } }, additionalProperties:false } as const;
// Open result: valid structural widening and the extra detail is JSON-valid.
const output = { type: "object", required: ["text"], properties: { text: { type: "string" } } } as const;
const valid = { kind:"read", description:"Read", inputSchema: input, outputSchema: output } as const;
const def = { description: "Test", audits, clientFactory };
const good = createService({ ...def, summarizeAudit: async entries => { for await (const e of entries) { const only: "read" = e.event; void only; } return {count:1}; },
  operations: { read: valid,
    write: { kind:"write", description:"Write", inputSchema: { type: "object", required: ["count"], properties: {count:{ type: "number" }} } as const, outputSchema: { type: "boolean" } as const },
    two: { kind:"read", description:"Two", inputSchema: { type: "object", required: ["count"], properties: {count:{ type: "number" }} } as const, outputSchema: { type: "boolean" } as const },
  },
});
const count: Promise<{count:number}> = good.summarizeAudit((async function*(): AsyncIterable<Entry> {})());
const typedInput: SchemaValue<NonNullable<typeof good.operations>["read"]["inputSchema"]> = {id:"1"};
await using scope = createAuditScope({ record: () => Promise.resolve() });
const scoped: Client = await createClient({ service: good, scope, source: "read" });
void scoped; void count; void typedInput;

// Inline Promise methods with operation schemas retain their inferred return types.
const inline = createService({ description: "Inferred inline methods", audits: {},
  async clientFactory() {
    return {
      async read({ id }: { id: string }) { return { text: id }; },
      readWithPromise({ id }: { id: string }) { return Promise.resolve({ text: id }); },
    };
  },
  operations: { read: valid, readWithPromise: valid },
});
async function checkInlineOperations() {
  const client = await createClient({ service: inline, scope, source: "inline" });
  const read: Promise<{ text: string }> = client.read({ id: "async" });
  const promised: Promise<{ text: string }> = client.readWithPromise({ id: "promise" });
  // @ts-expect-error the original request type is retained
  void client.read({ id: 1 });
  void read; void promised;
}
void checkInlineOperations;

function checkAuditTypes() {
  // @ts-expect-error a default audit callback accepts an object payload, not an array
  const invalidEntry: import("@lychee-tools/contract").AuditEntry = {event:"read", payload: []};
  void invalidEntry;
  const badFactory = async (audit: (entry: { event: "read"; payload: number }) => Promise<void>) => { void audit; return client; };
  // @ts-expect-error a custom Service cannot declare a scalar audit payload
  createService({ ...def, clientFactory: badFactory });
}
void checkAuditTypes;
// No signature is supplied to the members of the returned object by the schemas.
createService({description:"No contextual client methods", audits: {},
  async clientFactory() { return {
    // @ts-expect-error implicit any; annotate the client parameter independently
    async read(x) { return {text:String(x)}; },
    async [Symbol.asyncDispose]() {},
  }; },
  operations: {
    // @ts-expect-error a schema does not repair the untyped client parameter
    read: valid,
  },
});
function negatives() {
  createService({ ...def, operations: {
    // @ts-expect-error unknown key
    reaad: valid,
  } });
  createService({ ...def, operations: {
    // @ts-expect-error symbol keys are not operations
    [Symbol.asyncDispose]: { kind:"read",description:"Lifecycle only",inputSchema:{ type: "object", properties: {} } as const,outputSchema:{ not: {} } as const },
  } });
  createService({ ...def, operations: {
    // @ts-expect-error kind is a closed union
    read: {...valid,kind:"query"},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error a schema must be an object
    read: {...valid,inputSchema:"an arbitrary string"},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error input type wider/wrong
    read: {...valid, inputSchema: { type: "object", required: ["id"], properties: {id:{ type: "boolean" }} } as const},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error a union is checked as a whole
    read: {...valid, inputSchema: { type: "object", required: ["id"], properties: {id:{ anyOf: [{ type: "string" },{ type: "boolean" }] }} } as const},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error Ajv's nullable keyword allows null, which Client.read does not accept
    read: {...valid, inputSchema: { ...input, properties: { id: { type: "string", nullable: true } }}},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error output narrows actual result incorrectly
    read: {...valid,outputSchema:{ type: "object", required: ["text"], properties: {text:{ type: "string", const: "fixed" }} } as const},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error properties are optional unless listed in required
    read: {...valid,inputSchema:{type:"object",properties:{id:{type:"string"}}}},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error a result must be a schema object, not a boolean root
    read: {...valid,outputSchema:true},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error the request must declare an object root
    read: {...valid,inputSchema:{ type: "string" }},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error root $ref is only supported in the result document
    read: {...valid,inputSchema:{ ...input, $ref: "#" }},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error the result lacks a required field, even though extra fields would be accepted
    read: {...valid,outputSchema:{ type: "object", properties: { message: { type: "string" } }, required: ["message"] }},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error lifecycle of a no-args method is not the one-object ABI
    zero: {...valid,outputSchema:{ type: "boolean" } as const},
  } });
  createService({ ...def, operations: {
    // @ts-expect-error a second required argument
    extra: {...valid,outputSchema:{ type: "boolean" } as const,inputSchema:{ type: "object", required: ["count"], properties: {count:{ type: "number" }} } as const},
  } });
}
// Specifying only the client type cannot erase the operation map's validation.
function explicitClient() {
  createService<Client>({ description: "Programmatic client", audits: {}, async clientFactory() { return client; } });
  const explicit = { description: "Explicit client", audits: {}, async clientFactory() { return client; } };
  createService<Client>({ ...explicit,
    // @ts-expect-error an explicit partial generic list cannot supply an unchecked map
    operations: { reaad: valid },
  });
  createService<Client>({ ...explicit,
    // @ts-expect-error symbol keys are not operations
    operations: { [Symbol.asyncDispose]: valid },
  });
  createService<Client>({ ...explicit,
    // @ts-expect-error this input and output do not match Client.read
    operations: { read: { ...valid, inputSchema: { type: "object", required: ["id"], properties: { id: { type: "boolean" } } } as const, outputSchema: { type: "number" } as const } },
  });
  createService<Client>({ ...explicit,
    // @ts-expect-error operation entries must be declarations
    operations: { read: false },
  });
}
void negatives; void explicitClient;

function managedBoundary() {
  // @ts-expect-error record is required
  createAuditScope({});
  // @ts-expect-error the author-side name is not a host option
  createAuditScope({ audit: () => Promise.resolve() });
  // @ts-expect-error a record callback must return a Promise
  createAuditScope({ record() {} });
  createAuditScope({ async record() {}, async [Symbol.asyncDispose]() {} });
  // @ts-expect-error the optional disposer must be callable
  createAuditScope({ async record() {}, [Symbol.asyncDispose]: 42 });
  // @ts-expect-error async disposal requires a PromiseLike<void> result
  createAuditScope({ async record() {}, [Symbol.asyncDispose]() {} });
  const silent = createService({ description: "No runtime audit needed.", audits: {},
    async clientFactory(audit) {
      audit.signal satisfies AbortSignal;
      // @ts-expect-error the author cannot replace the scope signal
      audit.signal = new AbortController().signal;
      // @ts-expect-error the author cannot delete the scope signal
      delete audit.signal;
      return { run: (value: string) => Promise.resolve(value.length) };
    },
  });
  const definition = { description: "Bare definition", audits: {}, async clientFactory() { return {}; } };
  const managed = createService({ ...definition, label: "exact" });
  managed.label satisfies "exact";
  const plain: Service<object> = definition;
  void createClient({ service: plain, scope, source: "plain" });
  void createClient({ service: { ...managed }, scope, source: "spread" });
  // @ts-expect-error no Service method for managed acquisition
  void managed.createClient();
  const legacy = { description: "Old shape", audits: {}, async createClient() { return {}; } };
  // @ts-expect-error a raw definition needs clientFactory
  createService(legacy);
  const conflict = { ...definition, createClient: legacy.createClient };
  // @ts-expect-error the managed acquisition name is reserved, even through a spread
  createService(conflict);
  // @ts-expect-error the raw type reserves the managed acquisition name too
  const invalidTyped: Service<object> = conflict;
  void invalidTyped;
  // @ts-expect-error the managed Service is frozen, even if the definition is mutable
  managed.description = "Update";
  // @ts-expect-error a data member is not an executable client method, whether listed as an Operation or not
  createService({ ...definition, async clientFactory() { return { value: "not callable" }; } });
  // @ts-expect-error the scope requires the structural recording protocol
  void createClient({ service: plain, scope: { auditFailure: undefined, [Symbol.asyncDispose]: () => Promise.resolve() }, source: "test" });
  // @ts-expect-error a source is required
  void createClient({ service: plain, scope });
  // @ts-expect-error a source is a string
  void createClient({ service: plain, scope, source: 1 });
  // @ts-expect-error scope exposes state as readonly
  scope.active = true;
  // @ts-expect-error no client acquisition on the scope
  void scope.acquire("test", plain.clientFactory);
  // @ts-expect-error no scope creation method
  void scope.createClient();
  // @ts-expect-error direct structural declarations cannot supply sync business methods
  void createClient({ service: { ...plain, async clientFactory() { return { run: () => 42 }; } }, scope, source: "test" });
  // @ts-expect-error createAudit requires a string
  void scope.createAudit(1);
  void silent;
  // @ts-expect-error supplying an Operation inventory is not required for rejecting sync methods
  createService({ ...definition, async clientFactory() { return { run: () => 42 }; } });
  // @ts-expect-error explicit Client type does not waive Promise-only business methods
  createService<{ run(): number }>({ ...definition, async clientFactory() { return { run: () => 42 }; } });
  // @ts-expect-error a PromiseLike is not a Promise-returning public business method
  createService({ ...definition, async clientFactory() { return { run: (): PromiseLike<number> => Promise.resolve(42) }; } });
  // @ts-expect-error explicit Service also requires Promise-only methods
  const badDefinition: Service<{ run(): number }> = { ...definition, async clientFactory() { return { run: () => 42 }; } };
  void badDefinition;
}
void managedBoundary;
