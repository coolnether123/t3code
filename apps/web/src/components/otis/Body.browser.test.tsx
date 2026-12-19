import { EnvironmentId, type BodyRequest, type BodySnapshot } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { TodayWorkspace } from "./Today";

it("surfaces Body strip in Personal, opens full Body tab, saves check-ins, and stays out of Work", async () => {
  await page.viewport(1440, 844);
  const requests: BodyRequest[] = [];
  const observations: BodySnapshot["observations"][number][] = [
    { day: "2024-12-30", field: "steps", value: 3000, at: 1 },
    { day: "2024-12-31", field: "steps", value: 5000, at: 2 },
    { day: "2025-01-01", field: "steps", value: 3000, at: 3 },
  ];

  await using _screen = await render(
    <SidebarProvider>
      <TodayWorkspace
        environmentId={EnvironmentId.make("test")}
        onOpen={() => undefined}
        read={(_, input) => {
          if (input.body) requests.push(input.body);
          if (input.body?.kind === "save")
            observations.push({ day: "2025-01-01", field: "protein", value: 1, at: 4 });
          return Promise.resolve({
            rows: "[]",
            body: { today: "2025-01-01", observations: [...observations] },
            fetchedAt: 1_735_732_800_000,
          });
        }}
      />
    </SidebarProvider>,
  );

  const strip = page.getByRole("button", { name: /Open Body/ });
  await expect.element(strip).toMatchTextContent("75% of your usual");
  await expect.element(strip).toMatchTextContent("0 of 4 check-ins");
  await expect.element(strip).toMatchTextContent("3-day streak");

  await strip.click();

  await expect.element(page.getByText("Locked", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("img", { name: /Steps, last 28 days/ }))
    .toHaveAccessibleName(/Today: 3,000/);

  const yesButton = page.getByRole("button", { name: "Yes", exact: true });
  await yesButton.click();
  await expect.element(yesButton).toHaveAttribute("aria-pressed", "true");
  expect(requests.at(-1)).toEqual({ kind: "save", day: "2025-01-01", field: "protein", value: 1 });
  await expect.element(page.getByText("1 of 4 check-ins")).toBeVisible();

  await page
    .getByRole("group", { name: "Today spaces" })
    .getByRole("button", { name: /^Work\b/ })
    .click();
  await expect.element(page.getByText("Locked", { exact: true })).not.toBeInTheDocument();
  await expect.element(strip).not.toBeInTheDocument();
});
