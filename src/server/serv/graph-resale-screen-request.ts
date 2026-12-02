/**
 * R_SCREEN v2 502s in ~0.25s when `cars` is the TSV string the plain SERV profile uses.
 * A live probe (Dec 1, 2026, 21:57 Europe/Istanbul) succeeded once `cars` was an array of objects.
 * This rewrites a TSV `cars` field into that array and keeps the original string as `table`.
 */
export function normalizeResaleScreenGraphRequest(user: string): string {
  try {
    const parsed: unknown = JSON.parse(user);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return user;
    const row = parsed as Record<string, unknown>;
    if (typeof row.cars !== "string") return user;
    const columns = typeof row.columns === "string"
      ? row.columns.split("|").map((col) => col.replace(/\s*\([^)]*\)\s*/g, "").trim().replace(/\s+/g, "_").toLowerCase())
      : [];
    const lines = row.cars.split("\n").map((line) => line.trim()).filter(Boolean);
    const cars = lines.map((line) => {
      const cells = line.split("|");
      const obj: Record<string, string> = {};
      if (columns.length) {
        for (let i = 0; i < columns.length; i += 1) {
          const key = columns[i]!;
          if (key) obj[key] = cells[i] ?? "";
        }
      }
      if (!obj.key && cells[0]) obj.key = cells[0]!;
      return obj;
    });
    return JSON.stringify({ ...row, table: row.cars, cars });
  } catch {
    return user;
  }
}
