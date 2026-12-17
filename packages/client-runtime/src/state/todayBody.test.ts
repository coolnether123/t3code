import { expect, it } from "vite-plus/test";
import { average, bodyDays, bodyWeeks, clockSpread, streak } from "./todayBody.ts";

it("pairs overnight taps through daylight saving time without assuming sleep", () => {
  const bed = Date.parse("2025-03-08T23:50:00-06:00");
  const wake = Date.parse("2025-03-09T07:50:00-05:00");
  const days = bodyDays({
    today: "2025-03-09",
    observations: [
      { field: "bed", day: "2025-03-08", at: bed, value: bed },
      { field: "wake", day: "2025-03-09", at: wake, value: wake },
    ],
  });
  expect(days.at(-1)?.window).toBe(420);
  expect(days.at(-1)?.sleep).toBeUndefined();
  expect(
    clockSpread(
      [
        { day: "a", start: bed },
        { day: "b", start: bed + 1200000 },
      ],
      "start",
    ),
  ).toBe(20);
});

it("ignores missing days, counts logged zero and freezes the Sunday comparison", () => {
  const observations = [
    { field: "steps", day: "2025-01-03", at: 1, value: 100 },
    { field: "steps", day: "2025-01-04", at: 2, value: 0 },
  ] as const;
  const days = bodyDays({ today: "2025-01-05", observations });
  expect(streak(days, "steps")).toBe(2);
  const sunday = bodyWeeks(days);
  expect(average(sunday.week, "steps")).toBe(50);
  expect(average(sunday.previous, "steps")).toBeUndefined();
  const later = bodyWeeks(bodyDays({ today: "2025-01-08", observations }));
  expect(later.week).toEqual(sunday.week);
  expect(later.sunday).toEqual(sunday.sunday);
  expect(later.current).toHaveLength(3);
});
