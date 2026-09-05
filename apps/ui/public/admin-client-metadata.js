/** Presentation-only result for an administrator's cross-user client lookup. */
export function adminClientMetadataView(clients) {
  return clients.length === 0
    ? { empty: true, message: "No connected chat accounts. This user has not completed a platform pairing yet." }
    : { empty: false, message: "" };
}
