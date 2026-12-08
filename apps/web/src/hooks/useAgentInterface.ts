import type { ClientSettings } from "@t3tools/contracts";
import { getClientSettings, useClientSettings } from "./useSettings";

export function codingChromeHidden(settings: Pick<ClientSettings, "agentInterface">): boolean {
  return settings.agentInterface;
}

export function isCodingChromeVisible(): boolean {
  return !codingChromeHidden(getClientSettings());
}

export function useAgentInterface(): boolean {
  return useClientSettings(codingChromeHidden);
}
