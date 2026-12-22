import { readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { databaseConfig, credentialConfig } from './config.mjs';
import { createPgDatabase } from './db.mjs';

export async function migrate(db, directory = new URL('./migrations/', import.meta.url)) {
  const names = (await readdir(directory)).filter(name => /^\d+_[a-z0-9_-]+\.sql$/.test(name)).sort();
  await db.query(`CREATE TABLE IF NOT EXISTS workspace_schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  return db.transaction(async tx => {
    await tx.query('LOCK TABLE workspace_schema_migrations IN EXCLUSIVE MODE');
    const applied = new Set((await tx.query('SELECT name FROM workspace_schema_migrations')).rows.map(row => row.name));
    const completed = [];
    for (const name of names) {
      if (applied.has(name)) continue;
      await tx.query(await readFile(new URL(name, directory), 'utf8'));
      await tx.query('INSERT INTO workspace_schema_migrations (name) VALUES ($1)', [name]);
      completed.push(name);
    }
    return completed;
  });
}

async function main() {
  const config = await databaseConfig();
  let credential;
  if (config.auth === 'managed_identity') {
    const { DefaultAzureCredential } = await import('@azure/identity');
    credential = new DefaultAzureCredential(credentialConfig());
  }
  const db = await createPgDatabase(config, { credential });
  try {
    const applied = await migrate(db);
    console.log(`Applied ${applied.length} workspace migration(s).`);
  } finally {
    await db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Workspace migration failed. Verify database configuration, connectivity, and schema-owner permissions.');
    process.exitCode = 1;
  });
}
