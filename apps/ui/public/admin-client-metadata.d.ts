export interface AdminClientMetadataView {
  empty: boolean;
  message: string;
}

export function adminClientMetadataView(clients: readonly unknown[]): AdminClientMetadataView;
