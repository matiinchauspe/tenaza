/**
 * A zero-import file: `fence.ts`'s hot path must not load `daemon.ts`'s React
 * bundle, and the Glance runs with no Node to import `paths.ts` from.
 */
export const DEFAULT_DAEMON_PORT = 4747;
