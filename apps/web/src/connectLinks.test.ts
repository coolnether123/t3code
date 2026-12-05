import type { ProjectSection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  CONNECT_ORIGIN,
  chatUrlForConnect,
  connectClientForSection,
  connectListFor,
  connectRequestId,
  seeInConnectUrl,
  sendToConnectUrl,
} from "./connectLinks";

const section = (
  id: string,
  name: string,
  extra: Partial<ProjectSection> = {},
): ProjectSection => ({ id, name, collapsed: false, ...extra });

const hashParams = (url: string) => {
  const [base, hash] = url.split("#from-t3?");
  return { base, params: Object.fromEntries(new URLSearchParams(hash)) };
};

describe("connectClientForSection", () => {
  it("reads the firm code and client name from a client section", () => {
    expect(connectClientForSection([section("a", "HT FALR Faler Roofing")], "a")).toEqual({
      key: "code:HT FALR",
      label: "HT FALR Faler Roofing",
      code: "HT FALR",
      name: "Faler Roofing",
    });
    expect(connectClientForSection([section("b", "BE NH New Hope")], "b")).toMatchObject({
      code: "BE NH",
      name: "New Hope",
    });
  });

  it("uses the saved company name when the section has no code", () => {
    expect(
      connectClientForSection(
        [section("c", "HT Miller Kalen", { scope: { clientName: "Kalen Miller" } })],
        "c",
      ),
    ).toEqual({
      key: "client:Kalen Miller",
      label: "HT Miller Kalen",
      name: "Miller Kalen",
      clientName: "Kalen Miller",
    });
  });

  it("inherits the parent's client for a child section", () => {
    const sections = [
      section("p", "Client parent", { scope: { clientName: "Fictional Client LLC" } }),
      section("k", "Payables", { parentSectionId: "p" }),
    ];
    expect(connectClientForSection(sections, "k")).toEqual({
      key: "client:Fictional Client LLC",
      label: "Payables",
      clientName: "Fictional Client LLC",
    });
  });

  it("leaves non-client sections without a Connect button", () => {
    for (const name of [
      "Otis work",
      "Right Hand",
      "RSQ Advisors Dev",
      "HTA Bkp Client Scheduled",
      "RSQ Bkp Client Scheduled",
    ])
      expect(connectClientForSection([section("x", name)], "x")).toBeNull();
    expect(connectClientForSection([section("x", "HT FALR")], "missing")).toBeNull();
  });
});

describe("Connect links", () => {
  const client = {
    key: "HT FALR Faler Roofing",
    label: "HT FALR Faler Roofing",
    code: "HT FALR",
    name: "Faler Roofing",
  };

  it("opens the client on the chosen list", () => {
    const { base, params } = hashParams(seeInConnectUrl(client, "accounts"));
    expect(base).toBe(`${CONNECT_ORIGIN}/`);
    expect(params).toEqual({
      label: "HT FALR Faler Roofing",
      code: "HT FALR",
      name: "Faler Roofing",
      list: "accounts",
    });
  });

  it("sends one task to the client's task list with a link back to the chat", () => {
    const requestId = connectRequestId("thread:1/abc", 1_700_000_000_000);
    expect(requestId).toMatch(/^t3-thread1abc-[a-z0-9]+$/);
    const { params } = hashParams(
      sendToConnectUrl(client, {
        title: "  Reconcile October  ",
        chatUrl: "https://elora-1.taila26515.ts.net:3774/env/thread",
        requestId,
      }),
    );
    expect(params).toMatchObject({
      list: "tasks",
      add: "1",
      title: "Reconcile October",
      chat: "https://elora-1.taila26515.ts.net:3774/env/thread",
      request: requestId,
    });
  });

  it("carries a picked close list and lets an unfiled chat choose its client", () => {
    expect(
      hashParams(
        sendToConnectUrl(
          client,
          { title: "Close", chatUrl: "https://t3.test/e/t", requestId: "send-1" },
          "close",
        ),
      ).params.list,
    ).toBe("close");
    expect(
      hashParams(
        sendToConnectUrl(null, {
          title: "Pick client",
          chatUrl: "https://t3.test/e/t",
          requestId: "send-2",
        }),
      ).params,
    ).toMatchObject({ choose: "1", add: "1", list: "tasks" });
    const sections = [
      section("p", "HT FICT Fictional Client"),
      section("k", "Payables", { parentSectionId: "p" }),
    ];
    expect(connectClientForSection(sections, "k")?.code).toBe("HT FICT");
    expect(connectClientForSection(sections, "k")?.key).toBe(
      connectClientForSection(sections, "p")?.key,
    );
  });

  it("links back to the chat from any device", () => {
    expect(chatUrlForConnect("env-1", "thread-1", "http://127.0.0.1:3773")).toBe(
      "https://elora-1.taila26515.ts.net:3774/env-1/thread-1",
    );
    expect(chatUrlForConnect("env-1", "thread-1", "https://millie.example.ts.net")).toBe(
      "https://millie.example.ts.net/env-1/thread-1",
    );
    expect(chatUrlForConnect("env 1", "t/1", "t3://app")).toBe(
      "https://elora-1.taila26515.ts.net:3774/env%201/t%2F1",
    );
  });

  it("remembers her list per client and starts on tasks", () => {
    expect(connectListFor({}, client)).toBe("tasks");
    expect(connectListFor({ [client.key]: "communication" }, client)).toBe("communication");
    expect(connectListFor({ [client.key]: "unknown" }, client)).toBe("tasks");
  });
});
