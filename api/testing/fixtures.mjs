export const CLIENT = '11111111-2222-4333-8444-555555555555';
export const ORIGIN = 'https://pages.example.test';
export const PROJECTS = [
  { id: 'chadhage.assessments', repository: 'chadhage/assessments', name: 'Assessment library', siteUrl: `${ORIGIN}/assessments/workspaces.html`, origins: [ORIGIN], clientIds: [CLIENT] },
  { id: 'example.second-repo', repository: 'example/second-repo', name: 'Second repo', siteUrl: `${ORIGIN}/second-repo/workspaces.html`, origins: [ORIGIN], clientIds: [CLIENT] },
];

export function packet(overrides = {}) {
  return {
    schema: 2,
    instrumentId: 'independent.vendor/tool',
    familyId: 'portable-family',
    revision: 'v2026.1',
    runId: 'a-local-run',
    kind: 'full',
    exportedAt: '2026-12-01T10:00:00.000Z',
    profile: { name: 'Client lead', email: 'lead@client.example', org: 'Client Org', unit: 'Operations', extension: 'portable' },
    context: { customField: ['arbitrary', { safe: true, count: 2 }] },
    answers: {
      'custom.question': { v: 'yes', by: 'Untrusted attribution', at: '2020-01-01T00:00:00Z' },
      'custom/multi': { v: ['first', { extra: 'nested' }], note: 'Draft evidence', na: false, flag: true },
    },
    ...overrides,
  };
}
