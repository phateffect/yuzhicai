import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrateDatabase } from "./migrate.js";
import { schema } from "./schema.js";

export type AppDatabase = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

export function createDatabase(filename: string): AppDatabase {
  if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const client = new Database(filename);
  client.pragma("journal_mode = WAL");
  client.pragma("foreign_keys = ON");
  client.pragma("busy_timeout = 5000");
  const db = drizzle(client, { schema }) as AppDatabase;
  migrateDatabase(db);
  return db;
}
