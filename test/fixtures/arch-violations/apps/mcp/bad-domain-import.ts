// VIOLATION: apps/mcp must hold no business logic — it's a typed proxy over REST.
import { domainThing } from "../../packages/core/src/index";

export function tool(): string {
  return domainThing();
}
