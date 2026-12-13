import { EnvironmentId, UsageDay, type UsageReportPrompts } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { PromptUsageContent } from "./UsagePrompts";

const report: UsageReportPrompts = {
  contractVersion: 1,
  mode: "prompts",
  readAt: "2026-09-30T00:00:00Z",
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-09-29"),
  untilDay: UsageDay.make("2026-09-29"),
  scope: "t3UserMessages",
  coverage: {
    status: "complete",
    examinedMessages: 2,
    countedMessages: 2,
    truncatedMessages: 0,
    reasons: [],
  },
  totals: {
    prompts: 2,
    words: 6,
    characters: 30,
    threads: 1,
    activeDays: 1,
    averageWordsPerPrompt: 3,
  },
  daily: [{ day: UsageDay.make("2026-09-29"), prompts: 2, words: 6 }],
  words: [{ word: "build", count: 2 }],
  countedDistinctWords: 5,
  wordsTruncated: true,
  countingPolicy: "Stored messages only.",
};

describe("prompt usage rendering", () => {
  it("does not show zero measurements while a partial index has no counted prompts", () => {
    const html = renderToStaticMarkup(
      <PromptUsageContent
        report={{
          ...report,
          totals: { ...report.totals, prompts: 0 },
          coverage: { ...report.coverage, status: "partial" },
        }}
      />,
    );
    expect(html).toContain("No complete counts");
    expect(html).not.toContain("Words per prompt");
    expect(html).not.toContain("No stored user prompts");
  });
  it("labels fallback, stale data and mismatches without claiming Otis is selected", () => {
    const html = renderToStaticMarkup(
      <PromptUsageContent
        report={{
          ...report,
          analytics: {
            authority: "T3-fallback",
            freshness: "stale",
            sourceObservedAt: "2026-10-09T00:00:00.000Z",
            parity: "mismatch",
            differences: ["words"],
            reason: "otis-stale",
          },
        }}
      />,
    );
    expect(html).toContain("retained index");
    expect(html).toContain("stale");
    expect(html).toContain("reports differ");
  });
  it("shows unavailable and reconnection instructions without a false zero", () => {
    const html = renderToStaticMarkup(
      <PromptUsageContent
        report={{
          ...report,
          coverage: { ...report.coverage, status: "missing" },
          totals: { ...report.totals, prompts: 0 },
          analytics: {
            authority: "T3-fallback",
            freshness: "unavailable",
            sourceObservedAt: null,
            parity: "unavailable",
            differences: [],
            reason: "otis-unavailable",
          },
        }}
      />,
    );
    expect(html).toContain("unavailable");
    expect(html).not.toContain("No stored user prompts");
    expect(html).not.toContain("Words per prompt");
  });
  it("shows partial indexing progress without inventing older producer coverage", () => {
    const partial = {
      ...report,
      coverage: { ...report.coverage, status: "partial" as const, sourceMessages: 100 },
    };
    const html = renderToStaticMarkup(<PromptUsageContent report={partial} />);
    expect(html).toContain("Indexed 2 of 100 stored prompts");
    expect(html).toContain("Refresh to check progress");
    expect(renderToStaticMarkup(<PromptUsageContent report={report} />)).not.toContain("Indexed");
  });
  it("renders count, frequent-word and daily data without token claims", () => {
    const html = renderToStaticMarkup(<PromptUsageContent report={report} />);
    expect(html).toContain("Words per prompt");
    expect(html).toContain("3.0");
    expect(html).toContain("build");
    expect(html).toContain("2026-09-29");
    expect(html).toContain("Showing 1 of 5 counted words");
  });
  it("keeps missing history distinct from an empty complete read", () => {
    const missing = renderToStaticMarkup(
      <PromptUsageContent
        report={{ ...report, coverage: { ...report.coverage, status: "missing" } }}
      />,
    );
    expect(missing).toContain("Prompt history is unavailable");
    expect(missing).not.toContain("Words per prompt");
    const empty = renderToStaticMarkup(
      <PromptUsageContent report={{ ...report, totals: { ...report.totals, prompts: 0 } }} />,
    );
    expect(empty).toContain("No stored user prompts");
  });
  it("labels partial counts and unavailable word averages", () => {
    const html = renderToStaticMarkup(
      <PromptUsageContent
        report={{
          ...report,
          coverage: { ...report.coverage, status: "partial" },
          totals: { ...report.totals, averageWordsPerPrompt: null },
        }}
      />,
    );
    expect(html).toContain("Partial history");
    expect(html).toContain("Unavailable");
  });
  it("shows keyword counts and counting rules with partial-source qualifiers", () => {
    const html = renderToStaticMarkup(
      <PromptUsageContent
        report={{
          ...report,
          keyword: { word: "the", count: 10, prompts: 2 },
          coverage: { ...report.coverage, status: "partial", reasons: ["index-warming"] },
        }}
      />,
    );
    expect(html).toContain("10 occurrences in 2 prompts");
    expect(html).toContain("Counting rules and source coverage");
    expect(html).toContain("index-warming");
    const empty = renderToStaticMarkup(
      <PromptUsageContent
        report={{
          ...report,
          totals: { ...report.totals, prompts: 0 },
          coverage: { ...report.coverage, status: "partial" },
        }}
      />,
    );
    expect(empty).not.toContain("No stored user prompts in this period");
    expect(empty).toContain("history is partial");
  });
});
