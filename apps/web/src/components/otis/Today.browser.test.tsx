import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { TodayDialog } from "./Today";
import type { todayInput } from "@t3tools/client-runtime/state/today";

it.each([1440, 390])("settles and reopens a card at %i", async (width) => {
  await page.viewport(width, 840);
  let state = "open";
  const read = (_environmentId: EnvironmentId, input: ReturnType<typeof todayInput>) => {
    if (input.action === "done") state = "done";
    if (input.action === "reopen") state = "reopened";
    const row = {
      id: "one",
      title: input.mode + " card",
      version: 1,
      section: "Test",
      next: "Review",
      think: "Check",
      unchecked: "None",
      changed: "New",
      fix: "Read",
      proof: null,
      undo: false,
      latest: null,
      state,
    };
    return Promise.resolve({
      rows: JSON.stringify([
        row,
        ...(input.mode === "Personal" ? [{ ...row, id: "later", title: "Another item" }] : []),
        { ...row, id: "two", state: "auto", title: "Returned", proof: "Receipt confirmed" },
      ]),
      thread: input.action === "chat" ? "linked" : undefined,
    });
  };
  const open = vi.fn();
  await using _screen = await render(
    <TodayDialog read={read} environmentId={EnvironmentId.make("test")} onOpen={open} />,
  );
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await click("Today");
  await expect.element(page.getByText("Personal card")).toBeVisible();
  await expect.element(page.getByText("Another item")).not.toBeInTheDocument();
  await page.getByRole("button", { name: /More open items/ }).click();
  await expect.element(page.getByText("Another item")).toBeVisible();
  await click("Work");
  await expect.element(page.getByText("Work card")).toBeVisible();
  await expect.element(page.getByText("Personal card")).not.toBeInTheDocument();
  await click("Done");
  await expect.element(page.getByText("Work card")).not.toBeInTheDocument();
  await click("Sorting check");
  await expect.element(page.getByText("Receipt confirmed")).toBeVisible();
  await page.getByRole("button", { name: "Reopen" }).first().click();
  await click("Back to Today");
  await page.getByText("Details and chat").click();
  await click("Start chat");
  await vi.waitFor(() => expect(open).toHaveBeenCalled());
});
