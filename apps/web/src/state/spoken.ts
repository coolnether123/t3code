import { useEnvironmentQuery } from "./query";
import { usePrimaryEnvironmentId } from "./environments";
import { create } from "zustand";
import type { WaitingOnYouEntry } from "../components/sidebar/waitingOnYou.logic";
import { WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { connectionAtomRuntime } from "../connection/runtime";

export const spokenView = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "spoken-room",
  tag: WS_METHODS.spokenRoom,
  idleTtlMs: 0,
});
export function useSpokenAvailable() {
  const environmentId = usePrimaryEnvironmentId();
  return (
    useEnvironmentQuery(
      environmentId ? spokenView({ environmentId, input: { mode: "availability" } }) : null,
    ).data?.available ?? false
  );
}

export const spokenCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "spoken-command",
  tag: WS_METHODS.spokenCommand,
});

export const useSpokenWaiting = create<{ entries: readonly WaitingOnYouEntry[] }>(() => ({
  entries: [],
}));
