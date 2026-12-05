import { EnvironmentId, ProjectId, ThreadId, type SpokenRoom } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { resolveWaitingOnYou } from "../sidebar/waitingOnYou.logic";
import { SidebarWaitingGroup } from "../sidebar/SidebarWaitingGroup";
import { SpokenPage } from "./SpokenPage";
import "../../index.css";

const now = Date.UTC(2026, 10, 22, 16, 42) / 1000;
function sample() {
  const environmentId = EnvironmentId.make("desk");
  const projectId = ProjectId.make("workroom");
  const sections = ["HT ITA IT Ally", "New Hope Ministries"].map((name, i) => ({
    id: i ? "tax" : "bank",
    name,
    collapsed: false,
    sidebarOrder: i,
  }));
  const threads = sections.map(({ id }, i) => ({
    ...makeThreadFixture({ environmentId, projectId, sectionId: id, id: ThreadId.make(id) }),
    hasPendingApprovals: i === 0,
    hasPendingUserInput: i === 1,
  }));
  const waiting = resolveWaitingOnYou(
    [
      {
        id: projectId,
        environmentId,
        sections,
        title: "Workroom",
        workspaceRoot: "/workroom",
        repositoryIdentity: null,
        defaultModelSelection: null,
        scripts: [],
        createdAt: threads[0]!.createdAt,
        updatedAt: threads[0]!.updatedAt,
        sectionSortOrder: "manual",
      },
    ],
    threads,
  );
  const copy = [
    "The QuickBooks check found two bank feeds that stopped syncing. I need your OK to reconnect them.",
    "October is closed. The trial balance ties and the report is in the client folder.",
    "Payroll for the 15th is drafted and waiting in Gusto.",
    "The sales tax return is filed. Confirmation is saved with the workpapers.",
    "The catch-up covers payroll and the bank reconciliation.",
  ];
  const room: SpokenRoom = {
    revision: 1,
    paused: false,
    speaking: true,
    hold: false,
    sink: "desk",
    current: "0",
    lease: { id: "0" },
    has_more: false,
    server_at: now,
    messages: Array.from({ length: 40 }, (_, i) => ({
      id: String(i),
      arrived: now - i * 1800,
      ...(i === 4 ? { sources: ["5", "6"] } : {}),
      text: copy[i % copy.length]!,
      speech_label: ["HT ITA IT Ally", "RH NHM New Hope Ministries", "RSQ BSL Blue Siteworks"][
        i % 3
      ],
      state: i === 2 ? "pending" : i === 3 ? "skipped" : "completed",
      chat_url: i === 0 ? "t3code://threads/desk/bank?message=bank-update" : null,
      chat_web_url: i === 1 ? "https://remote.example/threads/remote/close?message=done" : null,
    })).reverse(),
  };
  return { threads, waiting, room };
}

it("shows spoken order, exact chat links, waiting chats without audio and Deck controls", async () => {
  const data = sample(),
    send = vi.fn();
  await using screen = await render(
    <SpokenPage {...data} disabled={false} send={send} earlier={vi.fn()} />,
  );
  const first = screen.container.querySelector("article")!;
  expect(first.textContent).toContain("Playing now");
  expect(first.querySelector("a")?.getAttribute("href")).toBe("/desk/bank?message=bank-update");
  await expect.element(screen.getByText("Not played yet")).toBeVisible();
  await expect.element(screen.getByText("Skipped", { exact: true })).toBeVisible();
  for (const [label, body] of [
    ["Speaking on", { action: "speaking", value: false }],
    ["Hold", { action: "hold", value: true }],
    ["Pause", { action: "pause" }],
    ["Repeat this message", { action: "repeat" }],
    ["Skip this message", { action: "skip" }],
    ["Replay today", { action: "today" }],
  ] as const) {
    await userEvent.click(screen.getByRole("button", { name: label, exact: true }));
    expect(send).toHaveBeenLastCalledWith(body);
  }
  await userEvent.click(screen.getByRole("button", { name: "Play HT ITA IT Ally" }).first());
  expect(send).toHaveBeenLastCalledWith({ action: "play", id: "0" });
  expect(screen.container.querySelectorAll("article").length).toBeLessThan(40);
  await userEvent.click(screen.getByRole("button", { name: "All saved" }));
  expect(screen.container.querySelectorAll("article")).toHaveLength(40);
  expect(screen.container.querySelectorAll("article")[1]?.querySelector("a")?.href).toBe(
    "https://remote.example/threads/remote/close?message=done",
  );
  await userEvent.click(screen.getByRole("button", { name: "Waiting 2" }));
  await expect
    .element(screen.getByRole("link", { name: "New Hope Ministries Asks you a question" }))
    .toBeVisible();
  await screen.rerender(
    <SpokenPage
      {...data}
      room={{ ...data.room, speaking: false, hold: true, paused: true, sink: "phone" }}
      disabled={false}
      send={send}
    />,
  );
  await expect.element(screen.getByText("On your phone")).toBeVisible();
  for (const [label, body] of [
    ["Speaking off", { action: "speaking", value: true }],
    ["Release hold", { action: "hold", value: false }],
    ["Resume", { action: "resume" }],
  ] as const) {
    await userEvent.click(screen.getByRole("button", { name: label, exact: true }));
    expect(send).toHaveBeenLastCalledWith(body);
  }
  await userEvent.click(screen.getByRole("link").first());
  await vi.waitFor(() =>
    expect(screen.router?.history.location.href).toBe("/desk/bank?message=bank-update"),
  );
});

it("keeps the empty waiting header only when Spoken is available", async () => {
  await using screen = await render(
    <ul>
      <SidebarWaitingGroup entries={[]} onReveal={vi.fn()} />
    </ul>,
  );
  expect(screen.container.querySelector("[data-waiting-on-you]")).toBeNull();
  await screen.rerender(
    <ul>
      <SidebarWaitingGroup entries={[]} onReveal={vi.fn()} onOpenSpoken={vi.fn()} />
    </ul>,
  );
  await expect
    .element(screen.getByRole("button", { name: "Waiting on you Spoken ›" }))
    .toBeVisible();
});
