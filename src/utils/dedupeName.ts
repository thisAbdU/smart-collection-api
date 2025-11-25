import { collections } from "../db/schema.js";
import { sql, eq, and } from "drizzle-orm";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import type { PgTransaction } from "drizzle-orm/pg-core";
import type { db } from "../db/index.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function dedupeName(
  baseName: string,
  userId: string,
  tx: Transaction
): Promise<string> {
  // Use advisory lock to serialize name deduplication for this user+baseName
  // This ensures only one transaction can check/insert at a time
  // Advisory locks are automatically released when the transaction ends
  const lockKey = `${userId}:${baseName}`.replace(/'/g, "''");
  await tx.execute(sql.raw(
    `SELECT pg_advisory_xact_lock(hashtext('${lockKey}'))`
  ));

  // Find all existing names that match baseName or baseName (N) pattern
  // Escape LIKE special characters in baseName for pattern matching
  const escapedBaseName = baseName.replace(/[%_\\]/g, "\\$&");
  const pattern = `${escapedBaseName} (%)`;
  
  const existing = await tx
    .select({ name: collections.name })
    .from(collections)
    .where(
      and(
        eq(collections.userId, userId),
        sql`(${collections.name} = ${baseName} OR ${collections.name} LIKE ${pattern} ESCAPE '\\')`
      )
    );

  if (existing.length === 0) {
    return baseName;
  }

  // Extract counter values from names like "name (1)", "name (2)", etc.
  const counters: number[] = [];
  for (const row of existing) {
    if (row.name === baseName) {
      counters.push(0);
    } else {
      const match = row.name.match(/^(.+)\s+\((\d+)\)$/);
      if (match && match[1] === baseName) {
        counters.push(parseInt(match[2], 10));
      }
    }
  }

  // Find the next available counter
  const maxCounter = counters.length > 0 ? Math.max(...counters) : -1;
  const nextCounter = maxCounter + 1;

  return nextCounter === 0 ? baseName : `${baseName} (${nextCounter})`;
}
