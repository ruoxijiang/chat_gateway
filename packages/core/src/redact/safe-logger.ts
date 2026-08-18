// SafeLogger — the sole logging entry point (CLAUDE.md §6: "No bare
// console.* in adapters or DOs"). Every field passed here goes through
// redact.ts before it reaches console output (design-spec §13: "Structured
// logging from every adapter, routed through the redaction module (§12)
// before it leaves the Worker/DO").
import { redactString, redactValue } from "./redact.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

interface LogLine {
  level: LogLevel;
  message: string;
  timestamp: string;
  fields?: unknown;
}

function emit(level: LogLevel, message: string, fields?: LogFields): void {
  const line: LogLine = {
    level,
    message: redactString(message),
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
