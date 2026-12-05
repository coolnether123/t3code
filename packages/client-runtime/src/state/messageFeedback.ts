import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createMessageFeedbackAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:message-feedback:list",
      tag: WS_METHODS.messageFeedbackList,
      staleTimeMs: 0,
    }),
    set: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:message-feedback:set",
      tag: WS_METHODS.messageFeedbackSet,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.messageId]),
      },
    }),
  };
}
