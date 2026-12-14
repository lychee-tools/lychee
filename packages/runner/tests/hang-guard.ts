/** Fail stuck tests without treating cold starts or offline work under contention as performance assertions. */
export const hangGuardMs = 120_000; // One event, process, or observation.
export const testGuardMs = 300_000; // A whole case that may require several waits.
