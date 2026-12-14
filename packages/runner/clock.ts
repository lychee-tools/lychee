/** Shared record timestamps; time is independent of either execution model. */
export const clock = { now: () => new Date().toISOString(), monotonic: () => performance.now() };
