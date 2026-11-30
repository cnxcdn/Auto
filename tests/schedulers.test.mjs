import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

const loadWorkflow = name => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
// Run the literal Bash steps from each workflow, not copies of their scheduling/HTTP logic.
const steps = yaml => [...yaml.matchAll(/^        run: \|\r?\n((?:          [^\n]*(?:\n|$)|\r?\n)+)/gm)]
  .map(([, block]) => block.replace(/^          /gm, ''));
const workflow = loadWorkflow('post-stats-rollup'), mail = loadWorkflow('email-drain');
const scripts = steps(workflow), [spacing, post] = scripts, [drain] = steps(mail);
function executable(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    try { const p = join(dir, name); accessSync(p, constants.X_OK); return realpathSync(p); } catch { /* Try next PATH entry. */ }
  }
}
const bash = executable('bash'), jq = executable('jq');
const noBash = (process.platform === 'win32' || !bash) && 'requires POSIX Bash; configuration checks still run';
const noTools = noBash || (!jq && 'install jq for shell integration checks (gh, curl and network are not needed)');
const token = 'fixture-only-not-a-real-token', marker = 'private-response-sentinel';

function fixture(t, omit) {
  const root = realpathSync(tmpdir()), dir = mkdtempSync(join(root, 'public-scheduler-'));
  t.after(() => { assert.equal(realpathSync(dir), dir); assert.equal(dirname(dir), root); rmSync(dir, { recursive: true }); });
  const argsFile = join(dir, 'args'), output = join(dir, 'outputs');
  const stub = (name, code) => { if (omit !== name) writeFileSync(join(dir, name), `#!/bin/sh\nset -eu\n${code}\n`, { mode: 0o700 }); };
  stub('gh', '[ "$1:$2" = "api:repos/test/ops/actions/workflows/post-stats-rollup.yml/runs?status=completed&per_page=30" ] || exit 2\nprintf %s "$HISTORY"\nexit "$GH_RC"');
  stub('date', 'printf 1735689600'); // 2025-01-01 00:00:00 UTC
  stub('curl', 'printf "%s\\n" "$@" >> "$ARGS"\nwhile [ "$#" -gt 0 ]; do if [ "$1" = --output ]; then shift; printf %s "$BODY" > "$1"; fi; shift; done\nprintf %s "$HTTP"\nexit "$CURL_RC"');
  if (jq && omit !== 'jq') symlinkSync(jq, join(dir, 'jq'));
  // No real secrets, normal PATH, HTTP client or GitHub CLI in the child process.
  const env = { PATH: dir, HOME: dir, RUNNER_TEMP: dir, ARGS: argsFile, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: 'test/ops',
    GITHUB_WORKFLOW_REF: 'test/ops/.github/workflows/post-stats-rollup.yml@refs/heads/main', GH_TOKEN: token, CRON_SECRET: token,
    SITE_URL: 'https://blog.example.com/', HISTORY: '{"workflow_runs":[]}', GH_RC: '0', BODY: '{}', HTTP: '200', CURL_RC: '0' };
  return {
    run(step, overrides = {}, ok = true) {
      writeFileSync(output, ''); writeFileSync(argsFile, '');
      const r = spawnSync(bash, ['-c', step], { cwd: dir, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 5000 });
      assert.ifError(r.error); const log = r.stdout + r.stderr;
      assert.ok(!log.includes(token) && !log.includes(marker), 'public logs must not include secrets or raw bodies');
      assert.equal(r.status === 0, ok, log); return log;
    },
    ready: () => readFileSync(output, 'utf8').trim() === 'ready=true',
    args: () => readFileSync(argsFile, 'utf8').trim().split('\n').filter(Boolean),
    sent: () => existsSync(join(dir, 'blog-stats-response.json')),
  };
}

test('public scheduler is standalone, least-privilege and serial for scheduled and manual runs', () => {
  assert.equal(scripts.length, 2);
  assert.match(workflow, /^on:\n  schedule:\n    - cron: '\*\/5 \* \* \* \*'\n  workflow_dispatch:\s*$/m);
  assert.match(workflow, /^permissions:\n  actions: read\nconcurrency:\n  group: [\w-]+\n  cancel-in-progress: false$/m);
  assert.match(workflow, /github\.event\.repository\.private == false.*default_branch.*github\.run_attempt == '1'/);
  assert.match(workflow, /if: steps\.spacing\.outputs\.ready == 'true'/);
  assert.deepEqual([...workflow.matchAll(/\$\{\{ secrets\.(\w+) \}\}/g)].map(x => x[1]).sort(), ['CRON_SECRET', 'SITE_URL']);
  assert.doesNotMatch(workflow, /^\s*(?:- )?uses:|^\s*(?:pull_request(?:_target)?|push):/m);
});

test('missing runner tools fail clearly before any authenticated request', { skip: noBash }, t => {
  for (const tool of ['gh', 'jq', ...(jq ? ['curl'] : [])]) {
    const f = fixture(t, tool);
    assert.match(f.run(spacing, {}, false), new RegExp(`缺少 ${tool}`)); assert.equal(f.ready(), false); assert.equal(f.sent(), false);
  }
});

test('spacing guard admits first/old runs but fails closed on malformed or unavailable history', { skip: noTools }, t => {
  const f = fixture(t);
  f.run(spacing); assert.equal(f.ready(), true);
  for (const [age, ready] of [[64, false], [65, true]]) {
    const updated_at = new Date((1735689600 - age) * 1000).toISOString().replace('.000Z', 'Z');
    f.run(spacing, { HISTORY: JSON.stringify({ workflow_runs: [{ updated_at }] }) }); assert.equal(f.ready(), ready);
  }
  for (const failure of [{ GH_RC: '1' }, { HISTORY: '{}' }, { HISTORY: '{"workflow_runs":{}}' }]) {
    assert.match(f.run(spacing, failure, false), /无法读取/); assert.equal(f.ready(), false);
  }
});

test('only HTTPS POST to the configured origin; logs allowlisted status and watermark, not raw JSON', { skip: noTools }, t => {
  const f = fixture(t);
  for (const status of ['published', 'pending', 'cleaning', 'idle', 'settling']) {
    const through = status === 'pending' ? 0 : 1735689600000;
    const log = f.run(post, { BODY: JSON.stringify({ status, through, private: marker }) });
    assert.deepEqual(JSON.parse(log), { status, through, through_utc: through ? '2025-01-01T00:00:00Z' : null });
    const args = f.args(); assert.equal(args.at(-1), 'https://blog.example.com/blog-stats/rollup');
    assert.equal(args[args.indexOf('--header') + 1], `Authorization: Bearer ${token}`);
    assert.equal(args[args.indexOf('--request') + 1], 'POST'); assert.equal(args[args.indexOf('--proto') + 1], '=https');
    assert.ok(!args.some(a => ['--location', '--location-trusted', '-L', '--retry', '--verbose', '-v'].includes(a)));
  }
  for (const invalid of [{ SITE_URL: 'http://blog.example.com' }, { SITE_URL: 'https://blog.example.com/path' }, { CRON_SECRET: '' }]) {
    f.run(post, invalid, false); assert.deepEqual(f.args(), []);
  }
  for (const code of ['301', '401', '503']) assert.match(f.run(post, { HTTP: code, BODY: marker }, false), new RegExp('HTTP ' + code));
  assert.match(f.run(post, { CURL_RC: '28' }, false), /未确认汇总结果/);
  for (const body of ['', '<html>error</html>', '{"status":"bad","through":2}', '{"status":"published","through":-1}']) {
    assert.match(f.run(post, { BODY: body }, false), /未收到预期/);
  }
});

test('mail drain remains a separate daily 00:05 Asia/Shanghai workflow with no repository permissions', () => {
  assert.equal(steps(mail).length, 1);
  assert.match(mail, /- cron: '5 16 \* \* \*'/);
  assert.match(mail, /^  workflow_dispatch:/m);
  assert.match(mail, /^permissions: \{\}\nconcurrency:\n  group: production-blog-email-drain\n  cancel-in-progress: false$/m);
  assert.doesNotMatch(mail, /^\s*(?:- )?uses:|^\s*(?:pull_request(?:_target)?|push):/m);
  assert.deepEqual([...mail.matchAll(/\$\{\{ secrets\.(\w+) \}\}/g)].map(x => x[1]).sort(), ['CRON_SECRET', 'SITE_URL']);
});

test('mail caller accepts the drain contract without publishing results or following redirects', { skip: noTools }, t => {
  const f = fixture(t);
  for (const drained of [0, 2]) {
    const log = f.run(drain, { BODY: JSON.stringify({ data: { drained, results: [marker] } }) });
    assert.deepEqual(JSON.parse(log), { drained });
    const args = f.args();
    assert.equal(args.at(-1), 'https://blog.example.com/api/cron/drain');
    assert.equal(args[args.indexOf('--request') + 1], 'POST');
    assert.equal(args[args.indexOf('--header') + 1], `Authorization: Bearer ${token}`);
    assert.equal(args[args.indexOf('--proto') + 1], '=https');
    assert.ok(!args.some(a => ['--location', '--location-trusted', '-L', '--retry', '--verbose', '-v'].includes(a)));
  }
  for (const invalid of [{ SITE_URL: 'http://blog.example.com' }, { CRON_SECRET: '' }]) {
    f.run(drain, invalid, false); assert.deepEqual(f.args(), []);
  }
  for (const code of ['302', '401', '503']) assert.match(f.run(drain, { HTTP: code, BODY: marker }, false), new RegExp('HTTP ' + code));
  f.run(drain, { CURL_RC: '28' }, false);
  for (const body of ['<html>error</html>', '{"data":{"drained":-1}}', '{}']) f.run(drain, { BODY: body }, false);
});
