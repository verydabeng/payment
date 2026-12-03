// expect-lint: no-await-in-loop
// N sequential round trips where one parallel batch would do.
export async function loadAll(
  ids: readonly string[],
  load: (id: string) => Promise<string>,
): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) out.push(await load(id));
  return out;
}
