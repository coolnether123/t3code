import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { Today } from "./Today";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../state/server", () => ({ serverEnvironment: { today: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => request }));

it.each([1440, 390])("settles and reopens a card at %i", async (width) => {
  await page.viewport(width, 840);
  let state = "open";
  request.mockImplementation(({ input }) => {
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
      _tag: "Success",
      value: {
        rows: JSON.stringify([
          row,
          { ...row, id: "two", state: "auto", title: "Returned", proof: "Receipt confirmed" },
        ]),
        thread: input.action === "chat" ? "linked" : undefined,
      },
    });
  });
  const open = vi.fn();
  await using _screen = await render(
    <Today environmentId={EnvironmentId.make("test")} onOpen={open} />,
  );
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await click("Today");
  await expect.element(page.getByText("Personal card")).toBeVisible();
  await click("Work");
  await expect.element(page.getByText("Work card")).toBeVisible();
  await expect.element(page.getByText("Personal card")).not.toBeInTheDocument();
  await click("Done");
  await expect.element(page.getByText("Work card")).not.toBeInTheDocument();
  await click("Sorting check");
  await expect.element(page.getByText("Receipt confirmed")).toBeVisible();
  await page.getByRole("button", { name: "Reopen" }).first().click();
  await click("Back to Today");
  await click("Start chat");
  await vi.waitFor(() => expect(open).toHaveBeenCalled());
});
