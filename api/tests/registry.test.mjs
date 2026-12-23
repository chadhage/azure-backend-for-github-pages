import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProjectRegistry, loadProjectRegistry } from '../projects.mjs';
import { CLIENT, ORIGIN, PROJECTS } from '../testing/fixtures.mjs';

test('registry accepts explicit repositories, sites, origins and client IDs only', () => {
  const registry = createProjectRegistry(PROJECTS);
  assert.equal(registry.get(PROJECTS[0].id).clientIds[0], CLIENT);
  for (const changes of [
    { origins: ['*'] }, { origins: [`${ORIGIN}/`] }, { origins: ['https://different.example'] },
    { origins: [] }, { clientIds: [] }, { clientIds: ['not-guid'] },
    { siteUrl: `${ORIGIN}/workspaces.html?return=bad` }, { siteUrl: 'http://public.example/workspaces.html' },
    { repository: 'https://github.com/example/repo' }, { id: '__proto__' }, { name: '' },
  ]) assert.throws(() => createProjectRegistry([{ ...PROJECTS[0], ...changes }]));
  assert.throws(() => createProjectRegistry([]));
  assert.throws(() => createProjectRegistry([PROJECTS[0], PROJECTS[0]]));
  const local = { ...PROJECTS[0], siteUrl: 'http://localhost:8080/workspaces.html', origins: ['http://localhost:8080'] };
  assert.throws(() => createProjectRegistry([local]));
  assert.equal(createProjectRegistry([local], { allowLocal: true }).size, 1);
});

test('registry loading requires exactly one trusted source', async () => {
  await assert.rejects(loadProjectRegistry({}));
  await assert.rejects(loadProjectRegistry({ WORKSPACE_PROJECTS_JSON: '[]' }));
  await assert.rejects(loadProjectRegistry({ WORKSPACE_PROJECTS_JSON: JSON.stringify(PROJECTS), WORKSPACE_PROJECTS_FILE: 'anything' }));
  await assert.rejects(loadProjectRegistry({ WORKSPACE_PROJECTS_FILE: 'relative.json' }));
  assert.equal((await loadProjectRegistry({ WORKSPACE_PROJECTS_JSON: JSON.stringify(PROJECTS) })).size, 2);
});
