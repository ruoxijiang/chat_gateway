export interface AdminPage<T> {
  data: T[];
  has_more: boolean;
  next_cursor: string | null;
}

export function collectAdminPages<T>(fetchPage: (cursor: string | null) => Promise<AdminPage<T>>): Promise<T[]>;
