import type { components } from "@chat-gateway/contracts/openapi-types";

export interface DashboardClientView {
  id: string;
  label: string;
  status: string;
  statusTone: "pairing" | "connected" | "disconnected" | "needs_reauth";
  health: string;
  lastPoll: { text: string; dateTime: string | null };
  healthUpdated: { text: string; dateTime: string | null };
  pollTier: string;
}

export interface DashboardView {
  heading: string;
  emptyMessage: string | null;
  clients: DashboardClientView[];
  nextCursor: string | null;
}

/** Typed browser asset boundary: the UI consumes the generated C1.2 page
 * shape even though its executable static asset remains plain JavaScript. */
export function dashboardView(page: components["schemas"]["ClientPage"], now?: number): DashboardView;
export function dashboardRequestPath(cursor: string | null): string;
