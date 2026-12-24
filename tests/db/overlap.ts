import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../../src/db/schema";

export type Db = NodePgDatabase<typeof schema>;

/** Runs `first` and holds its transaction open until `second` is waiting for
 * it, or has finished without waiting. Returns both results and whether
 * `second` waited. `finish` is more work for the first transaction, done once
 * `second` is waiting. */
export async function overlap<A, B>(
  db: Db,
  first: (tx: Db) => Promise<A>,
  second: () => Promise<B>,
  finish?: (tx: Db) => Promise<unknown>,
) {
  let running!: Promise<B>;
  let waited = false as boolean;
  const before = await db.transaction(async (tx) => {
    const result = await first(tx);
    let settled = false;
    running = second().finally(() => { settled = true; });
    for (let tries = 0; tries < 200 && !settled && !waited; tries += 1) {
      const waiting = await db.execute(sql`
        select 1 from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      waited = waiting.rows.length > 0;
      if (!waited) await Bun.sleep(5);
    }
    await finish?.(tx);
    return result;
  });
  return [before, await running, waited] as const;
}
