import type { CredentialStore as PiCredentialStore, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { CredentialStore, LlmModelConfig } from "../index.ts";

type Assignable<To, From extends To> = From;
type Assert<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

// The root typecheck checks these assertions; this file is not part of the package build.
export type PiTypeCompatibility = [
  Assignable<PiCredentialStore, CredentialStore>,
  Assignable<CredentialStore, PiCredentialStore>,
  Assert<Equal<LlmModelConfig["thinking"], ModelThinkingLevel>>,
];
