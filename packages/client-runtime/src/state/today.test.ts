import { expect, it } from "vite-plus/test";
import { decodeToday, inSorting, ticketLine, todayInput } from "./today.ts";

it("keeps the selected mode and sends only the row identity", () => {
  const [row] = decodeToday(
    JSON.stringify([
      {
        id: "one",
        version: 1,
        title: "Example",
        section: "work",
        state: "open",
        next: "Reply",
        changed: "Update",
        fix: "Reply",
        think: "Check",
        unchecked: "None",
        proof: null,
        undo: false,
        latest: null,
        move: "Support",
        days: 3,
      },
    ]),
  );
  if (!row) throw new Error("No card");
  expect(ticketLine(row)).toContain("3 business days");
  expect(todayInput("Work", "chat", row)).toEqual({
    mode: "Work",
    id: "one",
    version: 1,
    action: "chat",
  });
  expect(inSorting(row)).toBe(false);
  for (const state of ["done", "auto", "check", "waiting", "pending"])
    expect(inSorting({ ...row, state })).toBe(true);
});
