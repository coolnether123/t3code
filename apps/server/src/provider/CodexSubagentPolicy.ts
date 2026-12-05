import { type SubagentBackend } from "@t3tools/contracts";

export function codexSubagentBackendAppServerArgs(input: {
  readonly subagentBackend?: SubagentBackend;
}): ReadonlyArray<string> {
  if (input.subagentBackend === "v1") {
    return [
      "-c",
      "agents.enabled=true",
      "-c",
      "features.multi_agent=true",
      "-c",
      "features.multi_agent_v2=false",
    ];
  }
  if (input.subagentBackend === "v2") {
    return [
      "-c",
      "agents.enabled=true",
      "-c",
      "features.multi_agent=false",
      "-c",
      "features.multi_agent_v2=true",
    ];
  }
  return [];
}
