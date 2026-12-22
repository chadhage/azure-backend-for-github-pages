import { createApp } from './app.mjs';
import { createAuthenticator } from './auth.mjs';
import { loadConfig } from './config.mjs';
import { createPgDatabase } from './db.mjs';
import { createProductionMailer } from './mailer.mjs';

export async function createProductionRuntime(env = process.env) {
  const config = await loadConfig(env);
  const { DefaultAzureCredential } = await import('@azure/identity');
  const credential = new DefaultAzureCredential(config.credentialOptions);
  const db = await createPgDatabase(config.database, { credential });
  try {
    const mailer = await createProductionMailer(config.email, credential);
    return {
      handle: createApp({
        db, mailer,
        projects: config.projects,
        codeSecret: config.codeSecret,
        authenticate: createAuthenticator({ audience: config.audience, scope: config.scope }),
      }),
      close: () => db.close(),
    };
  } catch (error) {
    await db.close();
    throw error;
  }
}

let runtime;
export async function getProductionApp() {
  runtime ??= createProductionRuntime();
  return (await runtime).handle;
}
