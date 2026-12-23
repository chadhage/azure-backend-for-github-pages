import { createRemoteJWKSet, jwtVerify } from 'jose';
import { ApiError } from './errors.mjs';
import { GUID } from './projects.mjs';

const COMMON_KEYS = new URL('https://login.microsoftonline.com/common/discovery/v2.0/keys');
const ISSUER_TEMPLATE = 'https://login.microsoftonline.com/{tenantid}/v2.0';

function unauthorized() {
  return new ApiError(401, 'invalid_token', 'A valid delegated Microsoft access token for this API is required.');
}

export function createAuthenticator({ audience, scope = 'Workspace.Access', tenantId, keyResolver, clock = () => new Date() }) {
  if (typeof audience !== 'string' || !GUID.test(audience) ||
      typeof scope !== 'string' || !/^[a-zA-Z][a-zA-Z0-9._-]{0,99}$/.test(scope) ||
      (tenantId !== undefined && (typeof tenantId !== 'string' || !GUID.test(tenantId)))) {
    throw new Error('AUTH_AUDIENCE and AUTH_TENANT_ID must be GUIDs and AUTH_SCOPE must be a delegated scope name.');
  }
  const keys = keyResolver ?? createRemoteJWKSet(COMMON_KEYS, { timeoutDuration: 5000 });
  if (typeof keys !== 'function' || typeof keys.jwks !== 'function') {
    throw new Error('The token verifier requires a jose JWK resolver with signing-key issuer metadata.');
  }
  return async function authenticate(request, project) {
    const match = /^Bearer ([a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)$/i.exec(request.headers.get('authorization') ?? '');
    if (!match || match[1].length > 24000) throw unauthorized();
    try {
      const { payload, protectedHeader } = await jwtVerify(match[1], keys, {
        audience,
        algorithms: ['RS256'],
        requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'tid', 'oid', 'ver', 'azp', 'scp'],
        currentDate: new Date(clock()),
      });
      if (typeof payload.tid !== 'string' || !GUID.test(payload.tid) ||
          (tenantId !== undefined && payload.tid.toLowerCase() !== tenantId.toLowerCase()) ||
          typeof payload.oid !== 'string' || !GUID.test(payload.oid) ||
          typeof payload.sub !== 'string' || !payload.sub ||
          payload.aud !== audience || payload.ver !== '2.0' ||
          (payload.idtyp !== undefined && payload.idtyp !== 'user') ||
          typeof payload.scp !== 'string' || !payload.scp.split(/\s+/).includes(scope) ||
          typeof payload.azp !== 'string' || !GUID.test(payload.azp) ||
          !project.clientIds.includes(payload.azp.toLowerCase())) {
        throw unauthorized();
      }
      const issuer = `https://login.microsoftonline.com/${payload.tid}/v2.0`;
      if (payload.iss !== issuer) throw unauthorized();
      const signingKeys = keys.jwks()?.keys.filter(key =>
        key.kid === protectedHeader.kid && key.kty === 'RSA' &&
        (!key.use || key.use === 'sig') && (!key.alg || key.alg === 'RS256') &&
        (!key.key_ops || key.key_ops.includes('verify')));
      if (signingKeys?.length !== 1 ||
          typeof signingKeys[0].issuer !== 'string' ||
          ![issuer, ISSUER_TEMPLATE].includes(signingKeys[0].issuer)) {
        throw unauthorized();
      }
      const displayName = typeof payload.name === 'string'
        ? payload.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200).toWellFormed()
        : '';
      return {
        id: `${payload.tid.toLowerCase()}:${payload.oid.toLowerCase()}`,
        tenantId: payload.tid.toLowerCase(),
        objectId: payload.oid.toLowerCase(),
        clientId: payload.azp.toLowerCase(),
        displayName: displayName || 'Microsoft account',
      };
    } catch {
      throw unauthorized();
    }
  };
}
