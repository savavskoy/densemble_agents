import { mkdir } from "node:fs/promises";

/** The one query surface the board uses; the same SQL runs on embedded Postgres (PGlite) and on a Postgres server. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  /** Runs `work` in one transaction; nested calls join the outer one. */
  tx<T>(work: (db: Db) => Promise<T>): Promise<T>;
  /** Several statements without parameters (schema). */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

interface PgliteLike {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
  transaction<T>(work: (tx: { query<R>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>; exec(sql: string): Promise<unknown> }) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Embedded Postgres in a folder (the owner's own computer, tests). `dataDir` undefined keeps it in memory. */
export async function openEmbedded(dataDir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  if (dataDir !== undefined) await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const lite = (dataDir === undefined ? new PGlite() : new PGlite(dataDir)) as unknown as PgliteLike;
  const wrap = (runner: Pick<PgliteLike, "query" | "exec">, inTx: boolean): Db => ({
    async query<T>(sql: string, params: readonly unknown[] = []) { return (await runner.query<T>(sql, [...params])).rows; },
    async exec(sql: string) { await runner.exec(sql); },
    tx: <T>(work: (db: Db) => Promise<T>) => inTx ? work(wrap(runner, true)) : lite.transaction((tx) => work(wrap(tx, true))),
    close: () => lite.close(),
  });
  return wrap(lite, false);
}

/** A Postgres server (`postgres://…`), e.g. on the team's server. */
export async function openServer(url: string): Promise<Db> {
  const { default: pg } = await import("pg");
  // int8 (epoch ms) as numbers, like PGlite.
  pg.types.setTypeParser(20, (value: string) => Number(value));
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  await pool.query("select 1");
  const client = (runner: { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> }, inTx: boolean, release?: () => void): Db => ({
    async query<T>(sql: string, params: readonly unknown[] = []) { return (await runner.query(sql, [...params])).rows as T[]; },
    async exec(sql: string) { await runner.query(sql); },
    async tx<T>(work: (db: Db) => Promise<T>): Promise<T> {
      if (inTx) return work(client(runner, true));
      const connection = await pool.connect();
      try {
        await connection.query("begin");
        const result = await work(client(connection, true));
        await connection.query("commit");
        return result;
      } catch (error) {
        await connection.query("rollback").catch(() => undefined);
        throw error;
      } finally { connection.release(); }
    },
    async close() { release?.(); await pool.end(); },
  });
  return client(pool, false);
}
