import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { ApiError, errorResponse } from './errors.mjs';
import { createProductionRuntime } from './production.mjs';

function requestStream(incoming) {
  let finished = false;
  return new ReadableStream({
    start(controller) {
      incoming.on('data', chunk => {
        if (finished) return;
        controller.enqueue(new Uint8Array(chunk));
        if (controller.desiredSize <= 0) incoming.pause();
      });
      incoming.on('end', () => {
        if (!finished) controller.close();
        finished = true;
      });
      incoming.on('error', () => {
        if (!finished) controller.error(new Error('Request stream interrupted.'));
        finished = true;
      });
    },
    pull() {
      incoming.resume();
    },
    cancel() {
      finished = true;
      incoming.resume();
    },
  });
}

export function createLocalServer(handle) {
  const server = createServer(async (incoming, outgoing) => {
    let request;
    let response;
    try {
      const headers = new Headers();
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
      }
      request = new Request(new URL(incoming.url, 'http://127.0.0.1'), {
        method: incoming.method,
        headers,
        ...(!['GET', 'HEAD'].includes(incoming.method) ? { body: requestStream(incoming), duplex: 'half' } : {}),
      });
      response = await handle(request);
    } catch {
      response = errorResponse(new ApiError(400, 'invalid_request', 'The HTTP request could not be processed.'));
    } finally {
      if (request?.body && !request.body.locked) await request.body.cancel().catch(() => {});
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(response.status === 204 ? undefined : Buffer.from(await response.arrayBuffer()));
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  return server;
}

async function main() {
  const port = process.env.PORT === undefined ? 7071 : Number(process.env.PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid API port.');
  const runtime = await createProductionRuntime();
  const server = createLocalServer(runtime.handle);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (error) {
    await runtime.close();
    throw error;
  }
  console.log(`Workspace API listening on http://127.0.0.1:${port}/api (Microsoft sign-in required).`);
  const close = () => server.close(() => {
    runtime.close().catch(() => { process.exitCode = 1; });
  });
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Workspace API startup failed. Check the required configuration in README.md.');
    process.exitCode = 1;
  });
}
