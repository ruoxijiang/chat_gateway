// Credential decrypt capability. Stays in the DO package, never the API
// Worker (CLAUDE.md §6). Not part of this package's "." export map, so a
// bare-specifier import from apps/api is rejected by Node's package-exports
// encapsulation; test/architecture.test.ts additionally guards against the
// monorepo-relative-path workaround. Real implementation lands in T2.6.
export function decrypt(_blob: string, _keyId: string): never {
  throw new Error("not implemented — T2.6");
}
