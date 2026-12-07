


// ──────────────────────────────────────────────
// useFileFilter - hook for filtering file lists
// ──────────────────────────────────────────────

/**
 * Filter a file list by text query. Runs in <100ms for typical file lists.
 */
export function filterFiles<T extends { name: string; path: string; extension: string | null }>(
  files: T[],
  filterText: string,
): T[] {
  const query = filterText.trim().toLowerCase();
  if (!query) return files;

  const terms = query.split(/\s+/);
  if (terms.length === 1) {
    return files.filter((file) => file.name.toLowerCase().includes(query) || file.extension?.toLowerCase().includes(query));
  }

  return files.filter((file) => {
    const name = file.name.toLowerCase();
    const ext = (file.extension || "").toLowerCase();

    return terms.every(
      (term) => name.includes(term) || ext.includes(term),
    );
  });
}
