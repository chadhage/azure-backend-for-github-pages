import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { AnonymousCredential, QueueServiceClient } from '@azure/storage-queue';
import { storageQueueRoute } from '../storage-queue.mjs';
import { createQueueStore } from '../storage.mjs';
import { ApiError } from '../errors.mjs';

const userId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee:bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const messageId = 'cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa';

test('queue messages use private user/project scope, expiration, lease, and receipt', async () => {
  const calls = [];
  let encoded;
  const queue = {
    async sendMessage(value, options) {
      encoded = value;
      calls.push(['send', options]);
      return { messageId };
    },
    async receiveMessages(options) {
      calls.push(['receive', options]);
      return { receivedMessageItems: [{ messageId, popReceipt: 'receipt==', messageText: encoded }] };
    },
    async deleteMessage(id, receipt) { calls.push(['delete', id, receipt]); },
  };
  const context = {
    project: { id: 'example.project' }, user: { id: userId },
    queues: { async forUser(project, user) { assert.equal(project, 'example.project'); assert.equal(user, userId); return queue; } },
  };
  const send = await storageQueueRoute(new Request('https://api.example.test/api/queue/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: { task: 'run' } }),
  }), context, ['queue', 'messages']);
  assert.equal(send.status, 201);
  assert.deepEqual(calls[0], ['send', { messageTimeToLive: 86400 }]);
  const received = await storageQueueRoute(new Request('https://api.example.test/api/queue/messages/receive', { method: 'POST' }),
    context, ['queue', 'messages', 'receive']);
  assert.deepEqual((await received.json()).message, { id: messageId, receipt: 'receipt==', value: { task: 'run' } });
  assert.deepEqual(calls[1], ['receive', { numberOfMessages: 1, visibilityTimeout: 30 }]);
  const deleted = await storageQueueRoute(new Request(`https://api.example.test/api/queue/messages/${messageId}`, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ receipt: 'receipt==' }),
  }), context, ['queue', 'messages', messageId]);
  assert.equal(deleted.status, 204);
  assert.deepEqual(calls[2], ['delete', messageId, 'receipt==']);
});

test('queue rejects oversized payloads before accessing Storage', async () => {
  const context = { project: { id: 'example' }, user: { id: userId }, queues: { async forUser() { throw new Error('unexpected'); } } };
  const request = new Request('https://api.example.test/api/queue/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: ['x'.repeat(16000), 'x'.repeat(16000), 'x'.repeat(1000)] }),
  });
  await assert.rejects(storageQueueRoute(request, context, ['queue', 'messages']),
    error => error instanceof ApiError && error.status === 413);
});

test('queue reports stale receipts without hiding other Storage failures', async () => {
  let failure = { statusCode: 404, code: 'MessageNotFound' };
  const context = {
    project: { id: 'example' }, user: { id: userId },
    queues: { async forUser() { return { async deleteMessage() { throw failure; } }; } },
  };
  const request = () => new Request('https://api.example.test/api/queue', {
    method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ receipt: 'old' }),
  });
  await assert.rejects(storageQueueRoute(request(), context, ['queue', 'messages', messageId]),
    error => error instanceof ApiError && error.status === 409 && error.code === 'message_lease_expired');
  failure = new Error('Storage unavailable');
  await assert.rejects(storageQueueRoute(request(), context, ['queue', 'messages', messageId]), /Storage unavailable/);
});

test('queue routes interoperate with the Azure SDK wire format', async t => {
  const calls = [];
  let encoded;
  const date = 'Thu, 01 Jan 2026 00:00:00 GMT';
  const message = () => `<MessageId>${messageId}</MessageId><InsertionTime>${date}</InsertionTime>` +
    `<ExpirationTime>${date}</ExpirationTime><PopReceipt>receipt==</PopReceipt><TimeNextVisible>${date}</TimeNextVisible>`;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = Buffer.concat(chunks).toString();
    calls.push({ method: req.method, url, body });
    res.setHeader('content-type', 'application/xml');
    if (req.method === 'PUT') {
      res.writeHead(201).end();
    } else if (req.method === 'POST') {
      encoded = /<MessageText>([^<]+)<\/MessageText>/.exec(body)?.[1];
      res.writeHead(201).end(`<QueueMessagesList><QueueMessage>${message()}</QueueMessage></QueueMessagesList>`);
    } else if (req.method === 'GET') {
      res.writeHead(200).end(`<QueueMessagesList><QueueMessage>${message()}<DequeueCount>1</DequeueCount>` +
        `<MessageText>${encoded}</MessageText></QueueMessage></QueueMessagesList>`);
    } else {
      res.writeHead(204).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const service = new QueueServiceClient(`http://127.0.0.1:${server.address().port}/testaccount`, new AnonymousCredential(), {
    allowInsecureConnection: true,
  });
  const context = { project: { id: 'example' }, user: { id: userId }, queues: createQueueStore(service) };
  const request = (method, body) => new Request('https://api.example.test/api/queue', {
    method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  await storageQueueRoute(request('POST', { value: { task: 'run' } }), context, ['queue', 'messages']);
  const received = await storageQueueRoute(request('POST'), context, ['queue', 'messages', 'receive']);
  const result = await received.json();
  assert.deepEqual(result.message, { id: messageId, receipt: 'receipt==', value: { task: 'run' } });
  await storageQueueRoute(request('DELETE', { receipt: result.message.receipt }), context, ['queue', 'messages', messageId]);
  const sent = calls.find(call => call.method === 'POST');
  const leased = calls.find(call => call.method === 'GET');
  const deleted = calls.find(call => call.method === 'DELETE');
  assert.equal(sent.url.searchParams.get('messagettl'), '86400');
  assert.equal(leased.url.searchParams.get('visibilitytimeout'), '30');
  assert.equal(leased.url.searchParams.get('numofmessages'), '1');
  assert.equal(deleted.url.searchParams.get('popreceipt'), 'receipt==');
  assert.equal(new Set(calls.map(call => call.url.pathname.split('/')[2])).size, 1);
});
