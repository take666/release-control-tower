// Release Control Tower (localhost only). Runs allowlisted tools/release.cjs commands and streams live logs.
// Usage: node tools/release_dashboard.cjs  (or double-click release-tower.bat / npm start)
//
// Security
// - Listens on 127.0.0.1 only; unreachable from other machines.
// - Generates a random per-session token required for both the UI and API endpoints.
// - Validates Host and Origin headers to block cross-origin / DNS rebinding attacks.
// - Admin key is never written to disk or logs; it is passed only in child process memory during publish/stop.
// - Executes only allowlisted tools/release.cjs subcommands without invoking a shell.
//
// Architecture: All release logic lives in tools/release.cjs; this server is a thin local UI wrapper.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\r' || ch === '\n') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  row.push(cell); rows.push(row);
  return rows;
}

const ROOT = path.join(__dirname, '..');
const RELEASE = path.join(ROOT, 'tools', 'release.cjs');
const PAGE_FILE = path.join(__dirname, 'release_dashboard.html');
const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const PORT = portIdx >= 0 ? Number(args[portIdx + 1]) || 0 : 0;
const NO_OPEN = args.includes('--no-open');
const TOKEN = crypto.randomBytes(24).toString('hex');

let job = null; // { id, name, status: running|ok|fail|cancelled, lines, startedAt, endedAt, code, child, cancelled }
let jobSeq = 0;

class BadRequest extends Error { constructor(msg) { super(msg); this.status = 400; } }
const bad = (msg) => new BadRequest(msg);

function readConfig() {
  const cfgPath = path.join(ROOT, 'release', 'release.config.json');
  return fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
}

function send(res, status, type, body) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(obj));
const text = (res, status, msg) => send(res, status, 'text/plain; charset=utf-8', msg);

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 16 * 1024) { reject(bad('요청이 너무 큽니다')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(bad('요청 형식이 잘못되었습니다')); }
    });
    req.on('error', reject);
  });
}

function hostOk(req, port) {
  const h = String(req.headers.host || '');
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}
function originOk(req, port) {
  const o = req.headers.origin;
  if (!o) return true;
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;
}
function tokenOk(given) {
  const a = Buffer.from(String(given || ''), 'utf8');
  const b = Buffer.from(TOKEN, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Allowlisted command builder. Inputs are validated before being passed as argv (no shell).
function commandFor(cmd, body) {
  if (cmd === 'git-push') {
    const msg = String(body.message || '').replace(/[\r\n"]/g, ' ').trim().slice(0, 160);
    return { args: ['git-push', ...(msg ? ['--msg', msg] : []), '--yes'] };
  }
  if (cmd === 'deploy-test') return { args: ['deploy-test', '--yes'] };
  if (cmd === 'deploy-live') return { args: ['deploy-live', '--yes'] };
  if (cmd === 'test-apk') {
    const out = String(body.outputDir || '').replace(/[\r\n"]/g, '').trim();
    return { args: ['test-apk', ...(out ? ['--out', out] : []), '--yes'] };
  }
  if (cmd === 'record-store') {
    if (!Number.isSafeInteger(body.versionCode) || body.versionCode < 1 || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(body.builtAt)) throw bad('출시할 빌드 기록을 확인하세요.');
    return { args: ['record-store', '--code', String(body.versionCode), '--built-at', body.builtAt, '--yes'] };
  }
  if (cmd === 'full') {
    const v = String(body.versionName || '');
    const c = Number(body.versionCode);
    if (!/^\d+\.\d+\.\d+$/.test(v)) throw bad('versionName은 1.2.3 형식이어야 합니다');
    if (!Number.isInteger(c) || c < 1) throw bad('versionCode는 1 이상의 정수여야 합니다');
    const out = String(body.outputDir || '').replace(/[\r\n"]/g, '').trim();
    return { args: ['full', '--version', v, '--code', String(c), ...(out ? ['--out', out] : []), '--yes'] };
  }
  if (cmd === 'patch') {
    const out = String(body.outputDir || '').replace(/[\r\n"]/g, '').trim();
    return { args: ['patch', ...(out ? ['--out', out] : []), '--yes'] };
  }
  if (cmd === 'verify-patch') return { args: ['verify-patch'] };
  if (cmd === 'publish' || cmd === 'stop') {
    const key = String(body.adminKey || '');
    if (!key) throw bad('관리자 키를 입력하세요');
    const cfg = readConfig();
    const envName = String(cfg.adminKeyEnv || 'RELEASE_ADMIN_KEY').trim() || 'RELEASE_ADMIN_KEY';
    return { args: [cmd, '--yes'], env: { [envName]: key, RELEASE_ADMIN_KEY: key } };
  }
  if (cmd === 'rollback') {
    const t = String(body.target || '');
    if (!(t === 'base' || /^\d+$/.test(t))) throw bad('되돌릴 대상은 base 또는 패치 번호여야 합니다');
    return { args: ['rollback', t, '--yes'] };
  }
  throw bad('알 수 없는 명령입니다');
}

function addLines(j, chunk) {
  for (const line of String(chunk).split(/\r?\n/)) if (line !== '') j.lines.push(line);
}

function startJob(body, res) {
  if (job && job.status === 'running') return json(res, 409, { ok: false, error: '이미 실행 중인 작업이 있습니다.' });
  const spec = commandFor(String(body.cmd || ''), body);
  const ota = ['patch', 'verify-patch', 'publish', 'stop', 'rollback'].includes(body.cmd);
  if (ota && (body.targetCode !== undefined || body.cmd === 'publish' || body.cmd === 'stop')) {
    if (!Number.isSafeInteger(body.targetCode) || body.targetCode < 1 ||
        !Number.isSafeInteger(body.expectedPatch) || body.expectedPatch < 0) throw bad('OTA 대상과 패치 번호를 확인하세요. 대시보드를 새로고침하세요.');
    spec.args.push('--target-code', String(body.targetCode), '--expected-patch', String(body.expectedPatch));
  }
  const queue = [];
  if (body.additionalTargets !== undefined) {
    if (body.cmd !== 'patch' || !body.targetCode || !Array.isArray(body.additionalTargets))
      throw bad('추가 대상은 패치 생성에만 사용할 수 있습니다.');
    const seen = new Set([body.targetCode]);
    for (const item of body.additionalTargets) {
      if (!Number.isSafeInteger(item?.targetCode) || item.targetCode < 1 || seen.has(item.targetCode) ||
          !Number.isSafeInteger(item.expectedPatch) || item.expectedPatch < 0) throw bad('추가 대상과 패치 번호를 확인하세요.');
      seen.add(item.targetCode);
      const next = commandFor('patch', body);
      next.args.push('--target-code', String(item.targetCode), '--expected-patch', String(item.expectedPatch));
      queue.push(next);
    }
  }
  const j = { id: ++jobSeq, name: body.cmd, targetCode: ota ? body.targetCode : undefined, status: 'running', lines: [], startedAt: new Date().toISOString(), endedAt: null, code: null, child: null, cancelled: false };
  job = j;
  function execute(spec) {
    addLines(j, `$ release ${spec.args.join(' ').replace(/ --yes$/, '')}`);
    const env = { ...process.env, ...(spec.env || {}) };
    const child = spawn(process.execPath, [RELEASE, ...spec.args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    j.child = child;
    child.stdout.on('data', (d) => addLines(j, d.toString('utf8')));
    child.stderr.on('data', (d) => addLines(j, d.toString('utf8')));
    child.on('error', (e) => { addLines(j, `실행 실패: ${e.message}`); j.status = 'fail'; j.child = null; });
    child.on('close', (code) => {
      if (!j.cancelled && code === 0 && queue.length) return execute(queue.shift());
      j.code = code;
      j.endedAt = new Date().toISOString();
      j.status = j.cancelled ? 'cancelled' : (code === 0 ? 'ok' : 'fail');
      j.child = null;
    });
  }
  execute(spec);
  json(res, 200, { ok: true, id: j.id });
}

function cancelJob(res) {
  if (!job || job.status !== 'running' || !job.child) return json(res, 409, { ok: false, error: '취소할 작업이 없습니다.' });
  job.cancelled = true;
  const pid = job.child.pid;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-pid, 'SIGTERM'); } catch (e) { try { process.kill(pid, 'SIGTERM'); } catch (e2) { /* already gone */ } } }
  addLines(job, '취소 요청: 실행 중인 프로세스를 멈췄습니다.');
  json(res, 200, { ok: true });
}

function statusFromTool(code) {
  if (code !== null && !/^[1-9]\d*$/.test(code)) throw bad('OTA 대상 번호를 확인하세요.');
  const r = spawnSync(process.execPath, [RELEASE, 'status', '--json', ...(code === null ? [] : ['--target-code', code])], { cwd: ROOT, encoding: 'utf8', env: process.env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return { ok: false, error: String(r.stderr || r.stdout || '상태를 읽지 못했습니다').trim().slice(0, 2000) };
  try { return { ok: true, data: JSON.parse(r.stdout) }; } catch (e) { return { ok: false, error: '상태 응답을 읽지 못했습니다' }; }
}

function jobView(since) {
  if (!job) return { ok: true, job: null, lines: [], total: 0 };
  const from = Math.max(0, Number(since) || 0);
  return {
    ok: true,
    job: { id: job.id, name: job.name, targetCode: job.targetCode, status: job.status, startedAt: job.startedAt, endedAt: job.endedAt, code: job.code },
    lines: job.lines.slice(from),
    total: job.lines.length
  };
}

function parseOpsCsv(text) {
  const [headers = [], ...records] = parseCsv(String(text || '').replace(/^\uFEFF/, ''));
  const rows = records.filter((row) => row.some((value) => value.trim()));
  const byKey = new Map(rows.filter((row) => row[0].trim()).map((row) => [row[0].trim(),
    Object.fromEntries(headers.map((column, i) => [column.trim(), row[i] ?? '']))]));
  return { rows: rows.length, byKey };
}

function sameTranslation(expected, actual) {
  if (!actual) return false;
  const normalize = (value) => String(value ?? '').replace(/\r\n/g, '\n');
  return ['ko', 'en', 'ja', 'zh-s', 'zh-t'].every((column) =>
    normalize(expected[column]) === normalize(actual[column] ?? (column === 'zh-s' ? actual.zh : '')));
}

async function fetchWithTimeout(url, opts = {}, ms = 8000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

async function runOpsCheck() {
  const cfg = readConfig();
  const oc = cfg.opsCheck || {};
  const warnings = [];
  const notices = [];

  const configuredTables = oc.sheetId && Array.isArray(oc.tables) ? oc.tables : [];
  const sheetChecks = Promise.all(configuredTables.map(async (t) => {
    const localPath = path.join(ROOT, t.localCsv);
    const local = parseOpsCsv(fs.existsSync(localPath) ? fs.readFileSync(localPath, 'utf8') : '');
    const url = `https://docs.google.com/spreadsheets/d/${oc.sheetId}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(t.tab)}`;
    try {
      const res = await fetchWithTimeout(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { tab: t.tab, local, sheet: parseOpsCsv(await res.text()) };
    } catch (e) {
      return { tab: t.tab, local, error: e.message };
    }
  }));

  const checkServerContent = async (label, base) => {
    if (!base) return null;
    try {
      const res = await fetchWithTimeout(`${base.replace(/\/+$/, '')}/api/content?have=-1`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      const tr = j.tables?.translations;
      const rows = Array.isArray(tr) ? tr.map((row) => [row.key, row]) : Object.entries(tr || {});
      return { status: { ok: true, url: base, version: j.version || 0, translations: rows.length }, byKey: new Map(rows) };
    } catch (e) {
      warnings.push(`${label === 'live' ? '라이브' : '테스트'} 서버 /api/content 조회 실패: ${e.message}`);
      return { status: { ok: false, url: base, error: e.message } };
    }
  };

  const [testSrv, liveSrv, sheets] = await Promise.all([
    checkServerContent('test', cfg.testApiBase),
    checkServerContent('live', cfg.apiBase),
    sheetChecks,
  ]);
  const tables = sheets.map(({ tab, local, sheet, error }) => {
    if (error) {
      warnings.push(`시트 '${tab}' 조회 실패: ${error}`);
      return { tab, localRows: local.rows, sheetRows: null, ok: false, error };
    }
    const missing = [...local.byKey.keys()].filter((key) => !sheet.byKey.has(key));
    const extra = [...sheet.byKey.keys()].filter((key) => !local.byKey.has(key));
    const ok = !missing.length && !extra.length && sheet.rows === local.rows;
    const live = tab === 'translations' && liveSrv?.status?.version > 0 ? liveSrv.byKey : null;
    const differentOnLive = live ? [...sheet.byKey].filter(([key, row]) => !sameTranslation(row, live.get(key))) : [];
    const sheetLiveDiff = live ? differentOnLive.length : null;
    const missingAlreadyLive = live ? missing.filter((key) => sameTranslation(local.byKey.get(key), live.get(key))).length : 0;
    const missingInLive = live ? missing.filter((key) => !live.has(key)).length : null;
    const additionsOnly = missing.length > 0 && !extra.length && local.rows - sheet.rows === missing.length;
    const confirmedAdditions = additionsOnly && sheetLiveDiff === 0 && missingAlreadyLive + missingInLive === missing.length;
    const sheetOnly = confirmedAdditions && missingInLive === 0;
    const syncPending = confirmedAdditions && missingInLive > 0;
    const publishPending = ok && differentOnLive.length > 0
      && differentOnLive.every(([key, row]) => !live.has(key) && sameTranslation(local.byKey.get(key), row));
    if (sheetOnly) {
      notices.push(`번역 ${missing.length}건 마스터 시트 반영 대기 · 라이브 적용 완료`);
    } else if (syncPending) {
      notices.push(`로컬에 추가된 번역 ${missing.length}건 동기화 대기`);
    } else if (publishPending) {
      notices.push(`마스터 시트에 추가된 번역 ${sheetLiveDiff}건 라이브 적용 대기`);
    } else if (!ok) {
      warnings.push(`시트 '${tab}' 불일치 (시트 ${sheet.rows}행 / 로컬 ${local.rows}행, 시트 누락 ${missing.length}건, 시트에만 ${extra.length}건)`);
    }
    if (sheetLiveDiff > 0 && !publishPending) warnings.push(`시트 '${tab}'와 라이브 게시본의 번역이 다른 행 ${sheetLiveDiff}건`);
    return { tab, localRows: local.rows, sheetRows: sheet.rows, missingInSheet: missing.length, extraInSheet: extra.length,
      missingKeys: missing, missingInLive, ok, sheetOnly, syncPending, publishPending, sheetLiveDiff, missingAlreadyLive };
  });

  const internalDocs = [];
  if (cfg.apiBase && Array.isArray(oc.internalDocPaths)) {
    const liveBase = cfg.apiBase.replace(/\/+$/, '');
    // Pages can return the SPA shell with HTTP 200 for a path that has no file.
    const appShell = fetchWithTimeout(`${liveBase}/`).then(async (res) =>
      res.status === 200 && /^text\/html\b/i.test(res.headers.get('content-type') || '') ? await res.text() : null
    ).catch(() => null);
    await Promise.all(oc.internalDocPaths.map(async (p) => {
      try {
        const res = await fetchWithTimeout(`${liveBase}/${p}`);
        const isHtml = /^text\/html\b/i.test(res.headers.get('content-type') || '');
        const shell = res.status === 200 && isHtml ? await appShell : null;
        const isSpaFallback = !!shell && await res.text() === shell;
        const ok = [401, 403, 404, 410].includes(res.status) || isSpaFallback;
        if (!ok) {
          const uncertain = !res.ok || (isHtml && !shell);
          const warning = uncertain ? '라이브 내부 문서 확인 실패' : '라이브 내부 문서 노출됨';
          warnings.push(`${warning}: /${p} (HTTP ${res.status})`);
        }
        internalDocs.push({ path: p, status: isSpaFallback ? 'SPA 폴백(200)' : res.status, ok });
      } catch (e) {
        warnings.push(`라이브 내부 문서 확인 실패: /${p} (${e.message})`);
        internalDocs.push({ path: p, status: 'ERR', ok: false, error: e.message });
      }
    }));
  }

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    opsHubUrl: cfg.opsHubUrl || '',
    sheetUrl: oc.sheetId ? `https://docs.google.com/spreadsheets/d/${oc.sheetId}/edit` : '',
    tables,
    servers: { test: testSrv?.status || null, live: liveSrv?.status || null },
    internalDocs,
    warnings,
    notices,
  };
}

function resolveConfiguredOutputDir(cfg) {
  const raw = String((cfg && cfg.outputDir) || 'Build').trim() || 'Build';
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ROOT, raw);
}

function saveOutputDir(body) {
  const raw = String((body && body.outputDir) || '').replace(/[\r\n\0"]/g, '').trim();
  if (!raw) throw bad('저장 경로를 입력하세요 (기본값: Build)');
  const cfgPath = path.join(ROOT, 'release', 'release.config.json');
  const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
  cfg.outputDir = raw;
  const resolved = resolveConfiguredOutputDir(cfg);
  fs.mkdirSync(resolved, { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return { ok: true, outputDir: raw, resolvedOutputDir: resolved };
}

function openOutputDir() {
  const cfg = readConfig();
  const resolved = resolveConfiguredOutputDir(cfg);
  fs.mkdirSync(resolved, { recursive: true });
  if (process.platform === 'win32') {
    spawn('explorer.exe', [resolved], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [resolved], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [resolved], { detached: true, stdio: 'ignore' }).unref();
  }
  return { ok: true, resolvedOutputDir: resolved };
}

const server = http.createServer(async (req, res) => {
  try {
    const port = server.address().port;
    if (!hostOk(req, port) || !originOk(req, port)) return json(res, 403, { ok: false, error: '허용되지 않은 요청입니다' });
    const url = new URL(req.url, `http://127.0.0.1:${port}`);

    if (req.method === 'GET' && url.pathname === '/') {
      if (!tokenOk(url.searchParams.get('t'))) return text(res, 401, '토큰이 없습니다. 터미널에 나온 주소로 여세요.');
      return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(PAGE_FILE, 'utf8'));
    }
    if (!url.pathname.startsWith('/api/')) return text(res, 404, 'not found');
    if (!tokenOk(req.headers['x-release-token'])) return json(res, 401, { ok: false, error: '토큰이 맞지 않습니다. 페이지를 새로고침하세요.' });

    if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, statusFromTool(url.searchParams.get('targetCode')));
    if (req.method === 'GET' && url.pathname === '/api/ops-check') return json(res, 200, await runOpsCheck());
    if (req.method === 'GET' && url.pathname === '/api/job') return json(res, 200, jobView(url.searchParams.get('since')));
    if (req.method === 'POST' && url.pathname === '/api/output-dir') return json(res, 200, saveOutputDir(await readBody(req)));
    if (req.method === 'POST' && url.pathname === '/api/open-output-dir') return json(res, 200, openOutputDir());
    if (req.method === 'POST' && url.pathname === '/api/run') return startJob(await readBody(req), res);
    if (req.method === 'POST' && url.pathname === '/api/cancel') return cancelJob(res);
    return json(res, 404, { ok: false, error: '없는 주소입니다' });
  } catch (e) {
    return json(res, e.status || 500, { ok: false, error: e.message || String(e) });
  }
});

server.on('error', (e) => { console.error(`대시보드를 시작하지 못했습니다: ${e.message}`); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => {
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/?t=${TOKEN}`;
  console.log('== 릴리스 대시보드 ==');
  console.log(`주소: ${url}`);
  console.log('이 PC에서만 열립니다. 끝내려면 이 창에서 Ctrl+C를 누르세요.');
  if (!NO_OPEN) {
    if (process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
});
