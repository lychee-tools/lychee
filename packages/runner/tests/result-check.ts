/** Combined schema for cross-owner tests; neither product reader compiles it. */
import { Type } from "typebox";
import { jobRunResultSchema, checkJobRunResult } from "../job/result-schema.ts";
import { conversationRunResultSchema, checkConversationRunResult } from "../conversation/results.ts";
export const runResultSchema = Type.Union([...jobRunResultSchema.anyOf, ...conversationRunResultSchema.anyOf]);
export const checkRunResult = (value: unknown) => checkJobRunResult(value) || checkConversationRunResult(value);
