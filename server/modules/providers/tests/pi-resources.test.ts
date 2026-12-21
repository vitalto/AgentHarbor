import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { PiMcpProvider } from '@/modules/providers/list/pi/pi-mcp.provider.js';
import { listPiExtensions, savePiExtensions } from '@/modules/providers/list/pi/pi-resources.js';
import { PiSkillsProvider } from '@/modules/providers/list/pi/pi-skills.provider.js';

test('Pi stores shared MCP and Skills in native files without modifying project configuration', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-pi-resources-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mcp = new PiMcpProvider(() => root);
  const skills = new PiSkillsProvider(() => root);
  assert.deepEqual(await mcp.listServers(), { user: [], project: [], local: [] });
  await Promise.all([
    mcp.upsertServer({ name: 'local-tools', scope: 'user', transport: 'stdio', command: 'node',
      args: ['tools.js'], enabled: false }),
    mcp.upsertServer({ name: 'docs', scope: 'user', transport: 'http', url: 'https://example.test/mcp' }),
  ]);
  const config = JSON.parse(await readFile(path.join(root, 'mcp.json'), 'utf8'));
  assert.deepEqual(config.mcpServers['local-tools'], { type: 'stdio', command: 'node', args: ['tools.js'], enabled: false });
  assert.equal(config.mcpServers.docs.url, 'https://example.test/mcp');
  await assert.rejects(mcp.upsertServer({ name: 'project', scope: 'project', transport: 'stdio', command: 'node' }),
    { code: 'MCP_SCOPE_NOT_SUPPORTED' });
  await assert.rejects(mcp.upsertServer({ name: 'shell-value', scope: 'user', transport: 'stdio', command: 'node',
    env: { KEY: '!command' } }), { code: 'MCP_CONFIG_INVALID' });
  const [skill] = await skills.addSkills({
    entries: [{ content: '---\nname: build-demo\ndescription: Check the demo build\n---\n' }],
  });
  assert.equal(skill.command, '/skill:build-demo');
  assert.equal(skill.sourcePath, path.join(root, 'skills', 'build-demo', 'SKILL.md'));
  assert.deepEqual((await skills.listSkills()).map(item => item.name), ['build-demo']);
  await assert.rejects(skills.addSkills({ entries: [{ content: '## Missing front matter' }] }), { code: 'INVALID_PI_SKILL' });
});

test('Pi only enables installed global extensions and leaves their source files intact', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-pi-extensions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const extension = path.join(root, 'extensions', 'demo', 'index.ts');
  await mkdir(path.dirname(extension), { recursive: true });
  await writeFile(extension, 'export default function demo() {}');
  assert.deepEqual((await listPiExtensions(root)).extensions, [{ name: 'demo/index.ts', enabled: false }]);
  assert.deepEqual((await savePiExtensions(['demo/index.ts'], root)).extensions, [{ name: 'demo/index.ts', enabled: true }]);
  await assert.rejects(savePiExtensions(['../outside.js'], root), { code: 'INVALID_PI_EXTENSIONS' });
  assert.equal(await readFile(extension, 'utf8'), 'export default function demo() {}');
  assert.deepEqual((await savePiExtensions([], root)).extensions, [{ name: 'demo/index.ts', enabled: false }]);
});
