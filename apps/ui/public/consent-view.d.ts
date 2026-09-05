export interface ConsentPermission {
  id: string;
  label: string;
  detail: string;
}

export interface ConsentPermissionView {
  canApprove: boolean;
  permissions: ConsentPermission[];
  emptyMessage: string;
}

export function consentPermissionView(requestedScopes: readonly string[]): ConsentPermissionView;
