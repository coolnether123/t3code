import { createMessageFeedbackAtoms } from "@t3tools/client-runtime/state/messageFeedback";
import { connectionAtomRuntime } from "../connection/runtime";
export const messageFeedbackEnvironment = createMessageFeedbackAtoms(connectionAtomRuntime);
