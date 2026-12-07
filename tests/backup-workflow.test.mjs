import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

const workflow = readFileSync(new URL('../.github/workflows/blog-cos-backup.yml', import.meta.url), 'utf8');
const steps = [...workflow.matchAll(/^        run: \|\r?\n((?:          [^\n]*(?:\n|$)|\r?\n)+)/gm)]
  .map(([, block]) => block.replace(/^          /gm, ''));
const [post] = steps;

function executable(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    try { const p = join(dir, name); accessSync(p, constants.X_OK); return realpathSync(p); } catch { /* Try next PATH entry. */ }
  }
}
const bash = executable('bash'), jq = executable('jq');
const skip = (process.platform === 'win32' || !bash) && 'requires POSIX Bash';
const noJq = skip || (!jq && 'install jq for shell integration checks');

const token = 'fixture-only-not-a-real-token';
const marker = 'private-response-sentinel';

function fixture(t) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'backup-workflow-'));
  t.after(() => {
    assert.equal(realpathSync(dir), dir);
    assert.equal(dirname(dir), root);
    rmSync(dir, { recursive: true });
  });
  const argsFile = join(dir, 'args');
  writeFileSync(join(dir, 'curl'), [
    '#!/bin/sh',
    'set -eu',
    'printf "%s\\n" "$@" >> "$ARGS"',
    'while [ "$#" -gt 0 ]; do',
    '  if [ "$1" = --output ]; then shift; printf "%s" "$BODY" > "$1"; fi',
    '  shift',
    'done',
    'printf "%s" "$HTTP"',
    'exit "${CURL_RC:-0}"',
    '',
  ].join('\n'), { mode: 0o700 });
  if (jq) symlinkSync(jq, join(dir, 'jq'));
  const env = {
    PATH: dir, HOME: dir, RUNNER_TEMP: dir, ARGS: argsFile,
    SITE_URL: 'https://blog.example.com/', CRON_SECRET: token,
    BODY: '{}', HTTP: '200', CURL_RC: '0',
  };
  return {
    run(overrides = {}, ok = true) {
      writeFileSync(argsFile, '');
      const result = spawnSync(bash, ['-c', post], { cwd: dir, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 5000 });
      assert.ifError(result.error);
      const log = result.stdout + result.stderr;
      assert.ok(!log.includes(token) && !log.includes(marker), 'logs must not include secrets or raw bodies');
      assert.equal(result.status === 0, ok, log);
      return log;
    },
    args: () => readFileSync(argsFile, 'utf8').trim().split('\n').filter(Boolean),
  };
}

const okBody = JSON.stringify({ data: { status: 'ok', bytes: 1234, deleted: 1, deleteFailed: 0, private: marker } });

test('backup workflow is standalone, least-privilege and scheduled once a day', () => {
  assert.equal(steps.length, 1);
  assert.match(workflow, /^on:\n  schedule:\n(?:    #.*\n)*    - cron: '0 19 \* \* \*'\n  workflow_dispatch:/m);
  assert.match(workflow, /^permissions:\n  contents: read\nconcurrency:\n  group: [\w-]+\n  cancel-in-progress: false$/m);
  assert.match(workflow, /github\.event\.repository\.private == false.*default_branch/);
  assert.deepEqual([...workflow.matchAll(/\$\{\{ secrets\.(\w+) \}\}/g)].map(x => x[1]).sort(), ['CRON_SECRET', 'SITE_URL']);
  assert.doesNotMatch(workflow, /^\s*(?:- )?uses:|^\s*(?:pull_request(?:_target)?|push):/m);
  assert.match(workflow, /--max-time 120/);
  assert.match(workflow, /--max-filesize 32768/);
  assert.doesNotMatch(workflow, /--location|--retry/);
  assert.match(workflow, /already_backed_up/);
  assert.match(workflow, /cos_not_configured|未收到预期的备份 JSON/);
});

test('a successful backup sends one authenticated POST and prints only the summary', { skip: noJq }, t => {
  const f = fixture(t);
  const log = f.run({ BODY: okBody, HTTP: '200' });
  assert.match(log, /"status":"ok"/);
  const args = f.args();
  assert.ok(args.includes('https://blog.example.com/api/cron/backup'), 'must call the backup route');
  assert.ok(args.includes('Authorization: Bearer ' + token) || args.includes('Bearer ' + token));
  assert.ok(!args.some(arg => arg.includes(marker)), 'body must not be sent back');
});

test('an existing daily backup counts as success and a missing COS fails', { skip: noJq }, t => {
  const f = fixture(t);
  const skipped = JSON.stringify({ data: { status: 'skipped', reason: 'already_backed_up' } });
  assert.match(f.run({ BODY: skipped, HTTP: '200' }), /already_backed_up/);
  f.run({ BODY: JSON.stringify({ data: { status: 'skipped', reason: 'cos_not_configured' } }), HTTP: '200' }, false);
  f.run({ BODY: '<html>' + marker + '</html>', HTTP: '200' }, false);
});

test('HTTP errors and missing configuration fail before or without leaking the response', { skip },
  t => {
    const f = fixture(t);
    assert.match(f.run({ HTTP: '401' }, false), /401/);
    assert.match(f.run({ HTTP: '503' }, false), /503/);
    f.run({ CRON_SECRET: 'short' }, false);
  });
