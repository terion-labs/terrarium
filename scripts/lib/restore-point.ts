/** Select only from suffixes and timestamps. A dataset path is valid only as an exact canonical ID. */
export function matchingPoints<T>(
  rows: T[],
  query: string,
  describe: (row: T) => { id: string; suffix: string; timestamp?: string }
): T[] {
  if (!query) return rows;
  const exact = rows.filter((row) => {
    const { id, suffix, timestamp } = describe(row);
    return query === id || query === suffix || query === "@" + suffix || query === timestamp;
  });
  const matches =
    exact.length || query.startsWith("@")
      ? exact
      : rows.filter((row) => {
          const { suffix, timestamp } = describe(row);
          return suffix.includes(query) || timestamp?.includes(query);
        });
  if (matches.length > 1) throw new Error(`Ambiguous --at ${query}. Use an exact restore point ID from backup list`);
  return matches;
}
