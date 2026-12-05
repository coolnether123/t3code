import * as Schema from "effect/Schema";

const optionalText = Schema.optional(Schema.NullOr(Schema.String));
export const SpokenLine = Schema.Struct({
  id: Schema.String,
  arrived: Schema.Finite,
  text: Schema.String,
  speech_label: optionalText,
  client: optionalText,
  thread_id: optionalText,
  message_id: optionalText,
  chat_url: optionalText,
  chat_web_url: optionalText,
  state: Schema.String,
  covered_by: optionalText,
});
export type SpokenLine = typeof SpokenLine.Type;
export const SpokenRoom = Schema.Struct({
  paused: Schema.Boolean,
  speaking: Schema.Boolean,
  hold: Schema.Boolean,
  sink: Schema.String,
  current: Schema.NullOr(Schema.String),
  lease: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ id: Schema.String, pending_start: Schema.optional(Schema.Boolean) }),
    ),
  ),
  messages: Schema.Array(SpokenLine),
  has_more: Schema.Boolean,
  revision: Schema.Number,
  server_at: Schema.Number,
});
export type SpokenRoom = typeof SpokenRoom.Type;
export const SpokenRoomView = Schema.Struct({
  available: Schema.Boolean,
  writable: Schema.Boolean,
  room: Schema.optional(SpokenRoom),
});
export const SpokenRoomRequest = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("availability") }),
  Schema.Struct({ mode: Schema.Literal("live") }),
  Schema.Struct({ mode: Schema.Literal("history"), before: Schema.Finite }),
]);
const requestId = Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(100));
export const SpokenCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("play"),
    id: Schema.NonEmptyString,
    request_id: requestId,
  }),
  Schema.Struct({
    action: Schema.Literals(["speaking", "hold"]),
    value: Schema.Boolean,
    request_id: requestId,
  }),
  Schema.Struct({
    action: Schema.Literals(["repeat", "pause", "resume", "skip", "today"]),
    request_id: requestId,
  }),
]);
export type SpokenCommand = typeof SpokenCommand.Type;
