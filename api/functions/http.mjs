import { app } from '@azure/functions';
import { createAzureHandler } from '../azure-http.mjs';

app.setup({ enableHttpStream: true });
app.http('workspaceApi', {
  route: '{*path}',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  authLevel: 'anonymous',
  handler: createAzureHandler(),
});
