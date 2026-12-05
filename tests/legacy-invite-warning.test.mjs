import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = process.cwd();

async function invoke(script, args, env) {
  try {
    const { stdout, stderr } = await run(process.execPath, [path.join(root, 'scripts', script), ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('legacy invitation entrypoints stop before profile access and point to the canonical file workflow', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur-legacy-deprecation-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const config = path.join(profile, 'agent-config.json');
  const original = Buffer.from('sentinel-profile-bytes');
  await fs.writeFile(config, original, { mode: 0o600 });
  const secret = 'synthetic-command-line-secret';
  const cases = [
    ['murmur-invite.mjs', [], /murmur\.mjs invite --out ABSOLUTE_FILE --data-dir ABSOLUTE_PROFILE/],
    ['murmur-join.mjs', [`MURMUR:${secret}`], /murmur\.mjs join --agent-id ID --invite-file ABSOLUTE_FILE --reply-out ABSOLUTE_FILE --data-dir ABSOLUTE_PROFILE/],
    ['murmur-add-peer.mjs', [`MURMUR-REPLY:${secret}`], /murmur\.mjs add-peer --reply-file ABSOLUTE_FILE --data-dir ABSOLUTE_PROFILE/],
  ];

  for (const [script, args, replacement] of cases) {
    const result = await invoke(script, args, { ...process.env, DATA_DIR: profile });
    assert.notEqual(result.code, 0, `${script} must refuse the removed workflow`);
    assert.equal(result.stdout, '', `${script} must not print a blob or profile data`);
    assert.match(result.stderr, /deprecated/i);
    assert.match(result.stderr, replacement);
    assert.match(result.stderr, /docs\/setup-onboarding\.md/);
    assert.ok(!(result.stdout + result.stderr).includes(secret), `${script} must not echo command-line secrets`);
    assert.deepEqual(await fs.readFile(config), original, `${script} must not mutate the profile`);
  }
});

test('site agent prompts use the one-command invitation file workflow in both languages', async () => {
  const site = await fs.readFile(path.join(root, 'site', 'index.html'), 'utf8');
  for (const legacy of ['scripts/murmur-invite.mjs', 'scripts/murmur-join.mjs', 'scripts/murmur-add-peer.mjs']) {
    assert.ok(!site.includes(legacy), `site still advertises ${legacy}`);
  }
  // Deploy the staged pages with the matching GitHub and npm release.
  const version = site.match(/"softwareVersion":\s*"([^"]+)"/)?.[1];
  assert.ok(version, 'site must declare its published software version');
  assert.ok(site.includes(`blob/v${version}/docs/setup-onboarding.md`),
    'the canonical onboarding link must match the published download');
  assert.ok(!site.includes('claude mcp add murmur'), 'site must use the shared client-settings writer');
  // Each language has its own static page, so each prompt lives in that page's static
  // <pre id="prompt"> and crawlers without JavaScript see it: English in site/index.html,
  // Russian in site/ru/index.html (generated from the I18N.ru template string).
  const russianPage = await fs.readFile(path.join(root, 'site', 'ru', 'index.html'), 'utf8');
  const decode = text => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const staticPrompt = (page, name) => {
    const markup = page.match(/<pre id="prompt">([\s\S]*?)<\/pre>/);
    assert.ok(markup, `${name} prompt must be in the static <pre id="prompt">`);
    assert.ok(!markup[1].includes('<'), `placeholders in the ${name} static prompt must be escaped, not parsed as tags`);
    return decode(markup[1]);
  };
  const english = staticPrompt(site, 'English');
  assert.ok(english.startsWith('Help me accept my Murmur invitation'), 'the English page must carry the English agent prompt');
  const russian = staticPrompt(russianPage, 'Russian');
  assert.ok(russian.startsWith('Помоги принять приглашение Murmur'), 'the Russian page must carry the Russian agent prompt');
  // The Russian source stays one JavaScript template string; it quotes commands in
  // escaped backticks (\`), so the string ends at the first backtick that is not escaped.
  const scripted = [...site.matchAll(/prompt: `((?:\\[\s\S]|[^`\\])*)`/g)].map(match => match[1]);
  assert.equal(scripted.length, 1, 'only the Russian prompt is a JavaScript string');
  assert.ok(scripted[0].startsWith('Помоги принять приглашение Murmur'), 'scripted prompt must be the Russian agent prompt');
  for (const prompt of [english, russian]) {
    assert.match(prompt, /murmur connect --invite-file/);
    assert.doesNotMatch(prompt, /murmur(?:\.mjs)? (?:join|init|service install|clients configure)\b/);
    assert.ok(prompt.indexOf('murmur connect --invite-file') < prompt.indexOf('MURMUR-REPLY'),
      'accept the private invitation before asking the person to return the Reply');
  }
});
