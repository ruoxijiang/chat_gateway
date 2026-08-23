// SafeLogger — the sole logging entry point (CLAUDE.md §6: "No bare
// console.* in adapters or DOs"). Every field passed here goes through
// redact.ts before it reaches console output (design-spec §13: "Structured
// logging from every adapter, routed through the redaction module (§12)
// before it leaves the Worker/DO").
import { redactString, redactValue } from "./redact.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

interface LogLine {
  event: string;
  level: LogLevel;
  message: string;
  timestamp: string;
  fields?: unknown;
}

/** Stable, queryable event dimension derived from the already-redacted event
 * message. SafeLogger is public and accepts arbitrary strings, so this must
 * never normalize raw input into a second, unredacted output field. */
function eventType(message: string): string {
  return message.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "log_event";
}

function emit(level: LogLevel, message: string, fields?: LogFields): void {
  const safeMessage = redactString(message);
  const line: LogLine = {
    event: eventType(safeMessage),
    level,
    message: safeMessage,
    timestamp: new Date().toISOString(),
    ...(fields ? { fields: redactValue(fields) } : {}),
  };
  const serialized = JSON.stringify(line);
  // eslint-disable-next-line no-console -- SafeLogger is the one sanctioned
  // console entry point this whole module exists to be (CLAUDE.md §6).
  console[level === "debug" ? "log" : level](serialized);
}

export const SafeLogger = {
  debug(message: string, fields?: LogFields): void {
    emit("debug", message, fields);
  },
  info(message: string, fields?: LogFields): void {
    emit("info", message, fields);
  },
  warn(message: string, fields?: LogFields): void {
    emit("warn", message, fields);
  },
  error(message: string, fields?: LogFields): void {
    emit("error", message, fields);
  },
};
