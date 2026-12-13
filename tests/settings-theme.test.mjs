import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const launcher = await readFile(new URL('../ui/launch.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../ui/settings.html', import.meta.url), 'utf8');
const themeScript = html.match(/<script id="page-theme">([\s\S]*?)<\/script>/)[1];
const theme = { dark: true, tokens: { bg: '#1b1b20', accent: '#adb1f8', font: '"Segoe UI", sans-serif' } };

async function launch(service, visible = true) {
  let destination;
  const magpie = { ready: Promise.resolve(theme), theme, service, visible, options: { async get() {
    assert.equal(service, undefined, 'the web service URL already includes the configured port');
    return { settingsPort: 43123 };
  } } };
  const location = { href: 'https://host.invalid/plugin/launch.html', replace(url) { destination = new URL(url); } };
  await runInNewContext(launcher, { location, magpie, window: { magpie }, URL, URLSearchParams });
  return destination;
}

test('a sidebar already hidden during startup stays paused after the service redirect', async () => {
  const target = await launch(undefined, false);
  assert.equal(new URLSearchParams(target.hash.slice(1)).get('visible'), 'false');
});

function openPage(hash) {
  const style = { setProperty(key, value) { this[key] = value; } };
  let notify;
  const parent = {};
  const window = { parent, addEventListener(type, fn) { if (type === 'message') notify = fn; } };
  runInNewContext(themeScript, { window, document: { documentElement: { style } }, location: { hash }, URLSearchParams });
  return { style, notify, parent };
}

test('desktop and web retain their own service URLs and carry the window theme in the fragment', async () => {
  for (const [service, expected] of [[undefined, 'http://127.0.0.1:43123/'], ['./_magpie/service/', 'https://host.invalid/plugin/_magpie/service/']]) {
    const target = await launch(service);
    assert.equal(target.origin + target.pathname + target.search, expected);
    const { style } = openPage(target.hash);
    assert.equal(style.colorScheme, 'dark');
    assert.equal(style['--magpie-accent'], theme.tokens.accent);
    assert.equal(style['--magpie-font'], theme.tokens.font);
  }
});

test('the service page follows the open window theme and falls back to system colors without a theme', () => {
  for (const hash of ['', '#theme=invalid']) assert.equal(openPage(hash).style.colorScheme, undefined);
  const { style, notify, parent } = openPage('#' + new URLSearchParams({ theme: JSON.stringify(theme) }));
  const data = { magpie: 1, event: 'theme', data: { dark: false, tokens: { accent: '#874000' } } };
  notify({ source: {}, data });
  assert.equal(style.colorScheme, 'dark');
  notify({ source: parent, data });
  assert.equal(style.colorScheme, 'light only');
  assert.equal(style['--magpie-accent'], '#874000');
  assert.equal(style['--magpie-bg'], '');
});
