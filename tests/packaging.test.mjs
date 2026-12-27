import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('manifest targets DSH 0.3-0.4 and modern Cordis with no stale 0.2 version pins', () => {
    assert.equal(pkg.engines.dsh, '>=0.3.0-rc.3 <0.5.0-0');
    assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '~4.2.1');
    assert.equal(pkg.dependencies['@deepseek-ai/dsh-atomic-write'], '0.3.0-rc.3');
    assert.equal(pkg.dependencies['@deepseek-ai/schemastery'], '~3.20.1');
    for (const stale of ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-credentials', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-schedule', '@deepseek-ai/dsh-tools'])
        assert.equal(pkg.dependencies[stale], undefined, 'unused/stale dependency ' + stale);
    for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }))
        assert.ok(!String(version).includes('0.2.2-rc.5'), name + ' still pins ' + version);
});

test('client bundle no longer ships the unreachable hard-coded default Feishu proxy', () => {
    const client = fs.readFileSync(path.join(root, 'lib/client.js'), 'utf8');
    assert.ok(!client.includes('168.63.22.152'));
    assert.ok(client.includes('proxyUrl: "",'));
    assert.ok(client.includes('dsh-feishu-automatic-proxy-url'));
    assert.ok(client.includes('proxyHint'));
});

test('the plugin patch no longer re-inserts globally provided schedule/ask-user rows', () => {
    const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');
    assert.ok(!patch.includes('id: schedule'));
    assert.ok(!patch.includes('id: tool-ask-user'));
    assert.ok(patch.includes('id: feishu'));
});

test('every declared type entrypoint exists and lists the generated declarations', () => {
    for (const file of ['lib/types/index.d.ts', 'lib/types/client/index.d.ts', 'lib/index.js', 'lib/client.js'])
        assert.ok(fs.existsSync(path.join(root, file)), file + ' missing');
    assert.ok(pkg.files.includes('lib/types/**/*.d.ts'));
});

test('manifest points at the community repository with DSH marketplace keywords', () => {
    assert.equal(pkg.repository.url, 'git+https://github.com/WilShi/dsh-feishu-surface.git');
    assert.equal(pkg.repository.directory, undefined);
    assert.ok(pkg.keywords.includes('dsh-plugin'));
    assert.ok(pkg.keywords.includes('deepseek-harness'));
});
