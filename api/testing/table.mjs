export function fakeTable() {
  const rows = new Map();
  let version = 0;
  const key = (partitionKey, rowKey) => `${partitionKey}/${rowKey}`;
  const missing = () => Object.assign(new Error('missing entity'), { statusCode: 404, details: { errorCode: 'ResourceNotFound' } });
  const conflict = () => Object.assign(new Error('etag conflict'), { statusCode: 412 });
  function apply(target, action) {
    const [operation, entity, , options] = action;
    const id = key(entity.partitionKey, entity.rowKey);
    const previous = target.get(id);
    if (operation === 'create' && previous) throw Object.assign(new Error('exists'), { statusCode: 409, details: { errorCode: 'EntityAlreadyExists' } });
    if (operation === 'update' && (!previous || options?.etag !== previous.etag)) throw conflict();
    if (operation === 'delete') {
      if (!previous) throw missing();
      target.delete(id);
    } else {
      target.set(id, { ...structuredClone(entity), etag: String(++version) });
    }
  }
  return {
    async getEntity(partitionKey, rowKey) {
      const entity = rows.get(key(partitionKey, rowKey));
      if (!entity) throw missing();
      return structuredClone(entity);
    },
    async createEntity(entity) { apply(rows, ['create', entity]); },
    async updateEntity(entity, mode, options) { apply(rows, ['update', entity, mode, options]); },
    async submitTransaction(actions) {
      const next = new Map(rows);
      for (const action of actions) apply(next, action);
      rows.clear();
      for (const [id, entity] of next) rows.set(id, entity);
    },
    async *listEntities({ queryOptions: { filter } }) {
      const clauses = [...filter.matchAll(/(PartitionKey|RowKey) (eq|ge|lt) '([^']*)'/g)];
      for (const entity of rows.values()) {
        if (clauses.every(([, field, op, value]) => {
          const actual = field === 'PartitionKey' ? entity.partitionKey : entity.rowKey;
          return op === 'eq' ? actual === value : op === 'ge' ? actual >= value : actual < value;
        })) yield structuredClone(entity);
      }
    },
  };
}
