import * as NodeOS from "node:os";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  SpokenRoom,
  type SpokenCommand,
  type SpokenRoomRequest,
  type SpokenRoomView,
} from "@t3tools/contracts";
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Path,
  Schedule,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";

export class SpokenBridge extends Context.Service<
  SpokenBridge,
  Effect.Success<ReturnType<typeof makeSpokenBridge>>
>()("t3/spoken/SpokenBridge") {}

const credentials = Schema.Struct({
  admin: Schema.optional(Schema.String),
  display: Schema.optional(Schema.String),
});
const decodeRoom = Schema.decodeUnknownEffect(SpokenRoom);
const decodeCredentials = Schema.decodeUnknownEffect(Schema.fromJsonString(credentials));
const unavailable: typeof SpokenRoomView.Type = { available: false, writable: false } as const;

export const makeSpokenBridge = Effect.fn("SpokenBridge.make")(function* (
  tokenFile?: string,
  port?: number,
) {
  const deckPort =
    port ??
    (yield* Config.Int("CODEXDECK_PORT").pipe(
      Config.withDefault(8787),
      Effect.orElseSucceed(() => 0),
    ));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tokenPath = tokenFile ?? path.join(NodeOS.homedir(), ".codexdeck", "token");
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const request = Effect.fn("SpokenBridge.request")(
    function* (query: string, command?: SpokenCommand) {
      const tokens = yield* fs.readFileString(tokenPath).pipe(Effect.flatMap(decodeCredentials));
      const token = command ? tokens.admin : tokens.display || tokens.admin;
      if (!token) return yield* Effect.fail("Missing Deck token" as const);
      const url = `http://127.0.0.1:${deckPort}/api/ui/spoken_room${query}`;
      const req = command
        ? HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(command))
        : HttpClientRequest.get(url);
      const response = yield* http.execute(
        req.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${token}`)),
      );
      return { data: yield* response.json, writable: Boolean(tokens.admin) };
    },
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout("5 seconds"),
  );

  const unchanged = Schema.is(Schema.Struct({ unchanged: Schema.Literal(true) }));
  const read = Effect.fn("SpokenBridge.read")(
    function* (query: string) {
      const { data, writable } = yield* request(query);
      if (unchanged(data)) return null;
      const room = yield* decodeRoom(data);
      return { available: true, writable, room };
    },
    Effect.orElseSucceed(() => unavailable),
  );

  const status = yield* SubscriptionRef.make({ available: false, writable: false });
  const report = (view: typeof SpokenRoomView.Type | null) =>
    view
      ? SubscriptionRef.set(status, { available: view.available, writable: view.writable })
      : Effect.void;

  const live = yield* Stream.suspend(() => {
    let revision: number | undefined;
    let down = false;
    return Stream.fromEffectSchedule(
      Effect.suspend(() => read(revision === undefined ? "" : `?since=${revision}`)),
      Schedule.spaced("2 seconds"),
    ).pipe(
      Stream.tap(report),
      Stream.filter((view): view is typeof SpokenRoomView.Type => {
        if (!view) return false;
        revision = view.room?.revision;
        if (down && !view.available) return false;
        down = !view.available;
        return true;
      }),
    );
  }).pipe(Stream.share({ capacity: 1, replay: 1, strategy: "sliding" }));

  return {
    view(input: typeof SpokenRoomRequest.Type): Stream.Stream<typeof SpokenRoomView.Type> {
      if (input.mode === "live") return live;
      if (input.mode === "history")
        return Stream.fromEffect(
          read(`?before=${input.before}`).pipe(Effect.map((view) => view ?? unavailable)),
        );
      return Stream.unwrap(
        read("").pipe(
          Effect.flatMap(report),
          Effect.as(
            SubscriptionRef.changes(status).pipe(
              Stream.changesWith(
                (a, b) => a.available === b.available && a.writable === b.writable,
              ),
            ),
          ),
        ),
      );
    },
    command: (input: SpokenCommand) => request("", input).pipe(Effect.isSuccess),
  };
});
