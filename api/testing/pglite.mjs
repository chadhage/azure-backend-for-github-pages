import { PGlite } from '@electric-sql/pglite';

function adapter(target) {
  return {
    async query(sql, params = []) {
      const result = params.length ? await target.query(sql, params) : (await target.exec(sql)).at(-1);
      return { rows: result?.rows ?? [], rowCount: result?.affectedRows ?? result?.rows?.length ?? 0 };
    },
  };
}

export async function createPGliteDatabase() {
  const engine = new PGlite();
  await engine.waitReady;
  return {
    ...adapter(engine),
    transaction: callback => engine.transaction(tx => callback(adapter(tx))),
    close: () => engine.close(),
  };
}
