import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { TodayReadFn } from "../../state/today";
import { SidebarProvider } from "../ui/sidebar";
import { TodayWorkspace } from "./Today";

const FIXED_NOW = 1_766_102_400_000;

it.each([1440, 390])(
  "renders full-pane Today workspace, filters, settles, and reopens at %i",
  async (width) => {
    await page.viewport(width, 840);
    let workState = "open";
    const read: TodayReadFn = (_environmentId, input) => {
      if (input.body) {
        return Promise.resolve({ rows: "[]", fetchedAt: FIXED_NOW });
      }
      if (input.mode === "Work" && input.action === "done") workState = "done";
      if (input.mode === "Work" && input.action === "reopen") workState = "reopened";
      const base = {
        version: 1,
        next: "Review this item",
        think: "Double-check timeline",
        unchecked: "None",
        changed: "New",
        fix: "Review this item",
        proof: null,
        undo: false,
        latest: "2026-12-19",
      };
      const personalRows = [
        {
          ...base,
          id: "p-bill",
          section: "bills",
          band: "Today",
          title: "Pay electric bill",
          state: "open",
        },
        {
          ...base,
          id: "p-sec",
          section: "account-security",
          band: "This week",
          title: "Bank security notice",
          state: "open",
        },
        {
          ...base,
          id: "p-auto",
          section: "card-statements",
          band: "This week",
          title: "Monthly statement",
          state: "auto",
          proof: "Receipt confirmed",
        },
      ];
      const workRows = [
        {
          ...base,
          id: "w-1",
          section: "Support",
          band: "Today",
          title: "Work card",
          state: workState,
          move: "You",
          days: 3,
        },
        {
          ...base,
          id: "w-2",
          section: "work-correspondence",
          band: "This week",
          title: "Returned item",
          state: "auto",
          proof: "Receipt confirmed",
        },
      ];
      return Promise.resolve({
        rows: JSON.stringify(input.mode === "Personal" ? personalRows : workRows),
        thread: input.action === "chat" ? "linked" : undefined,
        fetchedAt: FIXED_NOW,
      });
    };
    const open = vi.fn();
    await using _screen = await render(
      <SidebarProvider>
        <TodayWorkspace read={read} environmentId={EnvironmentId.make("test")} onOpen={open} />
      </SidebarProvider>,
    );

    // Renders full-pane Personal view immediately without opening a dialog.
    await expect.element(page.getByText("Pay electric bill")).toBeVisible();
    await expect.element(page.getByText("Bank security notice")).toBeVisible();

    // Human-readable category pills filter the list cleanly.
    await page.getByRole("button", { name: /Account Security/ }).click();
    await expect.element(page.getByText("Bank security notice")).toBeVisible();
    await expect.element(page.getByText("Pay electric bill")).not.toBeInTheDocument();
    await page.getByRole("button", { name: /^All/ }).click();

    // Switch to Work space and verify Support turn badge + Done + Sorting + Reopen + Chat.
    await page
      .getByRole("group", { name: "Today spaces" })
      .getByRole("button", { name: /^Work\b/ })
      .click();
    await expect.element(page.getByText("Work card")).toBeVisible();
    await expect.element(page.getByText("Your turn · 3d")).toBeVisible();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect.element(page.getByText("Work card")).not.toBeInTheDocument();

    await page.getByRole("button", { name: /Review \/ Sorting/ }).click();
    await expect.element(page.getByText("Receipt confirmed")).toBeVisible();
    await page.getByRole("button", { name: "Reopen", exact: true }).first().click();

    await page.getByRole("button", { name: /Back to Today/ }).click();
    await page.getByText("Details and chat").click();
    await page.getByRole("button", { name: "Start chat", exact: true }).click();
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
  },
);

it("paginates large Review / Sorting lists and filters via search", async () => {
  await page.viewport(1440, 840);
  const sortingRows = Array.from({ length: 55 }, (_, i) => ({
    id: `sort-${i}`,
    version: 1,
    section: i % 2 === 0 ? "account-activity" : "deliveries",
    band: "This week",
    title: `Archived notice #${i + 1}`,
    state: "auto",
    next: "Auto-filed",
    think: "Filed",
    unchecked: "None",
    changed: "Today",
    fix: "Auto-filed",
    proof: `Proof #${i + 1}`,
    undo: false,
    latest: null,
  }));

  const read: TodayReadFn = (_environmentId, input) => {
    if (input.body) return Promise.resolve({ rows: "[]" });
    return Promise.resolve({ rows: JSON.stringify(sortingRows), fetchedAt: FIXED_NOW });
  };

  await using _screen = await render(
    <SidebarProvider>
      <TodayWorkspace read={read} environmentId={EnvironmentId.make("test")} onOpen={vi.fn()} />
    </SidebarProvider>,
  );

  await page.getByRole("button", { name: /Review \/ Sorting/ }).click();
  await expect.element(page.getByText("Showing 40 of 55 items")).toBeVisible();
  await expect.element(page.getByText("Archived notice #55")).not.toBeInTheDocument();

  await page.getByRole("button", { name: /Show more \(15 remaining\)/ }).click();
  await expect.element(page.getByText("Archived notice #55")).toBeVisible();

  await page.getByRole("searchbox", { name: "Search items" }).fill("notice #42");
  await expect.element(page.getByText("Showing 1 of 1 items")).toBeVisible();
  await expect.element(page.getByText("Archived notice #42")).toBeVisible();
});
