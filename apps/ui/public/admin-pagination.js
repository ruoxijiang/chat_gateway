/** Collect cursor pages without claiming a partial administrator view is
 * complete. The API remains bounded page-by-page; this helper follows its
 * opaque continuation until it has every record the caller is entitled to.
 */
export async function collectAdminPages(fetchPage) {
  const data = [];
  let cursor = null;
  for (let pages = 0; pages < 10_000; pages++) {
    const page = await fetchPage(cursor);
    data.push(...page.data);
    if (!page.has_more) return data;
    if (!page.next_cursor) throw new Error("The administrator page is missing its continuation cursor.");
    cursor = page.next_cursor;
  }
  throw new Error("Too many administrator result pages.");
}
