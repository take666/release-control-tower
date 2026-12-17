// End-to-end check of tools/release_dashboard.cjs against a throwaway fixture project (no .git).
// Starts the real dashboard, checks auth/Host/Origin rules, the allowed commands, the ADMIN_KEY handling and the job log.
// No network to live servers: fetch is mocked for ops-check, and publish/stop are refused before any request (no full build recorded).
// Usage: node e2e/release_dashboard_e2e.cjs
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const REPO = path.join(__dirname, '..');
const SBX = path.join(os.tmpdir(), 'dash_sbx_' + Date.now());
const results = [];
const check = (c, m, extra) => { results.push([!!c, m]); console.log((c ? 'PASS ' : 'FAIL ') + m + (c || extra === undefined ? '' : '  -> ' + String(extra).slice(0, 300))); };
const KEY = 'secret-key-' + Date.now();

function request(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = { ...headers };
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: h }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* not json */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // ---- standalone fixture sandbox (no external app assets or .git needed)
  fs.mkdirSync(path.join(SBX, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(SBX, 'dist', 'index.html'), '<!doctype html><html><body>Hello App</body></html>\n', 'utf8');
  fs.writeFileSync(path.join(SBX, 'dist', 'app.js'), 'console.log("app");\n', 'utf8');

  fs.mkdirSync(path.join(SBX, 'tools'), { recursive: true });
  for (const f of ['release.cjs', 'release_dashboard.cjs', 'release_dashboard.html']) {
    fs.copyFileSync(path.join(REPO, 'tools', f), path.join(SBX, 'tools', f));
  }

  fs.mkdirSync(path.join(SBX, 'release'), { recursive: true });
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'release', 'release.config.example.json'), 'utf8'));
  cfg.opsCheck = { sheetId: 'mock-sheet', tables: [{ tab: 'translations', localCsv: 'translations.csv' }] };
  fs.writeFileSync(path.join(SBX, 'release', 'release.config.json'), JSON.stringify(cfg, null, 2));

  fs.writeFileSync(path.join(SBX, 'capacitor.config.json'), JSON.stringify({
    appId: cfg.packageId,
    appName: cfg.appTitle,
    webDir: cfg.deploy.webDir
  }, null, 2));
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(SBX, 'package.json'));

  const sheetCsv = 'key,ko,en,ja,zh-s,zh-t\nold,"line one\nline two",old,,,\n';
  const old = { key: 'old', ko: 'line one\nline two', en: 'old' };
  const added = { key: 'new', ko: 'new', en: 'new' };
  const fixture = (rows) => fs.writeFileSync(path.join(SBX, 'mock-content.json'), JSON.stringify({ version: 3, tables: { translations: rows } }));
  fs.writeFileSync(path.join(SBX, 'translations.csv'), sheetCsv + 'new,new,new,,,\n');
  fs.writeFileSync(path.join(SBX, 'mock-sheet.csv'), sheetCsv);
  fixture([old, added]);
  fs.writeFileSync(path.join(SBX, 'mock-fetch.cjs'), `const fs = require('node:fs');
global.fetch = async (input) => {
  const url = new URL(input);
  if (url.hostname === 'docs.google.com') return new Response(fs.readFileSync('mock-sheet.csv'));
  if (url.pathname === '/api/content') return new Response(fs.readFileSync('mock-content.json'));
  throw new Error('Unexpected network request: ' + url.href);
};`);

  // ---- start the dashboard
  const child = spawn(process.execPath, ['--require', path.join(SBX, 'mock-fetch.cjs'), path.join(SBX, 'tools', 'release_dashboard.cjs'), '--port', '0', '--no-open'], { cwd: SBX, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString('utf8'); });
  child.stderr.on('data', (d) => { out += d.toString('utf8'); });
  let url = null;
  for (let i = 0; i < 100 && !url; i++) {
    await sleep(100);
    const m = /주소: (http:\/\/127\.0\.0\.1:(\d+)\/\?t=([0-9a-f]+))/.exec(out);
    if (m) url = { full: m[1], port: Number(m[2]), token: m[3] };
  }
  check(!!url, 'dashboard starts on 127.0.0.1 with a token URL', out);
  if (!url) { child.kill(); process.exit(1); }
  const H = { 'x-release-token': url.token };
  const P = url.port;

  // ---- page access
  let r = await request(P, 'GET', '/');
  check(r.status === 401, 'the page needs the token in the URL', r.status);
  r = await request(P, 'GET', `/?t=${url.token}`);
  check(r.status === 200 && /릴리스 컨트롤 타워/.test(r.text) && /x-release-token/.test(r.text), 'the page loads with the token');
  check(r.status === 200 && ['en', 'ko', 'ja', 'zh-CN', 'zh-TW'].every((l) => r.text.includes(`value="${l}"`)), 'the dashboard includes 5-language selector (EN/KO/JA/zh-CN/zh-TW)');
  r = await request(P, 'GET', `/?t=${url.token}`, { headers: { host: 'evil.example.com' } });
  check(r.status === 403, 'a foreign Host header is refused', r.status);
  r = await request(P, 'GET', `/?t=${url.token}`, { headers: { origin: 'http://evil.example.com' } });
  check(r.status === 403, 'a foreign Origin header is refused', r.status);
  r = await request(P, 'GET', `/?t=${url.token}`, { headers: { origin: `http://127.0.0.1:${P}` } });
  check(r.status === 200, 'our own Origin is accepted');

  // ---- API auth
  r = await request(P, 'GET', '/api/status');
  check(r.status === 401, 'the API needs the token header', r.status);
  r = await request(P, 'GET', '/api/status', { headers: { 'x-release-token': 'wrong' } });
  check(r.status === 401, 'a wrong token is refused', r.status);
  r = await request(P, 'GET', '/api/status', { headers: { ...H, host: 'evil.example.com' } });
  check(r.status === 403, 'the API also checks Host', r.status);

  // ---- status
  r = await request(P, 'GET', '/api/status', { headers: H });
  check(r.status === 200 && r.json && r.json.ok === true && r.json.data && r.json.data.current === null, 'status reads the tool state (no full build yet)', r.text);
  check(r.json && /풀빌드 기록이 없습니다/.test(r.json.data.reason), 'status explains why patching is not possible yet', r.text);
  check(r.json && r.json.data.platform && /^\d+\.\d+\.\d+$/.test(r.json.data.platform.versionName), 'status includes the code version');

  r = await request(P, 'GET', '/api/ops-check', { headers: H });
  let tr = r.json?.tables?.[0];
  check(tr?.sheetRows === 1 && tr?.localRows === 2 && tr?.missingInSheet === 1 && tr?.sheetLiveDiff === 0, 'multiline translations count as one record and match the live values', r.text);
  check(tr?.sheetOnly && r.json?.warnings.length === 0 && r.json?.notices.length === 1, 'a missing sheet row already live is shown as a sheet-only notice', r.text);
  fixture([old]);
  r = await request(P, 'GET', '/api/ops-check', { headers: H });
  tr = r.json?.tables?.[0];
  check(tr?.syncPending && tr.missingInLive === 1 && tr.missingKeys.join() === 'new'
    && r.json?.warnings.length === 0 && r.json?.notices.some((n) => n.includes('동기화 대기')),
  'a local addition missing from both sheet and live is listed as pending sync', r.text);
  fs.writeFileSync(path.join(SBX, 'mock-sheet.csv'), sheetCsv + 'new,new,new,,,\n');
  r = await request(P, 'GET', '/api/ops-check', { headers: H });
  tr = r.json?.tables?.[0];
  check(tr?.ok && tr.publishPending && tr.sheetLiveDiff === 1 && r.json?.warnings.length === 0,
    'a local addition synced to the sheet is listed as pending live publication', r.text);
  fixture([old, added]);
  r = await request(P, 'GET', '/api/ops-check', { headers: H });
  check(r.json?.tables?.[0]?.ok && r.json?.warnings.length === 0 && r.json?.notices.length === 0,
    'a fully synced addition clears the sync status', r.text);
  fixture([{ ...old, en: 'old live wording' }, added]);
  r = await request(P, 'GET', '/api/ops-check', { headers: H });
  check(r.json?.tables?.[0]?.sheetLiveDiff === 1 && r.json?.warnings.some((w) => w.includes('라이브 게시본')), 'different live translation values remain visible as a warning', r.text);

  // ---- allowed commands and input checks
  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'full', versionName: '1.0.6; rm -rf /', versionCode: 106 } });
  check(r.status === 400, 'a versionName with shell characters is refused', r.status);
  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'full', versionName: '1.0.6', versionCode: 0 } });
  check(r.status === 400, 'a versionCode of 0 is refused', r.status);
  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'shell', command: 'whoami' } });
  check(r.status === 400, 'an unknown command is refused', r.status);
  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'publish' } });
  check(r.status === 400 && /관리자 키/.test(r.text), 'publish without an admin key is refused', r.text);
  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'rollback', target: '1; del' } });
  check(r.status === 400, 'a rollback target that is not base or a number is refused', r.status);
  r = await request(P, 'POST', '/api/cancel', { headers: H, body: {} });
  check(r.status === 409, 'cancel with no running job says so', r.status);

  // ---- a run: patch without a full build fails cleanly and the log says why
  async function waitJob(maxMs = 120000) {
    const t0 = Date.now();
    let v = null;
    while (Date.now() - t0 < maxMs) {
      const q = await request(P, 'GET', '/api/job?since=0', { headers: H });
      v = q.json;
      if (v && v.job && v.job.status !== 'running') return v;
      await sleep(400);
    }
    return v;
  }
  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'patch' } });
  check(r.status === 200 && r.json.ok, 'patch starts as a job', r.text);
  let v = await waitJob();
  check(v && v.job && v.job.name === 'patch' && v.job.status === 'fail', 'patch without a full build ends as failed', JSON.stringify(v && v.job));
  check(v && v.lines.some((l) => /풀빌드가 없습니다/.test(l)), 'the log explains that a full build is needed', (v && v.lines.join(' | ')));

  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'verify-patch' } });
  check(r.status === 200 && r.json.ok, 'OTA verification can start without an admin key', r.text);
  v = await waitJob();
  check(v && v.job && v.job.name === 'verify-patch' && v.job.status === 'fail' && v.lines.some((l) => /풀빌드가 없습니다/.test(l)), 'OTA verification reports a missing full build without contacting the server', (v && v.lines.join(' | ')));

  // ---- publish with a key: the key must never appear in the job output
  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'publish', adminKey: KEY } });
  check(r.status === 400, 'publish requires an explicit version target');
  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'stop', targetCode: -1, expectedPatch: 0, adminKey: KEY } });
  check(r.status === 400, 'stop rejects an invalid target');
  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'publish', adminKey: KEY, targetCode: 7, expectedPatch: 0 } });
  check(r.status === 200, 'publish with a key starts (and fails, since nothing is built)', r.text);
  v = await waitJob();
  check(v && v.job && v.job.status === 'fail', 'publish without a built full build fails before any request', JSON.stringify(v && v.job));
  check(v && !v.lines.some((l) => l.includes(KEY)), 'the admin key never appears in the job log');
  r = await request(P, 'GET', '/api/job?since=0', { headers: H });
  check(!r.text.includes(KEY), 'the admin key is not echoed by the API either');

  // ---- rollback to base without a build fails cleanly
  r = await request(P, 'POST', '/api/run', { headers: H, body: { cmd: 'rollback', target: 'base' } });
  v = await waitJob();
  check(r.status === 200 && v.job.status === 'fail' && v.lines.some((l) => /풀빌드가 없습니다/.test(l)), 'rollback without a build fails cleanly', JSON.stringify(v && v.job));

  const batch = { cmd: 'patch', targetCode: 6, expectedPatch: 9, additionalTargets: [{ targetCode: 7, expectedPatch: 1 }] };
  for (const bad of [{ ...batch, cmd: 'publish', adminKey: KEY }, { ...batch, additionalTargets: [{ targetCode: 6, expectedPatch: 9 }] }]) {
    r = await request(P, 'POST', '/api/run', { headers: H, body: bad });
    check(r.status === 400, 'batch is restricted to distinct patch creation targets', r.status);
  }
  // Simulate the CLI in this disposable dashboard copy, without any release writes.
  fs.writeFileSync(path.join(SBX, 'tools', 'release.cjs'), 'process.exitCode = Number(process.argv.includes("99"));');
  for (const expectedPatch of [9, 99]) {
    r = await request(P, 'POST', '/api/run', { headers: H, body: { ...batch, expectedPatch } });
    v = await waitJob();
    const calls = v.lines.filter((l) => l.startsWith('$ release patch'));
    check(r.status === 200 && calls[0]?.includes('--target-code 6') && (expectedPatch === 9
      ? v.job.status === 'ok' && calls.length === 2 && calls[1].includes('--target-code 7 --expected-patch 1')
      : v.job.status === 'fail' && calls.length === 1), 'batch runs sequentially and stops on failure', calls);
  }

  // ---- the key is not stored anywhere in the sandbox
  const leaked = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { if (!/node_modules/.test(f)) walk(f); } else if (/\.(json|txt|log|cjs)$/.test(e.name)) { if (fs.readFileSync(f, 'utf8').includes(KEY)) leaked.push(f); } } };
  walk(path.join(SBX, 'release'));
  check(leaked.length === 0, 'the admin key is not written to release/ files', leaked.join(','));

  child.kill();
  await sleep(300);
  const bad = results.filter(([c]) => !c).length;
  console.log(bad ? `\n${bad} FAILED` : `\nALL ${results.length} PASSED`);
  try { fs.rmSync(SBX, { recursive: true, force: true }); } catch (e) { console.log('sandbox left at ' + SBX); }
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
