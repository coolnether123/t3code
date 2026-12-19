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

it("renders inferred sleep with Estimated badge, 20:00->14:00 axis, and 1-tap Confirm", async () => {
  await page.viewport(1440, 844);
  const requests: BodyRequest[] = [];
  const bed = Date.parse("2026-12-17T03:35:00-06:00");
  const wake = Date.parse("2026-12-17T10:46:00-06:00");
  let observations: BodySnapshot["observations"][number][] = [
    {
      day: "2026-12-17",
      field: "bed",
      value: bed,
      at: wake,
      source: "inferred",
      confidence: 0.96,
      basis: "phone+charger+home · 1 check (1m)",
    },
    {
      day: "2026-12-17",
      field: "wake",
      value: wake,
      at: wake,
      source: "inferred",
      confidence: 0.96,
      basis: "phone+charger+home · 1 check (1m)",
    },
    {
      day: "2026-12-17",
      field: "sleep",
      value: 420,
      at: wake,
      source: "inferred",
      confidence: 0.96,
      basis: "phone+charger+home · 1 check (1m)",
    },
  ];

  await using screen = await render(
    <SidebarProvider>
      <TodayWorkspace
        environmentId={EnvironmentId.make("test")}
        initialSpace="Body"
        onOpen={() => undefined}
        read={(_, input) => {
          if (input.body) requests.push(input.body);
          if (input.body?.kind === "confirmSleep") {
            observations = observations.map((o) => ({
              day: o.day,
              field: o.field,
              value: o.value,
              at: o.at,
              source: "manual",
            }));
          }
          return Promise.resolve({
            rows: "[]",
            body: { today: "2026-12-17", observations: [...observations] },
            fetchedAt: wake,
          });
        }}
      />
    </SidebarProvider>,
  );

  await expect.element(page.getByText("03:35 – 10:46")).toBeVisible();
  expect(screen.container.querySelector("[data-sleep-estimated]")).not.toBeNull();
  // Chart uses 20:00 -> 14:00 axis with 00:00, 06:00, and 12:00 guide lines.
  await expect.element(page.getByText("12:00", { exact: true })).toBeVisible();
  // Passive estimate does not inflate manual daily check-ins count.
  await expect.element(page.getByText("0 of 4 check-ins")).toBeVisible();

  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  expect(requests.at(-1)).toEqual({ kind: "confirmSleep", day: "2026-12-17" });
  expect(screen.container.querySelector("[data-sleep-estimated]")).toBeNull();
});

it("displays caffeine-free streak in BodySummaryStrip and Caffeine card with 12h CST timestamps", async () => {
  await page.viewport(1440, 844);
  const body: BodySnapshot = {
    today: "2026-12-19",
    observations: [{ day: "2026-12-19", field: "steps", value: 4200, at: 1 }],
    caffeine: {
      capturedAt: "2026-12-19T21:16:23.090972Z",
      nowMg: 0,
      atBedMg: 0,
      sleepLimitMg: 50,
      lastDoseAt: "2026-12-10T18:40:00Z",
      todayDoses: 0,
      dosesByDay: {
        "2026-12-08": 1,
        "2026-12-09": 1,
        "2026-12-10": 1,
      },
      lastDoseTimeByDay: {
        "2026-12-08": "2026-12-08T19:28:00Z",
        "2026-12-09": "2026-12-09T18:30:26.762Z",
        "2026-12-10": "2026-12-10T18:40:00Z",
      },
      caffeineFreeDays: 9,
    },
  };

  await using _screen = await render(
    <SidebarProvider>
      <TodayWorkspace
        environmentId={EnvironmentId.make("test")}
        onOpen={() => undefined}
        read={() =>
          Promise.resolve({
            rows: "[]",
            body,
            fetchedAt: Date.parse("2026-12-19T21:17:00Z"),
          })
        }
      />
    </SidebarProvider>,
  );

  const strip = page.getByRole("button", { name: /Open Body/ });
  await expect.element(strip).toMatchTextContent("0 mg caffeine · 9d free");

  await strip.click();

  await expect.element(page.getByRole("heading", { name: "Caffeine" })).toBeVisible();
  await expect.element(page.getByText("9d caffeine-free")).toBeVisible();
  await expect.element(page.getByText("Last dose Dec 10 · 12:40 PM")).toBeVisible();
  await expect.element(page.getByText("Target ≤ 50 mg")).toBeVisible();
  await expect
    .element(page.getByRole("img", { name: /Daily doses, last 28 days/ }))
    .toHaveAccessibleName(/Today: 0 doses \(caffeine-free\)/);
});

it("displays active caffeine levels and today's doses in BodySummaryStrip and Caffeine card", async () => {
  await page.viewport(1440, 844);
  const body: BodySnapshot = {
    today: "2026-12-19",
    observations: [{ day: "2026-12-19", field: "steps", value: 4200, at: 1 }],
    caffeine: {
      capturedAt: "2026-12-19T20:00:00Z",
      nowMg: 125,
      atBedMg: 38,
      sleepLimitMg: 50,
      lastDoseAt: "2026-12-19T19:45:00Z",
      todayDoses: 2,
      dosesByDay: {
        "2026-12-19": 2,
      },
      lastDoseTimeByDay: {
        "2026-12-19": "2026-12-19T19:45:00Z",
      },
    },
  };

  await using _screen = await render(
    <SidebarProvider>
      <TodayWorkspace
        environmentId={EnvironmentId.make("test")}
        onOpen={() => undefined}
        read={() =>
          Promise.resolve({
            rows: "[]",
            body,
            fetchedAt: Date.parse("2026-12-19T20:00:00Z"),
          })
        }
      />
    </SidebarProvider>,
  );

  const strip = page.getByRole("button", { name: /Open Body/ });
  await expect.element(strip).toMatchTextContent("125 mg now (2 today) · 38 mg at bed");

  await strip.click();

  await expect.element(page.getByText("125 mg now")).toBeVisible();
  await expect.element(page.getByText("38 mg")).toBeVisible();
  await expect.element(page.getByText("2 doses", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Last dose Dec 19 · 1:45 PM")).toBeVisible();
  await expect
    .element(page.getByRole("img", { name: /Daily doses, last 28 days/ }))
    .toHaveAccessibleName(/Today: 2 doses · last 1:45 PM/);
});
