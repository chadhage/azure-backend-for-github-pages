import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAzureHandler } from '../azure-http.mjs';
import { createLocalServer } from '../server.mjs';

test('Azure Functions adapter bridges request and response, including empty responses', async () => {
  const handler = createAzureHandler(async () => async request => {
    assert.deepEqual(await request.json(), { name: 'portable' });
    return Response.json({ ok: true }, { status: 201 });
  });
  const response = await handler(new Request('https://api.example.test/api/data', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'portable' }),
  }));
  assert.equal(response.status, 201);
  assert.deepEqual(JSON.parse(response.body), { ok: true });
  const empty = await createAzureHandler(async () => async () => new Response(null, { status: 204 }))(
    new Request('https://api.example.test/api/data', { method: 'DELETE' }),
  );
  assert.equal(empty.status, 204);
  assert.equal(empty.body, undefined);
});

test('Azure Functions initialization failures return safe 503 responses', async () => {
  const response = await createAzureHandler(async () => { throw new Error('private environment details'); })(
    new Request('https://api.example.test/api/session'),
  );
  assert.equal(response.status, 503);
  assert.equal(JSON.parse(response.body).error.code, 'service_unavailable');
  assert.equal(response.body.includes('private environment'), false);
});

test('local HTTP adapter serves a real request and stops cleanly', async () => {
  const server = createLocalServer(async request => Response.json({ path: new URL(request.url).pathname }));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/session`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).path, '/api/session');
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
});
