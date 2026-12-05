import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { SpokenCommand, SpokenRoom } from "@t3tools/contracts";
import { Effect, FileSystem, Layer, Option, Path, Stream } from "effect";
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import { makeSpokenBridge } from "./SpokenBridge.ts";

it.live(
  "reads and pages the loopback room, ignores unchanged revisions, and forwards only the requested control",
  () =>
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer;
      if (!NetAddress.isInetAddress(server.address))
        return yield* Effect.die("Expected TCP fixture");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(yield* fs.makeTempDirectoryScoped(), "token");
      const bridge = yield* makeSpokenBridge(file, server.address.port);
      const posts: unknown[] = [];
      const urls: string[] = [];
      let down = false,
        polls = 0;
      const room: SpokenRoom = {
        paused: false,
        hold: false,
        speaking: true,
        sink: "desk",
        current: null,
        messages: [{ id: "one", text: "Test line", arrived: 10, state: "completed" }],
        server_at: 12,
        revision: 1,
        has_more: true,
      };
      yield* server.serve(
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          urls.push(req.url);
          if (down) return HttpServerResponse.empty({ status: 503 });
          if (req.method === "POST") {
            assert.strictEqual(req.headers.authorization, "Bearer fixture-write");
            posts.push(yield* req.json);
          } else assert.strictEqual(req.headers.authorization, "Bearer fixture-read");
          if (req.url.endsWith("?since=1")) {
            polls++;
            return HttpServerResponse.jsonUnsafe(
              polls === 1 ? { unchanged: true } : { ...room, revision: 2, has_more: false },
            );
          }
          if (req.url.endsWith("?before=10"))
            return HttpServerResponse.jsonUnsafe({
              ...room,
              messages: [{ ...room.messages[0], id: "older", arrived: 1 }],
              has_more: false,
            });
          return HttpServerResponse.jsonUnsafe(room);
        }),
      );
      const availability = Stream.runHead(bridge.view({ mode: "availability" })).pipe(
        Effect.map(Option.getOrThrow),
      );
      assert.isFalse((yield* availability).available);
      assert.lengthOf(urls, 0);
      yield* fs.writeFileString(
        file,
        JSON.stringify({ admin: "fixture-write", display: "fixture-read" }),
      );
      assert.deepStrictEqual(yield* availability, { available: true, writable: true });
      const updates = yield* bridge.view({ mode: "live" }).pipe(Stream.take(2), Stream.runCollect);
      assert.deepStrictEqual(
        updates.map((v) => v.room?.revision),
        [1, 2],
      );
      const older = yield* bridge
        .view({ mode: "history", before: 10 })
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      assert.deepStrictEqual(
        older.room?.messages.map((m) => m.id),
        ["older"],
      );
      assert.strictEqual(polls, 2);
      const request_id = "fixture-command";
      const commands: SpokenCommand[] = [
        { action: "play", id: "one", request_id },
        { action: "hold", value: true, request_id },
        { action: "speaking", value: false, request_id },
        ...(["repeat", "resume", "pause", "skip", "today"] as const).map((action) => ({
          action,
          request_id,
        })),
      ];
      for (const command of commands) assert.isTrue(yield* bridge.command(command));
      assert.deepStrictEqual(posts, commands);
      yield* fs.writeFileString(file, JSON.stringify({ display: "fixture-read" }));
      assert.deepStrictEqual(yield* availability, { available: true, writable: false });
      assert.isFalse(yield* bridge.command(commands[0]!));
      assert.deepStrictEqual(posts, commands);
      down = true;
      assert.isFalse((yield* availability).available);
      assert.isFalse(yield* bridge.command(commands[0]!));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeHttpServer.layerTest, FetchHttpClient.layer),
      ),
    ),
);
