import { ApiError, errorResponse } from './errors.mjs';
import { getProductionApp } from './production.mjs';

export function createAzureHandler(getHandler = getProductionApp) {
  return async request => {
    let response;
    try {
      const handle = await getHandler();
      const hasBody = !['GET', 'HEAD'].includes(request.method) && request.body;
      const standard = new Request(request.url, {
        method: request.method,
        headers: new Headers(request.headers),
        ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
      });
      response = await handle(standard);
    } catch (error) {
      console.error('Workspace API initialization failed', { errorName: error?.name, statusCode: error?.statusCode });
      response = errorResponse(new ApiError(503, 'service_unavailable', 'The workspace API is not configured or is temporarily unavailable.'));
    }
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      ...(response.status !== 204 ? { body: await response.text() } : {}),
    };
  };
}
