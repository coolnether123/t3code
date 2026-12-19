import {
  getScheduledPublicResetSnapshot,
  subscribeScheduledPublicReset,
  type ScheduledPublicReset,
} from "@t3tools/client-runtime/publicResetHistory";
import { useSyncExternalStore } from "react";

/** Subscribes to the shared `codex-resets.com/api/v1/status` poller without duplicating requests. */
export function useScheduledPublicReset(): ScheduledPublicReset | null {
  return useSyncExternalStore(
    subscribeScheduledPublicReset,
    getScheduledPublicResetSnapshot,
    getScheduledPublicResetSnapshot,
  ).scheduledReset;
}
