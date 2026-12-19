import { subagentCardDetail } from "@t3tools/client-runtime/state/subagent-display";
import type { ModelSelection, OrchestrationV2ThreadShell } from "@t3tools/contracts";

export function nonEmptyTitle(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function formatCompactPreview(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/^Requested model [^;\n]+;\s*the provider reported running [^\n]+?\.(?=\s|$)\s*/i, "")
    .replace(/\[([^\]]+)\]\([^)\s]*(?:\)|$)/g, "$1")
    .replace(/[*`#]+/g, "")
    .trim();
  return subagentCardDetail(cleaned.length > 0 ? cleaned : raw);
}

const EFFORT_OPTION_IDS = new Set([
  "reasoningEffort",
  "reasoning_effort",
  "effort",
  "thinkingLevel",
  "thinking_level",
  "thinking",
]);

/** Extracts a compact effort badge label (e.g. "high", "medium", "xhigh") from a ModelSelection. */
export function extractModelEffortLabel(
  selection: Pick<ModelSelection, "options"> | null | undefined,
): string | null {
  const options: unknown = selection?.options;
  if (!options) return null;
  if (Array.isArray(options)) {
    for (const entry of options) {
      if (
        entry &&
        typeof entry === "object" &&
        "id" in entry &&
        typeof entry.id === "string" &&
        EFFORT_OPTION_IDS.has(entry.id) &&
        "value" in entry &&
        typeof entry.value === "string" &&
        entry.value.trim().length > 0
      ) {
        return entry.value.trim();
      }
    }
    return null;
  }
  if (typeof options === "object") {
    for (const [key, value] of Object.entries(options as Record<string, unknown>)) {
      if (EFFORT_OPTION_IDS.has(key) && typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  return null;
}

export function latestThreadMessagePreview(
  shell: Pick<OrchestrationV2ThreadShell, "latestVisibleMessage"> | null | undefined,
): string | null {
  if (!shell?.latestVisibleMessage?.text) return null;
  return formatCompactPreview(shell.latestVisibleMessage.text);
}
