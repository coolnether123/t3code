import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId, type BodyRequest, type BodySnapshot } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { TodayDialog } from "./Today";

it("shows today against the usual day, saves a check-in, locks strength and stays out of Work", async () => {
  await page.viewport(390, 844);
  const requests: BodyRequest[] = [];
  const observations: BodySnapshot["observations"][number][] = [
    { day: "2024-12-30", field: "steps", value: 3000, at: 1 },
    { day: "2024-12-31", field: "steps", value: 5000, at: 2 },
    { day: "2025-01-01", field: "steps", value: 3000, at: 3 },
  ];
  await using _screen = await render(
    <TodayDialog
      environmentId={EnvironmentId.make("test")}
      onOpen={() => undefined}
      read={(_, input) => {
        if (input.body) requests.push(input.body);
        if (input.body?.kind === "save")
          observations.push({ day: "2025-01-01", field: "protein", value: 1, at: 4 });
        return Promise.resolve({ rows: "[]", body: { today: "2025-01-01", observations } });
      }}
    />,
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Today").click();
  const body = page.getByRole("button", { name: /Body/ });
  await expect.element(body).toMatchTextContent("75% of your usual");
  await expect.element(body).toMatchTextContent("0 of 4 check-ins");
  await expect.element(body).toMatchTextContent("3-day streak");
  await body.click();
  await expect.element(page.getByText("Locked", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("img", { name: /Steps, last 28 days/ }))
    .toHaveAccessibleName(/Today: 3,000/);
  await button("Yes").click();
  await expect.element(button("Yes")).toHaveAttribute("aria-pressed", "true");
  expect(requests.at(-1)).toEqual({ kind: "save", day: "2025-01-01", field: "protein", value: 1 });
  await expect.element(body).toMatchTextContent("1 of 4 check-ins");
  await button("Work").click();
  await expect.element(page.getByText("Locked", { exact: true })).not.toBeInTheDocument();
  await expect.element(body).not.toBeInTheDocument();
});
