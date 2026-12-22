export function wrapPgPool(pool) {
  return {
    query: (sql, params = []) => pool.query(sql, params),
    async transaction(callback) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await callback({ query: (sql, params = []) => client.query(sql, params) });
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

export async function createPgDatabase(config, { credential } = {}) {
  const { Pool } = await import('pg');
  const options = { ...config.options };
  if (config.auth === 'managed_identity') {
    if (!credential) throw new Error('A managed-identity credential is required.');
    options.password = async () => {
      const token = await credential.getToken('https://ossrdbms-aad.database.windows.net/.default');
      if (!token?.token) throw new Error('A PostgreSQL access token could not be obtained.');
      return token.token;
    };
  }
  const pool = new Pool(options);
  // Idle connection errors must not terminate the worker or expose connection details.
  pool.on('error', () => {});
  return wrapPgPool(pool);
}
