import { useGT, msg } from "gt-react";
import { m } from "../i18n/messages";
import { ChevronDownIcon, ExternalLinkIcon, SendIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import {
  CONNECT_LISTS,
  CONNECT_LIST_PICKS_KEY,
  chatUrlForConnect,
  connectListFor,
  connectListLabel,
  connectRequestId,
  seeInConnectUrl,
  sendToConnectUrl,
  type ConnectClient,
  type ConnectList,
} from "~/connectLinks";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { readLocalApi } from "~/localApi";
import { Button } from "./ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "./ui/menu";
import { toastManager } from "./ui/toast";

const ListPicks = Schema.Record(Schema.String, Schema.String);

function useConnectList(
  client: ConnectClient,
): readonly [ConnectList, (list: ConnectList) => void] {
  const [picks, setPicks] = useLocalStorage(CONNECT_LIST_PICKS_KEY, {}, ListPicks);
  return [
    connectListFor(picks, client),
    (list) => setPicks((current) => ({ ...current, [client.key]: list })),
  ] as const;
}

async function openConnect(url: string): Promise<void> {
  try {
    const api = readLocalApi();
    if (api) await api.shell.openExternal(url);
    else window.open(url, "_blank", "noopener,noreferrer");
  } catch {
    toastManager.add({ type: "error", title: m(msg`Connect did not open`) });
  }
}

/** Opens the client's page in RSQ Connect on the list she last picked for that client. */
export function SeeInConnectButton({
  client,
  compact = false,
}: {
  client: ConnectClient;
  compact?: boolean;
}) {
  const gt = useGT();
  const [list, setList] = useConnectList(client);
  const open = (target: ConnectList) => void openConnect(seeInConnectUrl(client, target));
  if (compact)
    return (
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt`See ${{ label: client.label }} in Connect`}
        title={gt`See in Connect: ${{ value: connectListLabel(list) }}`}
        data-connect-see={client.key}
        onClick={() => open(list)}
      >
        <ExternalLinkIcon aria-hidden />
      </Button>
    );
  return (
    <div
      className="inline-flex min-w-0 shrink-0 items-center gap-0.5"
      data-connect-see={client.key}
    >
      <Button
        variant="outline"
        size="xs"
        aria-label={gt`See ${{ label: client.label }} in Connect`}
        title={connectListLabel(list)}
        onClick={() => open(list)}
      >
        <ExternalLinkIcon aria-hidden />
        <span className="hidden sm:inline">{gt`See in Connect`}</span>
      </Button>
      <Menu>
        <MenuTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Choose the Connect list for ${{ label: client.label }}`}
            />
          }
        >
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuRadioGroup value={list}>
            {CONNECT_LISTS.map((entry) => (
              <MenuRadioItem
                key={entry.id}
                value={entry.id}
                closeOnClick
                onClick={() => {
                  setList(entry.id);
                  open(entry.id);
                }}
              >
                {entry.label}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}

/** Puts this chat on the client's Connect task list, with a link back to the chat. */
export function SendToConnectButton({
  client,
  environmentId,
  threadId,
  title,
}: {
  client: ConnectClient | null;
  environmentId: string;
  threadId: string;
  title: string;
}) {
  const gt = useGT();
  const [list] = useConnectList(client ?? { key: "unfiled", label: gt`Choose client` });
  return (
    <Button
      variant="outline"
      size="xs"
      className="shrink-0"
      aria-label={
        client ? gt`Send to ${{ label: client.label }} tasks in Connect` : gt`Send to Connect`
      }
      title={
        client
          ? `${client.label} · ${connectListLabel(list === "close" ? "close" : "tasks")}`
          : gt`Choose client in Connect`
      }
      data-connect-send={client?.key ?? "unfiled"}
      onClick={() => {
        const url = sendToConnectUrl(
          client,
          {
            title,
            chatUrl: chatUrlForConnect(environmentId, threadId, window.location.origin),
            requestId: connectRequestId(threadId, Date.now()),
          },
          list,
        );
        void openConnect(url);
      }}
    >
      <SendIcon aria-hidden />
      <span className="hidden sm:inline">{gt`Send to Connect`}</span>
    </Button>
  );
}
