export interface NavigationViewer {
  email: string;
  isAdmin: boolean;
}

export interface NavigationItem {
  page: "dashboard" | "inbox" | "mcp" | "account" | "admin";
  label: string;
  current: boolean;
}

export function navigationItems(viewer: NavigationViewer | undefined, active: NavigationItem["page"]): NavigationItem[];
export type ApplicationRoute = NavigationItem["page"] | "pairing";
export function applicationRoute(input: string | URL, origin?: string): ApplicationRoute | null;
export function isClientRoutableUrl(input: string | URL, origin?: string): boolean;
export function isPlainPrimaryClick(event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">): boolean;
