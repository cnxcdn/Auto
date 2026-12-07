import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  accessSync, chmodSync, constants, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const shell = '/bin/sh';
const runStats = fileURLToPath(new URL('../run-stats.sh', import.meta.url));
const runBackup = fileURLToPath(new URL('../run-backup.sh', import.meta.url));
const taskLine = /^PANEL_TASK=check$/m;
const configLine = /^PANEL_CONFIG=\/etc\/auto-bt\/cron\.conf$/m;
const secretMarker = 'fixture-secret-sentinel';
const secret = String.raw`${secretMarker}-$NOT_EXPANDED#\"'=just-for-tests`;
const privateBody = 'private-response-sentinel';
const statsRoute = '/blog-stats/rollup';
const backupRoute = '/api/cron/backup';
const through = 1735689600000;
const statsBody = (status = 'published', value = through) => JSON.stringify({ status, through: value, private: privateBody });

function executable(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    try {
      const file = resolve(dir, name);
      accessSync(file, constants.X_OK);
      return realpathSync(file);
    } catch { /* Try the next entry. */ }
  }
}

const openssl = executable('openssl');
const python = executable('python3');
const skip = (process.platform === 'win32' || !openssl || !python) && 'requires a POSIX shell, OpenSSL, and Python 3';
const options = { skip, timeout: 30_000 };
const quote = value => `'${value.replaceAll("'", `'"'"'`)}'`;

function processResult(command, args, { cwd, env, input }) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, { cwd, env, detached: true });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // Kill only this invocation's group, including its shell/Python children.
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already finished. */ }
      }
    }, 7000);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('Timed out waiting for the local panel invocation'));
      else resolveResult({ code, signal, log: (stdout + stderr).trim() });
    });
    child.stdin.end(input);
  });
}

async function fixture(t) {
  const root = realpathSync(tmpdir());
  // Exercise both spaces and shell quoting in the panel config path.
  const prefix = "auto bt's panel-test-";
  const dir = mkdtempSync(join(root, prefix));
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolveClose => {
      server.close(resolveClose);
      server.closeAllConnections();
    });
    assert.equal(realpathSync(dir), dir);
    assert.equal(dirname(dir), root);
    assert.ok(basename(dir).startsWith(prefix));
    rmSync(dir, { recursive: true });
  });
  chmodSync(dir, 0o700);
  const config = join(dir, 'cron.conf'), state = join(dir, 'state');
  const cert = join(dir, 'cert.pem'), key = join(dir, 'key.pem'), opensslConfig = join(dir, 'openssl.conf');
  writeFileSync(opensslConfig, `[req]
prompt = no
distinguished_name = dn
x509_extensions = v3
[dn]
CN = BaoTa-Loopback-Test
[v3]
subjectAltName = IP:127.0.0.1
basicConstraints = critical,CA:TRUE
keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
`, { mode: 0o600 });
  const localEnv = { PATH: process.env.PATH, HOME: dir, LC_ALL: 'C' };
  const generated = spawnSync(openssl, [
    'req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-sha256', '-days', '1',
    '-config', opensslConfig, '-keyout', key, '-out', cert,
  ], { cwd: dir, env: localEnv, timeout: 10_000, encoding: 'utf8' });
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr);

  const requests = [];
  let connections = 0;
  let reply = {};
  server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
    req.resume();
    if (reply.disconnect) {
      req.socket.destroy();
      return;
    }
    const body = reply.body ?? statsBody();
    res.writeHead(reply.status ?? 200, {
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...reply.headers,
    });
    res.end(body);
  });
  server.on('connection', () => { connections++; });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const origin = `https://127.0.0.1:${server.address().port}`;
  const validConfig = `# Literal configuration, never shell source\nSITE_URL=${origin}/\nCRON_SECRET=${secret}\n`;
  const putConfig = (contents = validConfig) => writeFileSync(config, contents, { mode: 0o600 });
  putConfig();

  const sources = {
    stats: readFileSync(runStats, 'utf8'),
    backup: readFileSync(runBackup, 'utf8'),
  };
  for (const source of Object.values(sources)) {
    assert.match(source, taskLine);
    assert.match(source, configLine);
  }
  const holdLock = `import fcntl, subprocess, sys
with open(sys.argv[1], 'ab') as locked:
    fcntl.flock(locked, fcntl.LOCK_EX | fcntl.LOCK_NB)
    sys.exit(subprocess.call(sys.argv[2:]))`;
  const timestamp = join(state, 'stats.last');
  return {
    config, dir, state, origin, validConfig, putConfig, requests,
    connections: () => connections,
    respond: value => { reply = value; },
    ageStats(seconds = 66) {
      const ago = new Date(Date.now() - seconds * 1000);
      utimesSync(timestamp, ago, ago);
    },
    async run(task = 'check', {
      path = config, ok = true, trust = true, holdStatsLock = false, legacy = false, panelArgs = [], wrapper = false, script,
    } = {}) {
      const kind = script ?? (task === 'backup' ? 'backup' : 'stats');
      const source = sources[kind];
      const scriptPath = kind === 'backup' ? runBackup : runStats;
      let args = ['-s', '--', ...panelArgs];
      let input = source.replace(taskLine, `PANEL_TASK=${task}`).replace(configLine, () => `PANEL_CONFIG=${quote(path)}`);
      if (legacy) {
        args = [scriptPath, task, path];
        input = '';
      } else if (wrapper) {
        const jobFile = join(dir, 'bt-generated-job');
        // Model the mismatched quoted delimiter in the reported log, not a dependency on panel internals.
        const saved = input.trimEnd().replace(/<<('[A-Za-z_]\w*')/g, '<<"$1"');
        writeFileSync(jobFile, [
          '#!/bin/sh',
          'btpython() { printf "%s\\n" "[panel] log analyzer ran"; }',
          saved,
          'btpython /www/server/panel/script/log_task_analyzer.py /www/server/cron/123abc.log',
          'printf "★ Successful (argc=%s)\\n" "$#"', '',
        ].join('\n'), { mode: 0o700 });
        args = [jobFile, ...panelArgs];
        input = '';
      }
      const env = {
        ...localEnv, ...(trust ? { SSL_CERT_FILE: cert } : {}),
        SSL_CERT_DIR: join(dir, 'no-ca-directory'),
      };
      const result = await processResult(holdStatsLock ? python : shell,
        holdStatsLock ? ['-c', holdLock, join(state, 'stats.lock'), shell, ...args] : args,
        { cwd: dir, env, input });
      assert.ok(!result.log.includes(secretMarker) && !result.log.includes(privateBody), 'logs exposed a secret or raw response');
      assert.equal(result.signal, null, result.log);
      assert.equal(result.code === 0, ok, result.log);
      return result.log;
    },
  };
}

function summary(log) {
  const lines = log.split('\n').filter(line => line.includes('{'));
  assert.equal(lines.length, 1, log);
  return JSON.parse(lines[0].slice(lines[0].indexOf('{')));
}

function assertPost(f, before, route = statsRoute) {
  assert.deepEqual(f.requests.slice(before), [{ method: 'POST', path: route, authorization: `Bearer ${secret}` }]);
}

test('each panel script preflights on its own', options, async t => {
  const f = await fixture(t);
  assert.match(await f.run('check', { script: 'stats' }), /未调用生产接口/);
  assert.match(await f.run('check', { script: 'backup' }), /未调用生产接口/);
  assert.equal(f.connections(), 0);
});

test('pasting the default script into /bin/sh -s preflights without network access', options, async t => {
  const f = await fixture(t);
  chmodSync(f.config, 0o400);
  assert.match(await f.run(), /未调用生产接口/);
  assert.equal(f.connections(), 0);
  assert.equal(statSync(f.state).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(f.state), []);
});

test('a saved panel job runs its appended log analyzer as shell after a successful preflight', options, async t => {
  const f = await fixture(t);
  const log = await f.run('check', { wrapper: true });
  assert.match(log, /\[check\] 本地配置和运行环境检查通过；未调用生产接口。\n\[panel\] log analyzer ran\n★ Successful/);
  assert.equal(f.connections(), 0);
});

test('panel preflight ignores wrapper arguments, including help, task and config overrides', options, async t => {
  const f = await fixture(t);
  for (const wrapper of [false, true]) {
    for (const panelArgs of [['start'], ['--help'], ['stats', f.config], ['', 'meta', secretMarker]]) {
      const log = await f.run('check', { panelArgs, wrapper });
      assert.match(log, /\[check\] 本地配置和运行环境检查通过；未调用生产接口/);
      if (wrapper) assert.ok(log.includes(`★ Successful (argc=${panelArgs.length})`));
    }
  }
  assert.equal(f.connections(), 0);
  assert.deepEqual(readdirSync(f.state), []);
});

test('panel stats uses the configured task and ignores a conflicting check argument', options, async t => {
  const f = await fixture(t);
  const log = await f.run('stats', { wrapper: true, panelArgs: ['check', '/not-the-panel-config'] });
  assert.equal(summary(log).status, 'published');
  assertPost(f, 0);
});

test('failed preflight aborts the pasted shell before an unconditional success footer', options, async t => {
  const f = await fixture(t);
  const log = await f.run('check', { wrapper: true, panelArgs: ['start'], path: join(f.dir, 'missing', 'cron.conf'), ok: false });
  assert.match(log, /\[check\] 错误：配置目录不存在/);
  assert.doesNotMatch(log, /log analyzer ran|Successful|检查通过/);
  assert.match(await f.run('wrong', { wrapper: true, ok: false }), /错误：.*PANEL_TASK/);
  assert.equal(f.connections(), 0);
});

test('panel stats sends one authenticated HTTPS POST per run and emits only its summary', options, async t => {
  const f = await fixture(t);
  for (const status of ['published', 'pending', 'cleaning', 'settling', 'idle']) {
    const value = status === 'pending' ? 0 : through + 999;
    f.respond({ body: statsBody(status, value) });
    const before = f.requests.length;
    assert.deepEqual(summary(await f.run('stats')), {
      status, through: value, through_utc: value ? '2025-01-01T00:00:00Z' : null,
    });
    assertPost(f, before);
    f.ageStats();
  }
  assert.deepEqual(readdirSync(f.state).sort(), ['stats.last', 'stats.lock']);
});

test('legacy file arguments still support offline preflight and authenticated stats', options, async t => {
  const f = await fixture(t);
  assert.match(await f.run('check', { legacy: true }), /未调用生产接口/);
  assert.equal(f.connections(), 0);
  assert.deepEqual(summary(await f.run('stats', { legacy: true })), {
    status: 'published', through, through_utc: '2025-01-01T00:00:00Z',
  });
  assertPost(f, 0);
});

test('redirects and HTTP errors report status without following or retrying', options, async t => {
  const f = await fixture(t);
  const raw = JSON.stringify({ detail: privateBody, authorization: secret });
  for (const status of [302, 401, 503]) {
    f.respond({ status, body: raw, headers: { Location: `${f.origin}/must-not-follow` } });
    const before = f.requests.length;
    assert.match(await f.run('stats', { ok: false }), new RegExp(`HTTP\\s+${status}\\b`));
    assertPost(f, before);
    f.ageStats();
  }
});

test('malformed bodies and invalid stats schemas fail without logging the response', options, async t => {
  const f = await fixture(t);
  for (const body of [
    `<html>${privateBody}</html>`,
    statsBody('unknown', 0),
    ...['0', true, -1, 0.5, 10_000_000_000_000].map(value => statsBody('published', value)),
  ]) {
    f.respond({ body });
    const before = f.requests.length;
    assert.match(await f.run('stats', { ok: false }), /JSON/);
    assertPost(f, before);
    f.ageStats();
  }
});

test('a truncated stats response fails even if its received bytes form valid JSON', options, async t => {
  const f = await fixture(t);
  const body = statsBody();
  f.respond({ body, headers: { 'Content-Length': Buffer.byteLength(body) + 10, Connection: 'close' } });
  await f.run('stats', { ok: false });
  assertPost(f, 0);
});

test('the stats client refuses an untrusted TLS certificate before sending an HTTP request', options, async t => {
  const f = await fixture(t);
  assert.match(await f.run('stats', { trust: false, ok: false }), /TLS/);
  assert.equal(f.connections(), 1);
  assert.deepEqual(f.requests, []);
});

test('the real stats lock skips a contending invocation and permits another after release', options, async t => {
  const f = await fixture(t);
  await f.run();
  assert.match(await f.run('stats', { holdStatsLock: true }), /上一轮仍在运行/);
  assert.equal(f.connections(), 0);
  await f.run('stats');
  assertPost(f, 0);
});

test('stats does not retry a dropped connection and enforces the 65-second cooldown', options, async t => {
  const f = await fixture(t);
  f.respond({ disconnect: true });
  assert.match(await f.run('stats', { ok: false }), /无法确认生产接口结果/);
  assertPost(f, 0);
  assert.equal(f.connections(), 1);
  f.respond({ body: statsBody() });
  f.ageStats(60);
  assert.match(await f.run('stats'), /不足 65 秒/);
  assert.equal(f.connections(), 1);
  f.ageStats();
  assert.deepEqual(summary(await f.run('stats')), { status: 'published', through, through_utc: '2025-01-01T00:00:00Z' });
  assertPost(f, 1);
});


test('panel backup posts once and emits only its summary', options, async t => {
  const f = await fixture(t);
  f.respond({
    body: JSON.stringify({
      data: { status: 'ok', key: 'blog/backup/edge-blog-backup-20261207030000.json', bytes: 12345,
        records: { settings: 3, content: 42 }, deleted: 1, deleteFailed: 0, private: privateBody },
    }),
  });
  const before = f.requests.length;
  const log = await f.run('backup');
  assert.match(log, /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00\] \[backup\]/, 'panel logs use Beijing time');
  assert.deepEqual(summary(log), {
    status: 'ok', bytes: 12345, settings: 3, content: 42, deleted: 1, delete_failed: 0,
  });
  assertPost(f, before, backupRoute);
  assert.deepEqual(readdirSync(f.state), ['backup.lock']);
});

test('backup no longer treats a skipped result as success and fails when COS is not configured', options, async t => {
  const f = await fixture(t);
  f.respond({ body: JSON.stringify({ data: { status: 'skipped', reason: 'already_backed_up' } }) });
  assert.match(await f.run('backup', { ok: false }), /未收到预期的备份 JSON/);
  const before = f.requests.length;
  f.respond({ body: JSON.stringify({ data: { status: 'skipped', reason: 'cos_not_configured' } }) });
  assert.match(await f.run('backup', { ok: false }), /COS 未配置/);
  assertPost(f, before, backupRoute);
});

test('backup rejects malformed summaries and maps HTTP errors', options, async t => {
  const f = await fixture(t);
  for (const body of [
    `<html>${privateBody}</html>`,
    '{}',
    JSON.stringify({ data: { status: 'ok', bytes: -1, records: { settings: 0, content: 0 }, deleted: 0, deleteFailed: 0 } }),
  ]) {
    f.respond({ body });
    assert.match(await f.run('backup', { ok: false }), /备份|JSON/);
  }
  f.respond({ status: 401, body: JSON.stringify({ detail: privateBody }) });
  assert.match(await f.run('backup', { ok: false }), /HTTP\s+401/);
  assert.ok(f.requests.every(request => request.path === backupRoute), 'backup must only call its own route');
});

test('missing, insecure, or invalid configs fail before opening a connection', options, async t => {
  const f = await fixture(t);
  assert.match(await f.run('check', { path: join(f.dir, 'missing.conf'), ok: false }), /配置文件不存在/);
  const link = join(f.dir, 'linked.conf');
  symlinkSync(f.config, link);
  assert.match(await f.run('check', { path: link, ok: false }), /配置文件是符号链接/);
  chmodSync(f.config, 0o644);
  assert.match(await f.run('check', { ok: false }), /配置文件权限为 0644，应为 0600 或 0400/);
  chmodSync(f.config, 0o600);
  chmodSync(f.dir, 0o755);
  assert.match(await f.run('check', { ok: false }), /配置目录权限为 0755，应为 0700/);
  chmodSync(f.dir, 0o700);
  for (const config of [
    f.validConfig.replace('https:', 'http:'),
    f.validConfig.replace(`${f.origin}/`, `${f.origin}/path`),
    f.validConfig.replace(secret, 'REPLACE_ME'),
    f.validConfig.replace(secret, `${secret}\t`),
    f.validConfig.replaceAll('\n', '\r\n'),
    `${f.validConfig}SITE_URL=${f.origin}\n`,
  ]) {
    f.putConfig(config);
    await f.run('stats', { ok: false });
  }
  assert.equal(f.connections(), 0);
});
