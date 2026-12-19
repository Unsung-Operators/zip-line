import type { AuthDatabase, Dal } from "@rakazo/dal";
import { AUTH_DATABASE_STORE } from "@rakazo/dal";

/**
 * The auth library's database for this process. `AUTH_STORE_MODE=dal` takes it from the DAL
 * (DynamoDB when `DB_BACKEND=dynamodb`); unset or `legacy` is the Prisma adapter on PostgreSQL.
 */
export function authDatabase(
  dal: Dal,
  env: Record<string, string | undefined> = process.env,
): AuthDatabase | undefined {
  return env.AUTH_STORE_MODE === "dal" ? dal.store(AUTH_DATABASE_STORE).adapter() : undefined;
}
