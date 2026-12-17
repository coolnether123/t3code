import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId, type BodyRequest } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { TodayDialog } from "./Today";

it("saves a personal check-in, locks strength and keeps the log out of Work", async () => {
  await page.viewport(390, 844);
  const requests: BodyRequest[] = [];
  await using _screen = await render(
    <TodayDialog
      environmentId={EnvironmentId.make("test")}
      onOpen={() => undefined}
      read={(_, input) => {
        if (input.body) requests.push(input.body);
        return Promise.resolve({
          rows: "[]",
          body: {
            today: "2025-01-01",
            observations:
              requests.length > 1 ? [{ day: "2025-01-01", field: "protein", value: 1, at: 1 }] : [],
          },
        });
      }}
    />,
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Today").click();
  await button("Body · daily check-in").click();
  await expect.element(page.getByText("Strength · locked")).toBeVisible();
  await button("Yes").click();
  await expect.element(button("Yes")).toHaveAttribute("aria-pressed", "true");
  expect(requests.at(-1)).toEqual({ kind: "save", day: "2025-01-01", field: "protein", value: 1 });
  await button("Work").click();
  await expect.element(page.getByText("Strength · locked")).not.toBeInTheDocument();
  await expect.element(button("Body · daily check-in")).not.toBeInTheDocument();
  await button("Personal").click();
  await page.viewport(1440, 900);
  await expect.element(button("Body · daily check-in")).not.toBeInTheDocument();
});
