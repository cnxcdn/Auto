import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  accessSync, chmodSync, constants, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runScript = fileURLToPath(new URL('../run.sh', import.meta.url));
const secret = String.raw`fixture-$NOT_EXPANDED#\"'=just-for-tests`;
const sentinel = 'private-response-sentinel';
const validConfig = `SITE_URL=https://blog.example.com/\nCRON_SECRET=${secret}\n`;

function executable(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    try {
      const path = resolve(dir, name);
      accessSync(path, constants.X_OK);
      return realpathSync(path);
    } catch { /* Try the next entry. */ }
  }
}

const bash = executable('bash');
const tools = Object.fromEntries(['date', 'jq', 'stat', 'mkdir', 'mktemp', 'rm', 'touch']
  .map(name => [name, executable(name)]));
const flock = executable('flock'), python = executable('python3');
const skip = (process.platform === 'win32' || !bash || Object.values(tools).some(path => !path) || (!flock && !python))
  && 'requires Bash, jq, Unix core utilities, and flock or Python 3';

function fixture(t) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'auto bt-test-'));
  t.after(() => {
    assert.equal(realpathSync(dir), dir);
    assert.equal(dirname(dir), root);
    assert.ok(basename(dir).startsWith('auto bt-test-'));
    rmSync(dir, { recursive: true });
  });
  chmodSync(dir, 0o700);
  const bin = join(dir, 'bin'), config = join(dir, 'cron.conf'), state = join(dir, 'state');
  const files = Object.fromEntries(['ARGS', 'AUTH', 'CHILD_ENV', 'CALLS'].map(name => [name, join(dir, name)]));
  mkdirSync(bin, { mode: 0o700 });
  const putConfig = (contents = validConfig) => writeFileSync(config, contents, { mode: 0o600 });
  putConfig();
  for (const [name, path] of Object.entries(tools)) symlinkSync(path, join(bin, name));
  if (flock) {
    symlinkSync(flock, join(bin, 'flock'));
  } else {
    // macOS has no flock CLI by default. Exercise a real BSD file lock on FD 9.
    symlinkSync(python, join(bin, 'python3'));
    writeFileSync(join(bin, 'flock'), `#!/usr/bin/env python3
import fcntl, sys
assert sys.argv[1:4] == ['-n', '-E', '75']
try:
    fcntl.flock(int(sys.argv[4]), fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(75)
`, { mode: 0o700 });
  }
  // PATH contains this HTTP stub only: the test cannot call the real site.
  writeFileSync(join(bin, 'curl'), `#!/bin/sh
set -eu
if [ "$1:$2" = '--disable:--version' ]; then
  printf 'curl %s (fixture)\\n' "$FIXTURE_VERSION"
  exit 0
fi
printf x >> "$CALLS"
printf '%s\\0' "$@" > "$ARGS"
IFS= read -r auth
printf '%s' "$auth" > "$AUTH"
printf '%s' "\${cron_secret-unset}" > "$CHILD_ENV"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --output ]; then
    shift
    printf '%s' "$FIXTURE_BODY" > "$1"
  fi
  shift
done
printf '%s' "$FIXTURE_HTTP"
exit "$FIXTURE_EXIT"
`, { mode: 0o700 });
  const env = { PATH: bin, HOME: dir, ...files, cron_secret: 'inherited-not-the-token' };
  function run(task, {
    body = '', http = '200', exit = '0', version = '8.7.1', expected = 0, holdLock = false, path = config,
  } = {}) {
    for (const file of Object.values(files)) writeFileSync(file, '', { mode: 0o600 });
    const args = holdLock
      ? ['-c', `exec 9>>"$1/$2.lock"
flock -n -E 75 9 || exit 90
"$3" "$4" "$2" "$5"
rc=$?
exit "$rc"
`, 'hold-lock', state, task, bash, runScript, path]
      : [runScript, task, path];
    const r = spawnSync(bash, args, {
      cwd: dir, env: { ...env, FIXTURE_BODY: body, FIXTURE_HTTP: http, FIXTURE_EXIT: exit, FIXTURE_VERSION: version },
      encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(r.error);
    const log = (r.stdout + r.stderr).trim();
    assert.ok(!log.includes(secret) && !log.includes(sentinel), 'log leaks a secret or raw body');
    assert.equal(r.status, expected, log);
    return log;
  }
  return {
    dir, config, state, putConfig, run,
    args: () => readFileSync(files.ARGS, 'utf8').split('\0').filter(Boolean),
    auth: () => readFileSync(files.AUTH, 'utf8'),
    childEnv: () => readFileSync(files.CHILD_ENV, 'utf8'),
    calls: () => readFileSync(files.CALLS, 'utf8').length,
    ageStats() {
      const ago = new Date(Date.now() - 66_000);
      utimesSync(join(state, 'stats.last'), ago, ago);
    },
  };
}

function payload(log) { return JSON.parse(log.slice(log.indexOf('{'))); }

test('check validates configuration and never performs a network request', { skip }, t => {
  const f = fixture(t);
  assert.match(f.run('check'), /未调用生产接口/);
  assert.equal(f.calls(), 0);
  assert.equal(statSync(f.state).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(f.state), []);
});

test('curl versions without the secure header option fail before the POST', { skip }, t => {
  const f = fixture(t);
  for (const version of ['7.29.0', '7.54.1']) {
    assert.match(f.run('stats', { version, expected: 1 }), /curl 7\.55\.0/);
    assert.equal(f.calls(), 0);
  }
  assert.match(f.run('check', { version: '7.55.0' }), /检查通过/);
  assert.equal(f.calls(), 0);
});

test('invalid or non-private configuration fails before the POST', { skip }, t => {
  const f = fixture(t);
  chmodSync(f.config, 0o644);
  assert.match(f.run('stats', { expected: 1 }), /0600/);
  assert.equal(f.calls(), 0);
  chmodSync(f.config, 0o600);
  chmodSync(f.dir, 0o755);
  assert.match(f.run('stats', { expected: 1 }), /0700/);
  assert.equal(f.calls(), 0);
  chmodSync(f.dir, 0o700);
  for (const [contents, error] of [
    [validConfig.replace('https:', 'http:'), /HTTPS/],
    [validConfig.replace('example.com/', 'example.com/path'), /HTTPS/],
    [validConfig.replace(secret, 'REPLACE_ME'), /至少 16/],
    [validConfig.replace(secret, `${secret}\t`), /控制字符/],
    [validConfig.replaceAll('\n', '\r\n'), /Unix/],
    [`${validConfig}SITE_URL=https://example.com\n`, /重复/],
    [`${validConfig}EXTRA=unexpected\n`, /配置只支持/],
  ]) {
    f.putConfig(contents);
    assert.match(f.run('stats', { expected: 1 }), error);
    assert.equal(f.calls(), 0);
  }
});

test('stats uses one authenticated HTTPS POST and exposes only the result summary', { skip }, t => {
  const f = fixture(t);
  const through = 1735689600000;
  for (const status of ['published', 'pending', 'cleaning', 'settling', 'idle']) {
    const value = status === 'pending' ? 0 : through;
    const log = f.run('stats', { body: JSON.stringify({ status, through: value, private: sentinel }) });
    assert.deepEqual(payload(log), { status, through: value, through_utc: value ? '2025-01-01T00:00:00Z' : null });
    assert.equal(f.calls(), 1);
    f.ageStats();
  }
  const args = f.args();
  assert.equal(args[0], '--disable');
  assert.equal(args[args.indexOf('--request') + 1], 'POST');
  assert.equal(args[args.indexOf('--proto') + 1], '=https');
  assert.equal(args[args.indexOf('--header') + 1], '@-');
  assert.equal(args[args.indexOf('--max-time') + 1], '45');
  assert.equal(args.at(-1), 'https://blog.example.com/blog-stats/rollup');
  assert.ok(!args.some(arg => arg.includes(secret) || ['--location', '-L', '--retry', '--verbose', '-v', '-k', '--insecure'].includes(arg)));
  assert.equal(f.auth(), `Authorization: Bearer ${secret}`);
  assert.equal(f.childEnv(), 'unset');
  assert.deepEqual(readdirSync(f.state).sort(), ['stats.last', 'stats.lock']);
});

test('mail calls its own endpoint and reports only drained', { skip }, t => {
  const f = fixture(t);
  for (const drained of [0, 2]) {
    const body = JSON.stringify({ data: { drained, private: sentinel } });
    assert.deepEqual(payload(f.run('mail', { body })), { drained });
    assert.equal(f.calls(), 1);
    const args = f.args();
    assert.equal(args[args.indexOf('--request') + 1], 'POST');
    assert.equal(args[args.indexOf('--max-time') + 1], '600');
    assert.equal(args.at(-1), 'https://blog.example.com/api/cron/drain');
  }
  assert.deepEqual(readdirSync(f.state), ['mail.lock']);
});

test('redirects, HTTP errors, timeouts, and unexpected bodies fail without retry or response leaks', { skip }, t => {
  const f = fixture(t);
  for (const http of ['302', '401', '503']) {
    assert.match(f.run('mail', { http, body: sentinel, expected: 1 }), new RegExp(`HTTP ${http}`));
    assert.equal(f.calls(), 1);
  }
  assert.match(f.run('mail', { exit: '28', body: sentinel, expected: 1 }), /curl 退出码 28/);
  assert.equal(f.calls(), 1);
  for (const body of ['<html>not JSON</html>', '{}', '{"data":{"drained":-1}}', '{"data":{"drained":1}} {}']) {
    assert.match(f.run('mail', { body, expected: 1 }), /未收到预期的 JSON/);
    assert.equal(f.calls(), 1);
  }
  for (const body of ['{"status":"unknown","through":0}', '{"status":"published","through":-1}', '{"status":"idle","through":"0"}']) {
    assert.match(f.run('stats', { body, expected: 1 }), /未收到预期的 JSON/);
    assert.equal(f.calls(), 1);
    f.ageStats();
  }
  assert.deepEqual(readdirSync(f.state).sort(), ['mail.lock', 'stats.last', 'stats.lock']);
});

test('same-task locks skip a concurrent execution and release after the caller exits', { skip }, t => {
  const f = fixture(t);
  f.run('check');
  for (const task of ['stats', 'mail']) {
    assert.match(f.run(task, { holdLock: true }), /上一轮仍在运行/);
    assert.equal(f.calls(), 0);
  }
  f.run('mail', { body: '{"data":{"drained":0}}' });
  assert.equal(f.calls(), 1);
});

test('stats enforces its 65-second gap even after an unconfirmed attempt', { skip }, t => {
  const f = fixture(t);
  f.run('stats', { exit: '28', expected: 1 });
  assert.equal(f.calls(), 1);
  assert.match(f.run('stats'), /不足 65 秒/);
  assert.equal(f.calls(), 0);
  f.ageStats();
  f.run('stats', { body: '{"status":"idle","through":0}' });
  assert.equal(f.calls(), 1);
});
