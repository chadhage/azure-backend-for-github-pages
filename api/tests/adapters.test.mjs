import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createAcsMailer } from '../mailer.mjs';
import { wrapPgPool } from '../db.mjs';
import { createAzureHandler } from '../azure-http.mjs';
import { createLocalServer } from '../server.mjs';
import { createPGliteDatabase } from '../testing/pglite.mjs';
import { migrate } from '../migrate.mjs';
import { createHarness, ORIGIN, PROJECT } from '../testing/harness.mjs';
import { CLIENT } from '../testing/harness.mjs';
import { createProjectRegistry } from '../projects.mjs';

test('ACS mail adapter polls to completion and treats Succeeded only as acceptance for delivery', async () => {
  const calls = [];
  const mailer = createAcsMailer({
    sender: 'verified@sender.example',
    client: {
      async beginSend(message, options) {
        calls.push(message);
        assert.ok(options.abortSignal instanceof AbortSignal);
        return {
          async pollUntilDone(pollOptions) {
            assert.equal(pollOptions.abortSignal, options.abortSignal);
            return { status: 'Succeeded' };
          },
        };
      },
    },
  });
  assert.deepEqual(await mailer.send({ to: 'exact@invited.example', subject: 'Subject', text: 'Body' }), { status: 'sent' });
  assert.deepEqual(calls, [{
    senderAddress: 'verified@sender.example',
    recipients: { to: [{ address: 'exact@invited.example' }] },
    content: { subject: 'Subject', plainText: 'Body' },
  }]);
});

test('ACS pending, failed, canceled, unknown, and thrown operations never report sent', async () => {
  for (const status of ['Running', 'NotStarted', 'Failed', 'Canceled', undefined]) {
    const mailer = createAcsMailer({ sender: 'sender@example.test', client: { async beginSend() { return { async pollUntilDone() { return { status }; } }; } } });
    await assert.rejects(mailer.send({ to: 'recipient@example.test', subject: 'x', text: 'x' }));
  }
  const failed = createAcsMailer({ sender: 'sender@example.test', client: { async beginSend() { throw new Error('test-only SDK outage'); } } });
  await assert.rejects(failed.send({ to: 'recipient@example.test', subject: 'x', text: 'x' }));
});

test('pg adapter commits a transaction on its checked-out connection and always releases it', async () => {
  const operations = [];
  const client = {
    async query(sql, params) { operations.push([sql, params]); return { rows: [{ id: 1 }] }; },
    release() { operations.push(['release']); },
  };
  const db = wrapPgPool({
    async query(sql, params) { operations.push(['pool', sql, params]); return { rows: [] }; },
    async connect() { operations.push(['connect']); return client; },
    async end() { operations.push(['end']); },
  });
  const result = await db.transaction(tx => tx.query('SELECT $1::integer AS id', [1]));
  assert.equal(result.rows[0].id, 1);
  assert.deepEqual(operations.map(row => row[0]), ['connect', 'BEGIN', 'SELECT $1::integer AS id', 'COMMIT', 'release']);
  await db.query('SELECT $1', [2]);
  assert.deepEqual(operations.at(-1), ['pool', 'SELECT $1', [2]]);
  await db.close();
  assert.equal(operations.at(-1)[0], 'end');
});

test('pg adapter rolls back callback errors and releases even when rollback also fails', async () => {
  const operations = [];
  const db = wrapPgPool({
    async connect() {
      return {
        async query(sql) { operations.push(sql); if (sql === 'ROLLBACK') throw new Error('test-only closed connection'); },
        release() { operations.push('release'); },
      };
    },
  });
  const failure = new Error('test-only callback failure');
  await assert.rejects(db.transaction(async () => { throw failure; }), error => error === failure);
  assert.deepEqual(operations, ['BEGIN', 'ROLLBACK', 'release']);
});

test('Azure Functions adapter bridges standard Request/Response without reading cloud configuration', async () => {
  const handler = createAzureHandler(async () => async request => {
    assert.ok(request instanceof Request);
    assert.equal(request.headers.get('x-workspace-project'), PROJECT);
    assert.deepEqual(await request.json(), { name: 'portable' });
    return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  });
  const input = new Request('https://api.example.test/api/workspaces', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workspace-Project': PROJECT }, body: JSON.stringify({ name: 'portable' }),
  });
  const response = await handler(input);
  assert.equal(response.status, 201);
  assert.deepEqual(JSON.parse(response.body), { ok: true });
  const empty = await createAzureHandler(async () => async () => new Response(null, { status: 204 }))(
    new Request('https://api.example.test/api/workspaces', { method: 'DELETE' }),
  );
  assert.equal(empty.status, 204);
  assert.equal(empty.body, undefined);
});

test('Azure Functions configuration failures return safe JSON 503 errors, not fake success or secrets', async () => {
  const response = await createAzureHandler(async () => { throw new Error('private environment details'); })(
    new Request('https://api.example.test/api/session'),
  );
  assert.equal(response.status, 503);
  const body = JSON.parse(response.body);
  assert.equal(body.error.code, 'service_unavailable');
  assert.ok(body.requestId);
  assert.equal(response.body.includes('private environment'), false);
});

let db;
let server;
let base;
before(async () => {
  db = await createPGliteDatabase();
  await migrate(db);
  server = createLocalServer(createHarness(db).app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => {
  if (server) {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  await db?.close();
});

test('local HTTP server is responsive and persists a real workspace in PGlite', async () => {
  const headers = { Authorization: 'Bearer owner', 'X-Workspace-Project': PROJECT, Origin: ORIGIN, 'Content-Type': 'application/json' };
  const session = await fetch(`${base}/session`, { headers });
  assert.equal(session.status, 200);
  assert.equal((await session.json()).project.id, PROJECT);
  const created = await fetch(`${base}/workspaces`, { method: 'POST', headers, body: JSON.stringify({ name: 'HTTP workspace', organization: 'Client Org' }) });
  assert.equal(created.status, 201);
  const workspace = (await created.json()).workspace;
  const read = await fetch(`${base}/workspaces/${workspace.id}`, { headers });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).workspace.name, 'HTTP workspace');
});

test('documented browser harness factories accept a loopback registry and capture eight-digit mail without Azure', async () => {
  const origin = 'http://localhost:8080';
  const projects = createProjectRegistry([{
    id: 'local.browser-fixture', repository: 'example/browser-fixture', name: 'Browser fixture',
    siteUrl: `${origin}/workspaces.html`, origins: [origin], clientIds: [CLIENT],
  }], { allowLocal: true });
  const fixture = createHarness(db, { projects, clock: () => new Date() });
  const workspace = await fixture.workspace();
  const invitation = await fixture.invite(workspace.id);
  const challenge = await fixture.challenge(invitation.token);
  assert.match(challenge.code, /^\d{8}$/);
  assert.equal(fixture.messages.length, 2);
  assert.equal(fixture.messages[0].to, 'invited@external.example');
  assert.equal((await fixture.call('/session')).body.project.id, 'local.browser-fixture');
});

test('local HTTP server returns JSON 413 for a streamed body over the byte limit and stays responsive', async () => {
  const response = await fetch(`${base}/workspaces`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'X-Workspace-Project': PROJECT, 'Content-Type': 'application/json' },
    body: new ReadableStream({
      start(controller) {
        for (let i = 0; i < 18; i++) controller.enqueue(new TextEncoder().encode('x'.repeat(65536)));
        controller.close();
      },
    }),
    duplex: 'half',
  });
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error.code, 'payload_too_large');
  const next = await fetch(`${base}/session`, { headers: { Authorization: 'Bearer owner', 'X-Workspace-Project': PROJECT } });
  assert.equal(next.status, 200);
  await next.body.cancel();
});
