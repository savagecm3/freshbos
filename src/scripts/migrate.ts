import { getConfig } from "./lib/config";
import { createDatabase } from "../db/client";
import { latestSchemaVersion, migrateDatabase } from "../db/migrations";

// Upgrades the LOCAL SQLite file used by the CLI tools (DATABASE_URL from .env) to the latest schema.
// The Worker's Durable Object migrates itself on startup.
const config = await getConfig();
const { sqlite } = createDatabase(config.databaseUrl, { migrate: false });
const applied = migrateDatabase(sqlite);
sqlite.close();
console.log(
  applied.length
    ? `Applied migrations to ${config.databaseUrl}: ${applied.join(", ")}`
    : `Database ${config.databaseUrl} is already at schema version ${latestSchemaVersion()}.`,
);
