/** Compile-only checks for structural registrations through the Runner entry. */
import { createConversationRunner, createJobRunner, rebuildConversationResults, rebuildJobResults, type ClientsOf, type ConversationRunnerOptions } from "../index.ts";
import { createService, type ChatModel } from "@lychee-tools/contract";

const description = "Synthetic Service.";
const chat = { description, audits: {}, async clientFactory(): Promise<ChatModel> { throw new Error("Compile only."); } };
const data = { description, audits: {}, async clientFactory() { return {
  read: (input: { key: string }) => Promise.resolve({ key: input.key, present: true as const }),
  async [Symbol.asyncDispose]() {},
}; } };
const sync = { description, audits: {}, async clientFactory() { return { read: () => 7 }; } };
const thenable = { description, audits: {}, async clientFactory() { return { read: (): PromiseLike<number> => Promise.resolve(7) }; } };
const mixed = { description, audits: {}, async clientFactory() { return { read: (asynchronous: boolean) => asynchronous ? Promise.resolve(7) : 7 }; } };
const untyped = { description, audits: {}, async clientFactory() { return { read: (): ReturnType<typeof JSON.parse> => 7 }; } };

async function check(recordDirectory: string) {
  const job = createJobRunner({ recordDirectory, services: { data } });
  await job.run({ jobId: "typed", async execute({ data }) {
    const value = data.read({ key: "sample" }) satisfies Promise<{ key: string; present: true }>;
    // @ts-expect-error preserve the actual input type, not just a broad Promise-returning function
    void data.read({ key: 7 });
    await value;
  } });
  createJobRunner({ recordDirectory, services: { data: createService(data), empty: { description, audits: {}, async clientFactory() { return {}; } } } });
  const options = { recordDirectory, instructions: "Synthetic.", services: { chat, data } } satisfies ConversationRunnerOptions<{ chat: typeof chat; data: typeof data }>;
  createConversationRunner(options);
  type Client = ClientsOf<typeof options.services>["data"];
  const verifyClient = (client: Client) => client.read({ key: "sample" }) satisfies Promise<{ key: string; present: true }>;
  void verifyClient;
  // @ts-expect-error synchronous methods are not managed Job methods
  createJobRunner({ recordDirectory, services: { sync } });
  // @ts-expect-error inline inference must check methods even when the client has a disposer
  createJobRunner({ recordDirectory, services: { data: { description, audits: {}, async clientFactory() { return { read: () => 7, async [Symbol.asyncDispose]() {} }; } } } });
  // @ts-expect-error a forwarding factory without async is subject to the same validation
  createJobRunner({ recordDirectory, services: { data: { description, audits: {}, clientFactory: () => Promise.resolve({ read: () => 7, async [Symbol.asyncDispose]() {} }) } } });
  // @ts-expect-error a PromiseLike is not a Promise-returning Job method
  createJobRunner({ recordDirectory, services: { thenable } });
  // @ts-expect-error all return paths must produce a Promise
  createJobRunner({ recordDirectory, services: { mixed } });
  // @ts-expect-error an any-returning method does not establish a Promise boundary
  createJobRunner({ recordDirectory, services: { untyped } });
  // @ts-expect-error direct inline structural Conversation registrations must also return Promises
  createConversationRunner({ recordDirectory, instructions: "Synthetic.", services: { chat, data: { description, audits: {}, async clientFactory() { return { read: () => 7 }; } } } });
  // @ts-expect-error a PromiseLike is not a Promise-returning Conversation method
  createConversationRunner({ recordDirectory, instructions: "Synthetic.", services: { chat, thenable } });
  // @ts-expect-error a named Conversation options type must enforce the same boundary
  const invalid: ConversationRunnerOptions<{ chat: typeof chat; sync: typeof sync }> = { recordDirectory, instructions: "Synthetic.", services: { chat, sync } };
  void invalid;
  const services = { metadata: { audits: {} }, ignoredFactory: { ...sync } };
  await rebuildJobResults({ recordDirectory, services });
  await rebuildConversationResults({ recordDirectory, services });
}
void check;
