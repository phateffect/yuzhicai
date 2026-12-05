import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { AppDatabase } from "./database.js";

export function migrateDatabase(db: AppDatabase): void {
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../migrations", import.meta.url)) });
}
