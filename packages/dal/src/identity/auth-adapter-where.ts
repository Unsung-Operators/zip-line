/**
 * Evaluates the auth library's where clauses against one stored row. The DynamoDB auth adapter
 * (`auth-adapter.dynamodb.ts`) narrows candidate rows by key and then applies these exact
 * semantics, so a stale or over-wide index entry can never return a row that does not match.
 */
export type AuthWhere = {
  field: string;
  value: unknown;
  operator?: string;
  connector?: "AND" | "OR";
  mode?: "sensitive" | "insensitive";
};

export type AuthRow = Record<string, unknown>;

const lower = (value: unknown): unknown =>
  typeof value === "string" ? value.toLowerCase() : value;
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

function clauseMatches(row: AuthRow, clause: AuthWhere): boolean {
  const { field, value, operator = "eq", mode = "sensitive" } = clause;
  const stored = row[field];
  const fold =
    mode === "insensitive" &&
    (typeof value === "string" ||
      (Array.isArray(value) && value.every((v) => typeof v === "string")));
  const left = fold ? lower(stored) : stored;
  const right = fold ? (Array.isArray(value) ? value.map(lower) : lower(value)) : value;
  switch (operator) {
    case "in":
      if (!Array.isArray(right)) throw new Error("Value must be an array");
      return right.includes(left);
    case "not_in":
      if (!Array.isArray(right)) throw new Error("Value must be an array");
      return !right.includes(left);
    case "contains":
      return text(left) !== null && typeof right === "string" && (left as string).includes(right);
    case "starts_with":
      return text(left) !== null && typeof right === "string" && (left as string).startsWith(right);
    case "ends_with":
      return text(left) !== null && typeof right === "string" && (left as string).endsWith(right);
    case "ne":
      return right === null ? stored != null : left !== right;
    case "gt":
      return right != null && (left as number) > (right as number);
    case "gte":
      return right != null && (left as number) >= (right as number);
    case "lt":
      return right != null && (left as number) < (right as number);
    case "lte":
      return right != null && (left as number) <= (right as number);
    default:
      return right === null ? stored == null : left === right;
  }
}

/** Clauses combine left to right: AND unless a clause says OR. No clauses match every row. */
export function rowMatches(row: AuthRow, where: readonly AuthWhere[]): boolean {
  const [first, ...rest] = where;
  if (!first) return true;
  let result = clauseMatches(row, first);
  for (const clause of rest) {
    const next = clauseMatches(row, clause);
    result = clause.connector === "OR" ? result || next : result && next;
  }
  return result;
}

/**
 * The values of an indexed field that every matching row must have, or undefined when the
 * clauses do not pin one (an OR, or no equality on that field). Used to pick which index
 * partitions to read.
 */
export function pinnedValues(
  where: readonly AuthWhere[],
  isIndexed: (field: string) => boolean,
): { field: string; values: string[] } | undefined {
  if (where.some((clause) => clause.connector === "OR")) return undefined;
  for (const clause of where) {
    const operator = clause.operator ?? "eq";
    if (!isIndexed(clause.field)) continue;
    if (operator === "eq" && typeof clause.value === "string") {
      return { field: clause.field, values: [clause.value] };
    }
    if (
      operator === "in" &&
      Array.isArray(clause.value) &&
      clause.value.every((v) => typeof v === "string")
    ) {
      return { field: clause.field, values: clause.value as string[] };
    }
  }
  return undefined;
}

export function compareRows(a: AuthRow, b: AuthRow, field: string): number {
  const left = a[field];
  const right = b[field];
  if (left == null && right == null) return 0;
  if (left == null) return -1;
  if (right == null) return 1;
  if (typeof left === "number" && typeof right === "number") return left - right;
  return String(left).localeCompare(String(right));
}
