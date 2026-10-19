import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'));
const packageInfo = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const translations = JSON.parse(await readFile(resolve(root, 'translations/ja.json'), 'utf8'));
assert.equal(manifest.frameworkVersion, '2.0');
assert.equal(manifest.version, packageInfo.version);
assert.equal(manifest.defaultLocale, 'ja');
assert.equal(manifest.private, true);
assert.deepEqual(Object.keys(manifest.location.support), ['ticket_sidebar']);
assert.equal(manifest.location.support.ticket_sidebar.url, 'assets/iframe.html');
assert.equal(manifest.name, translations.app.name);
for (const name of ['main.js', 'core.js']) execFileSync(process.execPath, ['--check', resolve(root, 'assets', name)]);
const html = await readFile(resolve(root, 'assets/iframe.html'), 'utf8');
assert.ok(html.includes('https://static.zdassets.com/zendesk_app_framework_sdk/2.0/zaf_sdk.min.js'));
for (const name of ['style.css', 'main.js', 'core.js']) assert.ok((await readFile(resolve(root, 'assets', name))).length > 0);
for (const [name, size] of [['logo.png', 128], ['logo-small.png', 25]]) {
  const buffer = await readFile(resolve(root, 'assets', name));
  assert.equal(buffer.subarray(1, 4).toString(), 'PNG');
  assert.equal(buffer.readUInt32BE(16), size);
  assert.equal(buffer.readUInt32BE(20), size);
}
// 配布用ファイルに実環境やトークンの固定値が紛れ込んでいないか確認する。
for (const name of await readdir(resolve(root, 'assets'))) {
  if (!/\.(js|html|css)$/.test(name)) continue;
  const source = await readFile(resolve(root, 'assets', name), 'utf8');
  assert.ok(!/console\.(log|error|debug)|Authorization\s*:|Bearer\s+[A-Za-z0-9]|saaske\.zendesk\.com|Ueno T|Bvt-sales|4128/.test(source), name);
}
console.log('ローカル構成・JSON・JavaScript構文・画像サイズ・実環境固定値チェック: OK');
