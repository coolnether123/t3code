import { EnvironmentId, ProjectId, ThreadId, type ProjectSection } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "../index.css";

const opened = vi.hoisted(() => [] as string[]);
vi.mock(import("~/localApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  readLocalApi: (() => ({
    shell: {
      openExternal: async (url: string) => {
        opened.push(url);
      },
    },
  })) as never,
}));
vi.mock(import("../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: () => ({ openMenu: () => {}, closeMenu: () => {} }),
}));

import { render } from "../../test/render";
import { CONNECT_LIST_PICKS_KEY } from "../connectLinks";
import { ChatHeader } from "./chat/ChatHeader";

const environmentId = EnvironmentId.make("connect-environment");

function header(sectionName: string, isServerThread = true) {
  const sections: ProjectSection[] = [{ id: "client", name: sectionName, collapsed: false }];
  return (
    <ChatHeader
      activeThreadEnvironmentId={environmentId}
      activeThreadId={ThreadId.make("connect-thread")}
      activeThreadTitle="Reconcile October"
      activeThreadSectionId="client"
      isServerThread={isServerThread}
      activeProject={{
        id: ProjectId.make("connect-project"),
        environmentId,
        title: "Client work",
        workspaceRoot: "/workroom",
        repositoryIdentity: null,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        sections,
      }}
      parentThreadLink={null}
      onOpenThread={() => {}}
      rightPanelOpen={false}
      onNewThreadInProject={() => {}}
    />
  );
}

const params = (url: string) => Object.fromEntries(new URLSearchParams(url.split("#from-t3?")[1]));

function reset() {
  opened.length = 0;
  localStorage.removeItem(CONNECT_LIST_PICKS_KEY);
}

it("opens clients in mapped chats and lets other chats choose the client", async () => {
  reset();
  await page.viewport(1280, 800);
  await using screen = await render(header("Otis systems"));
  await expect
    .element(screen.getByRole("button", { name: "Open Otis systems section" }))
    .toBeVisible();
  expect(document.querySelector("[data-connect-see]")).toBeNull();
  await screen.getByRole("button", { name: "Send to Connect", exact: true }).click();
  expect(params(opened[0]!)).toMatchObject({ choose: "1", title: "Reconcile October" });
  await screen.rerender(header("HT FICT Fictional Roofing"));
  await expect
    .element(screen.getByRole("button", { name: "See HT FICT Fictional Roofing in Connect" }))
    .toBeVisible();
  await expect
    .element(
      screen.getByRole("button", { name: "Send to HT FICT Fictional Roofing tasks in Connect" }),
    )
    .toBeVisible();
  // A draft has no chat to link back to yet.
  await screen.rerender(header("HT FICT Fictional Roofing", false));
  expect(document.querySelector("[data-connect-send]")).toBeNull();
});

it("opens the client's tasks in Connect, then the list she picks, and remembers it", async () => {
  reset();
  await page.viewport(1280, 800);
  await using screen = await render(header("HT FICT Fictional Roofing"));
  await screen.getByRole("button", { name: "See HT FICT Fictional Roofing in Connect" }).click();
  expect(opened).toHaveLength(1);
  expect(opened[0]).toMatch(/^https:\/\/elora-1\.taila26515\.ts\.net:3463\/#from-t3\?/);
  expect(params(opened[0]!)).toEqual({
    label: "HT FICT Fictional Roofing",
    code: "HT FICT",
    name: "Fictional Roofing",
    list: "tasks",
  });

  await screen
    .getByRole("button", { name: "Choose the Connect list for HT FICT Fictional Roofing" })
    .click();
  await page.getByRole("menuitemradio", { name: "Bank accounts" }).click();
  expect(params(opened[1]!).list).toBe("accounts");
  expect(JSON.parse(localStorage.getItem(CONNECT_LIST_PICKS_KEY) ?? "{}")).toEqual({
    "code:HT FICT": "accounts",
  });

  await screen.getByRole("button", { name: "See HT FICT Fictional Roofing in Connect" }).click();
  expect(params(opened[2]!).list).toBe("accounts");
});

it("sends one task per click, with the chat title and a link back to the chat", async () => {
  reset();
  await page.viewport(1280, 800);
  await using screen = await render(header("HT FICT Fictional Roofing"));
  await screen
    .getByRole("button", { name: "Send to HT FICT Fictional Roofing tasks in Connect" })
    .click();
  expect(opened).toHaveLength(1);
  const sent = params(opened[0]!);
  expect(sent).toMatchObject({
    code: "HT FICT",
    list: "tasks",
    add: "1",
    title: "Reconcile October",
    chat: "https://elora-1.taila26515.ts.net:3774/connect-environment/connect-thread",
  });
  expect(sent.request).toMatch(/^t3-connect-thread-[a-z0-9]+$/);
});

it("uses the client's remembered close list when sending", async () => {
  reset();
  localStorage.setItem(CONNECT_LIST_PICKS_KEY, JSON.stringify({ "code:HT FICT": "close" }));
  await page.viewport(1280, 800);
  await using screen = await render(header("HT FICT Fictional Roofing"));
  await screen
    .getByRole("button", { name: "Send to HT FICT Fictional Roofing tasks in Connect" })
    .click();
  expect(params(opened[0]!).list).toBe("close");
});
