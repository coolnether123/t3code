import { msg } from "gt-react";
import { m } from "./i18n/messages";
import { resolveProjectSectionContext, type ProjectSection } from "@t3tools/contracts";

/**
 * Links from a client section into RSQ Connect. The section names its client by
 * firm code ("HT FALR Faler Roofing") or by its saved company name; Connect
 * matches those against its own client list, so there is no second list here.
 */
export const CONNECT_ORIGIN = "https://elora-1.taila26515.ts.net:3463";
/** Elora's T3 on the tailnet, used when this window runs from the desktop's loopback server. */
const ELORA_T3_ORIGIN = "https://elora-1.taila26515.ts.net:3774";

export const CONNECT_LISTS = [
  { id: "tasks", label: m(msg`One-off tasks`) },
  { id: "close", label: m(msg`Monthly close`) },
  { id: "work", label: m(msg`Agent work`) },
  { id: "accounts", label: m(msg`Bank accounts`) },
  { id: "info", label: m(msg`Client details`) },
  { id: "communication", label: m(msg`Communication`) },
] as const;
export type ConnectList = (typeof CONNECT_LISTS)[number]["id"];
const DEFAULT_CONNECT_LIST: ConnectList = "tasks";

export interface ConnectClient {
  /** Shares the list choice across sections for the same existing client identity. */
  readonly key: string;
  readonly label: string;
  readonly code?: string;
  readonly name?: string;
  readonly clientName?: string;
}

const SECTION_NAME = /^(HTA|HT|HST|RSQ|BE)\s+(\S+)(?:\s+(.*))?$/;
const CLIENT_CODE = /^[A-Z][A-Z0-9&]{1,7}$/;

/** A section is a client section when it carries a firm code or a saved company name. */
export function connectClientForSection(
  sections: readonly ProjectSection[],
  sectionId: string | null | undefined,
): ConnectClient | null {
  const section = sections.find((entry) => entry.id === sectionId);
  if (!section) return null;
  const clientName = resolveProjectSectionContext(sections, section.id).scope.clientName?.trim();
  // Nested work sections share their parent client's identity and list choice.
  if (!SECTION_NAME.test(section.name.trim()) && !clientName && section.parentSectionId) {
    const seen = new Set([section.id]);
    let parent = sections.find((entry) => entry.id === section.parentSectionId);
    while (parent && !seen.has(parent.id)) {
      seen.add(parent.id);
      if (SECTION_NAME.test(parent.name.trim()))
        return connectClientForSection(sections, parent.id);
      parent = sections.find((entry) => entry.id === parent?.parentSectionId);
    }
  }
  const match = SECTION_NAME.exec(section.name.trim());
  const hasCode = match !== null && CLIENT_CODE.test(match[2]!);
  const code = hasCode ? `${match[1]} ${match[2]}` : undefined;
  const name = match
    ? hasCode
      ? match[3]
      : [match[2], match[3]].filter(Boolean).join(" ")
    : undefined;
  if (!code && !clientName) return null;
  return {
    key: clientName ? `client:${clientName}` : `code:${code}`,
    label: section.name.trim(),
    ...(code ? { code } : {}),
    ...(name ? { name } : {}),
    ...(clientName ? { clientName } : {}),
  };
}

function clientParams(client: ConnectClient, list: ConnectList): URLSearchParams {
  const params = new URLSearchParams({ label: client.label });
  if (client.code) params.set("code", client.code);
  if (client.name) params.set("name", client.name);
  if (client.clientName) params.set("client", client.clientName);
  params.set("list", list);
  return params;
}

export function seeInConnectUrl(client: ConnectClient, list: ConnectList): string {
  return `${CONNECT_ORIGIN}/#from-t3?${clientParams(client, list)}`;
}

/** One send is one Connect request; reopening the same link shows the saved task instead of adding another. */
export function connectRequestId(threadId: string, sentAt: number): string {
  const safe = threadId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 120);
  return `t3-${safe}-${sentAt.toString(36)}`;
}

export function sendToConnectUrl(
  client: ConnectClient | null,
  item: { readonly title: string; readonly chatUrl: string; readonly requestId: string },
  list: ConnectList = "tasks",
): string {
  const params = client
    ? clientParams(client, list === "close" ? "close" : "tasks")
    : new URLSearchParams({ choose: "1", list: "tasks" });
  params.set("add", "1");
  params.set("title", item.title.trim().slice(0, 250));
  params.set("chat", item.chatUrl);
  params.set("request", item.requestId);
  return `${CONNECT_ORIGIN}/#from-t3?${params}`;
}

/** A link that opens this chat from Connect, on any of her devices on the tailnet. */
export function chatUrlForConnect(
  environmentId: string,
  threadId: string,
  currentOrigin: string | undefined,
): string {
  let base = ELORA_T3_ORIGIN;
  if (currentOrigin) {
    try {
      const url = new URL(currentOrigin);
      const loopback = ["127.0.0.1", "localhost", "[::1]", "0.0.0.0"].includes(url.hostname);
      if ((url.protocol === "https:" || url.protocol === "http:") && !loopback) base = url.origin;
    } catch {
      // Keep Elora's address.
    }
  }
  return `${base}/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

export const CONNECT_LIST_PICKS_KEY = "t3code:connect-list-picks:v1";

export function connectListFor(
  picks: Readonly<Record<string, string>>,
  client: ConnectClient,
): ConnectList {
  const pick = picks[client.key] ?? picks[client.label];
  return CONNECT_LISTS.some((list) => list.id === pick)
    ? (pick as ConnectList)
    : DEFAULT_CONNECT_LIST;
}

export function connectListLabel(list: ConnectList): string {
  return CONNECT_LISTS.find((entry) => entry.id === list)?.label ?? m(msg`One-off tasks`);
}
