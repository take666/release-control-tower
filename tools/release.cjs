// ==========================================
// Release Control Tower CLI (full build · patch · publish · stop · rollback)
// ==========================================
// Full build: builds APK + AAB, increments versionCode, and records the APK's web manifest as the OTA baseline.
// Patch:      collects only web files whose SHA-256 differs from the baseline APK. Devices skip unchanged files.
// Publish:    verifies uploaded hashes, then updates /api/admin/ota/config for the target versionCode.
//
// Usage: node tools/release.cjs <command>   (or launch UI via release-tower.bat / npm start)
//   status [--short] [--json]               Current release & git status
//   full [--dry-run] [--version 1.0.6 --code 106] [--yes]
//   patch [--yes]                           Create OTA patch from changed web files (no native build)
//   verify-patch                            Verify uploaded OTA hashes against live fileBase
//   publish [--yes]                         Publish latest patch (admin key: RELEASE_ADMIN_KEY or prompt)
//   stop [--yes]                            Stop OTA updates for the target versionCode
//   rollback <base|number> [--yes]          Stage a rollback patch (publish separately)
//   history                                 Show full build & patch history
//   inspect-apk <file>                      Compare web assets inside an APK against configured webDir
//
// State: release/state.json, release/baselines/<versionCode>.json, release/patches/<versionCode>-p<n>.json
// Temp:  ota_out/ (content store & staged uploads), <webDir>/ota/h (Pages OTA assets). Both gitignored.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const readline = require('readline');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Test mode: in a copied sandbox without .git, RELEASE_TEST=1 skips build/precheck commands.
const TEST_MODE = process.env.RELEASE_TEST === '1' && !fs.existsSync(path.join(ROOT, '.git'));
const REL = path.join(ROOT, 'release');
const STATE_FILE = path.join(REL, 'state.json');
const CONFIG_FILE = path.join(REL, 'release.config.json');
const BASELINES = path.join(REL, 'baselines');
const PATCHES = path.join(REL, 'patches');
const OUT = path.join(ROOT, 'ota_out');
const STORE = path.join(OUT, 'store', 'h');
const PIPELINE_FILE = path.join(OUT, 'pipeline_history.json');
const DEFAULT_BUILD_DIR = path.join(ROOT, 'Build');
const APK_OUT = path.join(ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
const AAB_OUT = path.join(ROOT, 'android', 'app', 'build', 'outputs', 'bundle', 'release', 'app-release.aab');

const argv = process.argv.slice(2);
const CMD = argv[0] || 'help';
const flag = (k) => argv.includes(k);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const YES = flag('--yes');

// ---------- Common helpers ----------
const readJson = (f, def) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : def);
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2) + '\n', 'utf8'); };
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1024).toFixed(1) + ' KB');
const now = () => new Date().toISOString();
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');
class Stop extends Error {}
const fail = (msg) => { throw new Stop(msg); };

const webDirRel = (cfg) => String((cfg && ((cfg.deploy && cfg.deploy.webDir) || cfg.webDir)) || 'dist').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || 'dist';
const webDirAbs = (cfg) => path.resolve(ROOT, webDirRel(cfg));
const pagesOtaDir = (cfg) => path.join(webDirAbs(cfg), 'ota');
const adminKeyEnvName = (cfg) => String((cfg && cfg.adminKeyEnv) || 'RELEASE_ADMIN_KEY').trim() || 'RELEASE_ADMIN_KEY';
const buildInfoRel = (cfg) => String((cfg && cfg.buildInfo && cfg.buildInfo.path) || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
const buildInfoVar = (cfg) => String((cfg && cfg.buildInfo && cfg.buildInfo.globalVar) || 'APP_BUILD').trim() || 'APP_BUILD';

function resolveOutputDir(cfg) {
  const raw = (opt('--out') || (cfg && cfg.outputDir) || '').trim();
  if (!raw) return DEFAULT_BUILD_DIR;
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ROOT, raw);
}

function loadConfig() {
  const c = readJson(CONFIG_FILE, null);
  if (!c) fail(`설정 파일이 없습니다: ${rel(CONFIG_FILE)} (release/release.config.example.json을 복사해 설정하세요)`);
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~-]+)*\/$/.test(c.fileBase || '')) fail('release.config.json 의 fileBase는 https 폴더 주소여야 합니다 (끝에 /)');
  if (!['pages', 'manual'].includes(c.upload)) fail('release.config.json 의 upload는 "pages" 또는 "manual" 이어야 합니다');
  return c;
}
const loadState = () => readJson(STATE_FILE, { current: null, fulls: [], patches: [] });
const saveState = (s) => writeJson(STATE_FILE, s);

function platformVersion(cfg) {
  // 1. Custom versionSource in release.config.json
  const vs = cfg && cfg.versionSource;
  if (vs && vs.file) {
    const f = path.resolve(ROOT, vs.file);
    if (fs.existsSync(f)) {
      const raw = fs.readFileSync(f, 'utf8');
      if (f.endsWith('.json')) {
        const j = JSON.parse(raw);
        return {
          versionName: String(j[vs.versionField || 'version'] || '0.1.0'),
          versionCode: Number(j[vs.codeField || 'versionCode'] || 1)
        };
      }
      const vRe = new RegExp(vs.versionRegex || "version:\\s*'([^']+)'", 'm');
      const cRe = new RegExp(vs.codeRegex || 'buildNumber:\\s*(\\d+)', 'm');
      return {
        versionName: (vRe.exec(raw) || [])[1] || '0.1.0',
        versionCode: Number((cRe.exec(raw) || [])[1] || 1)
      };
    }
  }
  // 2. android/app/build.gradle if present
  const gradlePath = path.join(ROOT, 'android', 'app', 'build.gradle');
  if (fs.existsSync(gradlePath)) {
    const g = fs.readFileSync(gradlePath, 'utf8');
    const vn = (/versionName\s+"([^"]+)"/.exec(g) || [])[1];
    const vc = Number((/versionCode\s+(\d+)/.exec(g) || [])[1]);
    if (vn && Number.isInteger(vc) && vc > 0) return { versionName: vn, versionCode: vc };
  }
  // 3. Fallback to package.json
  const pkg = readJson(path.join(ROOT, 'package.json'), {});
  return {
    versionName: String(pkg.version || '0.1.0'),
    versionCode: Number(pkg.versionCode || 1)
  };
}

const otaName = (versionName, n) => `${versionName}-p${n}`;
const patchFile = (code, n) => path.join(PATCHES, `${code}-p${n}.json`);
const baselineFile = (code) => path.join(BASELINES, `${code}.json`);
const historyOf = (st, code) => st.patches.filter((p) => p.versionCode === code).sort((a, b) => a.patch - b.patch);

const patchesOf = (st, code) => historyOf(st, code).filter((p) => !p.archived);
const nextNumber = (st, code) => Math.max(0, ...historyOf(st, code).map((p) => p.patch)) + 1;
const inStore = (st, code) => st.storeCodes?.includes(code) === true;

function requireStore(st, code) {
  if (!inStore(st, code)) fail(`vc${code}은 스토어 출시 미확인입니다. 출시 전 수정은 풀빌드에 포함하세요.`);
}

async function recordStore() {
  const st = loadState();
  const code = Number(opt('--code'));
  if (!Number.isSafeInteger(code) || !st.fulls.some((f) => f.versionCode === code && f.builtAt === opt('--built-at')) ||
      (st.current?.versionCode === code && st.current.status !== 'built')) fail('풀빌드 기록이 변경되었습니다. 새로고침하세요.');
  if (inStore(st, code)) return;
  if (!(await confirm(`Play 스토어에 vc${code} 출시가 완료됐습니까?`))) return;
  (st.storeCodes ||= []).push(code);
  saveState(st);
  console.log(`vc${code} 출시 확인을 로컬에 기록했습니다.`);
}

async function checkRebuild(st, cfg, code) {
  if (inStore(st, code)) fail(`vc${code}은 출시된 버전입니다. 새 버전코드로 빌드하세요.`);
  if (!st.fulls.some((f) => f.versionCode === code)) return;
  const result = await deviceCheck(cfg, code);
  if (result.status !== 200 || result.data?.message !== 'no update' || result.data?.version || result.data?.url) {
    fail(`vc${code} 재빌드 보류 · ${result.data?.version || '서버 OTA 비활성 여부 확인 실패'}. 같은 코드의 기존 OTA가 새 APK에 적용될 수 있습니다. 다른 버전의 OTA는 유지하세요.`);
  }
}

// An OTA target is never a switch of the working Android build.
function otaTarget(st) {
  if (!flag('--target-code')) {
    const released = st.fulls.filter((f) => inStore(st, f.versionCode)).sort((a, b) => b.versionCode - a.versionCode)[0];
    if (!released || released.versionCode === st.current?.versionCode) return st.current;
    return { ...released, status: 'built', patch: patchesOf(st, released.versionCode).at(-1)?.patch || 0 };
  }
  const value = opt('--target-code');
  if (argv.filter((a) => a === '--target-code').length !== 1 || !/^[1-9]\d*$/.test(value || '') ||
      !Number.isSafeInteger(Number(value))) fail('올바른 OTA 대상 versionCode를 지정하세요.');
  const code = Number(value);
  if (code === st.current?.versionCode) return st.current;
  const full = st.fulls.find((f) => f.versionCode === code);
  if (!full) fail(`vc${code} 풀빌드 기록이 없습니다.`);
  return { ...full, status: 'built', patch: patchesOf(st, code).at(-1)?.patch || 0 };
}

// Project optional version-bearing web files into the target manifest without editing the workspace.
function otaSnapshot(cfg, cur, base, patch = cur.patch || 0) {
  const webRoot = webDirAbs(cfg);
  const files = withCapacitorFiles(webManifest(cfg), base.files);
  const overrides = new Map();
  const rewrite = (name, transform) => {
    const fullPath = path.join(webRoot, name);
    if (!fs.existsSync(fullPath)) return;
    const src = fs.readFileSync(fullPath, 'utf8');
    const buf = Buffer.from(transform(src));
    const hash = sha256(buf);
    if (files[name] !== hash) overrides.set(name, buf);
    files[name] = hash;
  };
  const { versionCode, versionName } = cur;
  if (!/^\d+\.\d+\.\d+$/.test(versionName)) fail('대상 버전 이름을 확인하세요.');

  const biPath = buildInfoRel(cfg);
  if (biPath) {
    const gv = buildInfoVar(cfg);
    const re = new RegExp(`^(?:var|let|const)\\s+${gv}\\s*=\\s*\\{.*\\};`, 'm');
    rewrite(biPath, (src) => {
      if (!re.test(src)) fail(`앱 버전 정보(${gv})를 찾지 못했습니다: ${biPath}`);
      return src.replace(re, `var ${gv} = { versionName: '${versionName}', versionCode: ${versionCode}, patch: ${patch} };`);
    });
  }
  return { files, overrides };
}

// shell: true is needed on Windows for npm.cmd / gradlew.bat. Only validated/config commands are executed.
const q = (s) => (/[\s&()^]/.test(s) && !/^".*"$/.test(s) ? `"${s}"` : s);
function run(cmd, args, opts = {}) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(q(cmd), args.map(q), { cwd: opts.cwd || ROOT, env: opts.env || process.env, stdio: 'inherit', shell: true });
  if (r.status !== 0) fail(`실패: ${cmd} ${args.join(' ')} (종료 코드 ${r.status})`);
}

function runConfigured(cmdSpec, extraArgs = [], opts = {}) {
  if (!cmdSpec) return;
  const raw = String(cmdSpec).trim();
  if (!raw) return;
  const parts = raw.split(/\s+/);
  run(parts[0], [...parts.slice(1), ...extraArgs], opts);
}

function ask(question, def) {
  if (!process.stdin.isTTY) return Promise.resolve(def === undefined ? '' : String(def));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(def !== undefined ? `${question} [${def}]: ` : `${question}: `, (a) => { rl.close(); res(a.trim() === '' && def !== undefined ? String(def) : a.trim()); }));
}
async function confirm(question) {
  if (YES) return true;
  if (!process.stdin.isTTY) fail('확인이 필요한 작업입니다. 터미널에서 실행하거나 --yes를 붙이세요.');
  return /^y(es)?$/i.test(await ask(`${question} (Y/N)`));
}
function askHidden(question) {
  if (!process.stdin.isTTY) return Promise.resolve('');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let muted = false;
  rl._writeToOutput = (s) => { if (!muted) rl.output.write(s); };
  return new Promise((res) => {
    rl.question(question, (a) => { rl.close(); process.stdout.write('\n'); res(a.trim()); });
    muted = true;
  });
}

// ---------- Web asset manifest ----------
// Matches Android aaptOptions.ignoreAssetsPattern rules.
function aaptIgnored(seg) {
  const s = seg.toLowerCase();
  return s.startsWith('.') || s === 'cvs' || s === 'thumbs.db' || s === 'picasa.ini' || s.endsWith('.scc') || s.endsWith('~');
}
const otaNameError = (n) => !n || n.length > 300 || n.startsWith('/') || /[\u0000-\u001f\\]/.test(n)
  || n.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');

function webManifest(cfg) {
  const webRoot = webDirAbs(cfg);
  if (!fs.existsSync(webRoot)) fail(`웹 디렉터리가 없습니다: ${rel(webRoot)}`);
  const out = {};
  const walk = (relDir) => {
    for (const ent of fs.readdirSync(path.join(webRoot, relDir), { withFileTypes: true })) {
      if (aaptIgnored(ent.name)) continue;
      const r = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (r === '_routes.json') continue; // Cloudflare Pages routing metadata
      if (!relDir && ent.name === 'ota') continue; // Staged OTA patch folder is not part of app content
      if (ent.isDirectory()) walk(r);
      else if (ent.isFile()) out[r] = sha256(fs.readFileSync(path.join(webRoot, r)));
    }
  };
  walk('');
  const bad = Object.keys(out).filter(otaNameError);
  if (bad.length) fail(`서버 규칙에 맞지 않는 파일 이름: ${bad.slice(0, 5).join(', ')}`);
  return out;
}
const fileSize = (cfg, name) => { try { return fs.statSync(path.join(webDirAbs(cfg), name)).size; } catch (e) { return 0; } };

// ---------- Native fingerprint: changes here require a full APK/AAB build ----------
const NATIVE_SKIP_DIRS = new Set(['build', '.gradle', '.idea', '.cxx', 'captures']);
const NATIVE_SKIP_FILES = /^(local\.properties|keystore\.properties)$|\.(jks|keystore)$/i;
function nativeFingerprint() {
  const fp = {};
  const add = (name, text) => { fp[name] = sha256(Buffer.from(text)); };
  const capPath = path.join(ROOT, 'capacitor.config.json');
  if (fs.existsSync(capPath)) add('capacitor.config.json', fs.readFileSync(capPath, 'utf8'));
  const pkg = readJson(path.join(ROOT, 'package.json'), {});
  add('package.json#dependencies', JSON.stringify(pkg.dependencies || {}));
  const androidRoot = path.join(ROOT, 'android');
  if (fs.existsSync(androidRoot)) {
    const walk = (relDir) => {
      for (const ent of fs.readdirSync(path.join(androidRoot, relDir), { withFileTypes: true })) {
        const r = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          if (NATIVE_SKIP_DIRS.has(ent.name) || r === 'app/src/main/assets') continue;
          walk(r);
        } else if (ent.isFile() && !NATIVE_SKIP_FILES.test(ent.name)) {
          let text = fs.readFileSync(path.join(androidRoot, r));
          if (r === 'app/build.gradle') text = Buffer.from(text.toString('utf8').replace(/^\s*version(Code|Name)\s.*$/gm, ''));
          fp[`android/${r}`] = sha256(text);
        }
      }
    };
    walk('');
  }
  return fp;
}
function nativeDiff(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  return [...keys].filter((k) => (a || {})[k] !== (b || {})[k]).sort();
}

// ---------- APK (zip) & binary AndroidManifest.xml (AXML) parser ----------
function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) fail(`zip 형식이 아닙니다: ${file}`);
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) fail('zip64 APK는 지원하지 않습니다');
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) fail('zip 목록이 손상되었습니다');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.push({ name, method, compSize, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  const data = (e) => {
    if (buf.readUInt32LE(e.local) !== 0x04034b50) fail(`zip 항목이 손상되었습니다: ${e.name}`);
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    const raw = buf.subarray(start, start + e.compSize);
    if (e.method === 0) return raw;
    if (e.method === 8) return zlib.inflateRawSync(raw);
    fail(`지원하지 않는 압축 방식 ${e.method}: ${e.name}`);
  };
  return { entries, data, sha: sha256(buf) };
}

function readAxmlManifest(buf) {
  let strings = [];
  let resIds = [];
  let p = 8;
  const str = (i) => (i === 0xffffffff ? null : strings[i]);
  while (p + 8 <= buf.length) {
    const type = buf.readUInt16LE(p);
    const headerSize = buf.readUInt16LE(p + 2);
    const size = buf.readUInt32LE(p + 4);
    if (size < 8) break;
    if (type === 0x0001) { // string pool
      const count = buf.readUInt32LE(p + 8);
      const utf8 = (buf.readUInt32LE(p + 16) & 0x100) !== 0;
      const start = p + buf.readUInt32LE(p + 20);
      strings = [];
      for (let i = 0; i < count; i++) {
        let o = start + buf.readUInt32LE(p + headerSize + i * 4);
        if (utf8) {
          o += (buf[o] & 0x80) ? 2 : 1;
          let len = buf[o];
          if (len & 0x80) { len = ((len & 0x7f) << 8) | buf[o + 1]; o += 2; } else o += 1;
          strings.push(buf.toString('utf8', o, o + len));
        } else {
          let len = buf.readUInt16LE(o);
          if (len & 0x8000) { len = ((len & 0x7fff) << 16) | buf.readUInt16LE(o + 2); o += 4; } else o += 2;
          strings.push(buf.toString('utf16le', o, o + len * 2));
        }
      }
    } else if (type === 0x0180) { // resource ids
      resIds = [];
      for (let o = p + 8; o < p + size; o += 4) resIds.push(buf.readUInt32LE(o));
    } else if (type === 0x0102) { // start element
      const name = str(buf.readUInt32LE(p + 20));
      if (name === 'manifest') {
        const attrStart = buf.readUInt16LE(p + 24);
        const attrSize = buf.readUInt16LE(p + 26);
        const attrCount = buf.readUInt16LE(p + 28);
        const out = {};
        for (let i = 0; i < attrCount; i++) {
          const a = p + 16 + attrStart + i * attrSize;
          const nameIdx = buf.readUInt32LE(a + 4);
          const raw = buf.readUInt32LE(a + 8);
          const dataType = buf[a + 15];
          const data = buf.readUInt32LE(a + 16);
          const resId = resIds[nameIdx];
          const attrName = str(nameIdx);
          if (resId === 0x0101021b || attrName === 'versionCode') out.versionCode = dataType === 0x03 ? Number(str(data)) : data;
          else if (resId === 0x0101021c || attrName === 'versionName') out.versionName = str(raw !== 0xffffffff ? raw : data);
          else if (attrName === 'package') out.packageId = str(raw);
        }
        return out;
      }
    }
    p += size;
  }
  fail('APK의 AndroidManifest.xml을 읽지 못했습니다.');
}

function apkInfo(apkPath) {
  const z = readZip(apkPath);
  const files = {};
  let manifest = null;
  for (const e of z.entries) {
    if (e.name === 'AndroidManifest.xml') manifest = readAxmlManifest(z.data(e));
    if (!e.name.startsWith('assets/public/') || e.name.endsWith('/')) continue;
    const name = e.name.slice('assets/public/'.length);
    if (name !== '_routes.json') files[name] = sha256(z.data(e));
  }
  if (!manifest) fail(`APK에 AndroidManifest.xml이 없습니다: ${apkPath}`);
  if (!Object.keys(files).length) fail(`APK 안에 assets/public 이 없습니다: ${apkPath}`);
  return { files, apkSha256: z.sha, ...manifest };
}

function recordFull(st, cfg, info, apkRel, aabRel) {
  const baseline = {
    versionName: info.versionName, versionCode: info.versionCode, builtAt: now(), apk: apkRel, aab: aabRel,
    apkSha256: info.apkSha256, files: info.files, native: nativeFingerprint()
  };
  // Preserve the audit trail and sequence, but a replaced APK starts a new OTA baseline.
  for (const patch of patchesOf(st, info.versionCode)) patch.archived = baseline.builtAt;
  writeJson(baselineFile(info.versionCode), baseline);
  st.current = { versionName: info.versionName, versionCode: info.versionCode, patch: 0, status: 'built', builtAt: baseline.builtAt };
  st.fulls = st.fulls.filter((f) => f.versionCode !== info.versionCode);
  st.fulls.push({ versionName: info.versionName, versionCode: info.versionCode, builtAt: baseline.builtAt, apk: apkRel, aab: aabRel });
  saveState(st);
  recordPipelineEvent('full', `풀빌드 v${info.versionName} (vc${info.versionCode})`, { versionName: info.versionName, versionCode: info.versionCode, apk: apkRel, aab: aabRel });
  return baseline;
}

const CAPACITOR_FILES = ['cordova.js', 'cordova_plugins.js'];
function withCapacitorFiles(manifest, baseFiles) {
  const out = { ...manifest };
  for (const n of CAPACITOR_FILES) if (!(n in out) && baseFiles[n]) out[n] = baseFiles[n];
  return out;
}

const changedAgainst = (manifest, baseFiles) => Object.keys(manifest).filter((n) => baseFiles[n] !== manifest[n]).sort();

function adminBody(cfg, code, otaVersion, manifest) {
  return {
    enabled: true,
    versionCode: code,
    version: otaVersion,
    fileBase: cfg.fileBase,
    manifest: Object.keys(manifest).sort().map((n) => ({ file_name: n, file_hash: manifest[n], download_url: `${cfg.fileBase}h/${manifest[n]}` }))
  };
}

// ---------- Build environment ----------
function findJdk21() {
  const javaBin = process.platform === 'win32' ? 'java.exe' : 'java';
  if (process.env.JAVA_HOME && fs.existsSync(path.join(process.env.JAVA_HOME, 'bin', javaBin))) return process.env.JAVA_HOME;
  if (process.platform === 'win32') {
    for (const base of ['C:\\Program Files\\Eclipse Adoptium', 'C:\\Program Files\\Java', 'C:\\Program Files\\Microsoft']) {
      if (!fs.existsSync(base)) continue;
      const hit = fs.readdirSync(base).filter((d) => /^jdk-21/i.test(d)).sort().reverse()
        .map((d) => path.join(base, d)).find((d) => fs.existsSync(path.join(d, 'bin', javaBin)));
      if (hit) return hit;
    }
  }
  return null;
}
function findAndroidSdk() {
  if (process.env.ANDROID_HOME && fs.existsSync(process.env.ANDROID_HOME)) return process.env.ANDROID_HOME;
  if (process.env.ANDROID_SDK_ROOT && fs.existsSync(process.env.ANDROID_SDK_ROOT)) return process.env.ANDROID_SDK_ROOT;
  if (process.platform === 'win32') {
    const def = path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk');
    return fs.existsSync(def) ? def : null;
  }
  const home = process.env.HOME || '';
  for (const p of [path.join(home, 'Library', 'Android', 'sdk'), path.join(home, 'Android', 'Sdk')]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}
function gradleIds() {
  const g = fs.readFileSync(path.join(ROOT, 'android', 'app', 'build.gradle'), 'utf8');
  return { applicationId: (/applicationId "([^"]+)"/.exec(g) || [])[1], versionCode: Number((/versionCode (\d+)/.exec(g) || [])[1]), versionName: (/versionName "([^"]+)"/.exec(g) || [])[1] };
}
function gitDirtyCount() {
  const r = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split('\n').filter(Boolean).length : -1;
}

function loadPipeline() {
  const d = readJson(PIPELINE_FILE, null);
  return {
    deploys: { test: (d && d.deploys && d.deploys.test) || null, live: (d && d.deploys && d.deploys.live) || null },
    events: Array.isArray(d && d.events) ? d.events : [],
  };
}

function savePipeline(p) {
  p.events = (p.events || []).slice(0, 100);
  writeJson(PIPELINE_FILE, p);
}

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? String(r.stdout || '').trim() : '';
}

function classifyPath(p, cfg) {
  const n = String(p || '').replace(/\\/g, '/');
  const wd = webDirRel(cfg);
  const wdPrefix = `${wd}/`;
  if (/^android\/app\/src\/main\/assets\/public\//.test(n) || /^android\/app\/build\//.test(n)) return 'other';
  if (/^android\//.test(n) || /^(capacitor\.config\.json|package\.json|package-lock\.json)$/.test(n)) return 'native';
  if (n === `${wdPrefix}_routes.json` || n === `${wdPrefix}_worker.js` || /^(workers\/|functions\/)/.test(n)) return 'server';
  if (/^(data\/|tables\/)/.test(n) || n.startsWith(`${wdPrefix}content/`) || (n.startsWith(`${wdPrefix}locales/`) && n.endsWith('.csv'))) return 'data';
  if (n.startsWith(wdPrefix) && !n.startsWith(`${wdPrefix}ota/`) && n !== `${wdPrefix}test_harness.js`) return 'web';
  return 'other';
}

function collectGitInfo(pipeline, cfg) {
  const branch = gitOut(['branch', '--show-current']) || 'HEAD';
  const head = gitOut(['rev-parse', 'HEAD']);
  const shortHash = head ? head.slice(0, 7) : '';
  const headMsg = gitOut(['log', '-1', '--pretty=%s']);
  const headDate = gitOut(['log', '-1', '--pretty=%cI']);
  const dirtyRes = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  const dirtyRaw = dirtyRes.status === 0 ? String(dirtyRes.stdout || '').replace(/\r?\n$/, '') : '';
  const dirtyFiles = dirtyRaw ? dirtyRaw.split(/\r?\n/).filter(Boolean).map((line) => ({
    status: line.slice(0, 2).trim() || 'M',
    path: line.slice(3).trim().replace(/^"|"$/g, ''),
  })) : [];
  let unpushed = 0;
  const upstream = gitOut(['rev-parse', '--abbrev-ref', '@{u}']);
  if (upstream) {
    unpushed = Number(gitOut(['rev-list', '@{u}..HEAD', '--count'])) || 0;
  } else if (head) {
    unpushed = Number(gitOut(['rev-list', 'HEAD', '--count'])) || 0;
  }

  const logRaw = gitOut(['log', '-n', '40', '--pretty=%H\t%h\t%cI\t%s']);
  const recentCommits = logRaw ? logRaw.split(/\r?\n/).filter(Boolean).map((line) => {
    const [hash, short, date, ...msgParts] = line.split('\t');
    return { hash, short, date, subject: msgParts.join('\t') };
  }) : [];

  const countAhead = (baseCommit) => {
    if (!baseCommit || !head) return null;
    if (baseCommit === head) return 0;
    const c = gitOut(['rev-list', `${baseCommit}..HEAD`, '--count']);
    return c === '' ? null : Number(c);
  };

  const diffFilesSince = (baseCommit) => {
    const files = new Set(dirtyFiles.map((d) => d.path));
    if (baseCommit && head && baseCommit !== head) {
      const out = gitOut(['diff', '--name-only', `${baseCommit}..HEAD`]);
      for (const f of out.split(/\r?\n/).filter(Boolean)) files.add(f);
    }
    const grouped = { native: [], web: [], server: [], data: [], other: [] };
    for (const f of files) grouped[classifyPath(f, cfg)].push(f);
    return grouped;
  };

  const testCommit = pipeline.deploys.test && pipeline.deploys.test.commit;
  const liveCommit = pipeline.deploys.live && pipeline.deploys.live.commit;
  const aheadOfTest = countAhead(testCommit);
  const aheadOfLive = countAhead(liveCommit);
  const sinceLiveFiles = diffFilesSince(liveCommit);

  return {
    branch, head, shortHash, headMsg, headDate,
    dirtyFiles: dirtyFiles.slice(0, 80),
    dirtyCount: dirtyFiles.length,
    unpushed,
    upstream: upstream || null,
    recentCommits,
    aheadOfTest,
    aheadOfLive,
    sinceLiveFiles,
  };
}

function recordPipelineEvent(type, summary, detail = {}) {
  const p = loadPipeline();
  const head = gitOut(['rev-parse', 'HEAD']);
  const shortHash = head ? head.slice(0, 7) : '';
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type,
    at: now(),
    commit: head,
    shortHash,
    summary,
    detail,
  };
  p.events.unshift(entry);
  if (type === 'deploy_test') p.deploys.test = { commit: head, shortHash, msg: gitOut(['log', '-1', '--pretty=%s']), at: entry.at };
  if (type === 'deploy_live') p.deploys.live = { commit: head, shortHash, msg: gitOut(['log', '-1', '--pretty=%s']), at: entry.at };
  savePipeline(p);
  return entry;
}

function computeVerdict(data, git, pipeline) {
  const sf = git.sinceLiveFiles || { native: [], web: [], server: [], data: [], other: [] };
  const hasBaseline = !!(data.current && data.current.status === 'built');
  const hasNative = hasBaseline ? (data.native && data.native.length > 0) : sf.native.length > 0;
  const hasWeb = hasBaseline ? !!data.canPatch : sf.web.length > 0;
  const hasServer = sf.server.length > 0;
  const hasData = sf.data.length > 0;
  const needsGit = git.dirtyCount > 0 || git.unpushed > 0;
  const needsLive = !pipeline.deploys.live || git.aheadOfLive === null || git.aheadOfLive > 0;
  const lp = data.patches && data.patches.length ? data.patches[data.patches.length - 1] : null;
  const pendingPublish = !!(lp && !lp.published && !lp.stopped);

  if (!data.current) {
    return {
      action: 'full',
      level: 'warn',
      badge: '첫 기준선 풀빌드 필요',
      title: '풀빌드(APK + AAB) 1회 기준선 등록이 필요합니다',
      detail: '기준선이 기록되면 이후부터 서버만 패치 / OTA 패치 / APK 풀빌드 여부를 자동 판결합니다.',
      steps: [needsGit ? 'Git 올리기' : null, needsLive ? '테스트/라이브 배포' : null, '풀빌드 (APK+AAB)'].filter(Boolean),
    };
  }
  if (hasNative) {
    const sample = (data.native.length ? data.native : sf.native).slice(0, 4).join(', ');
    return {
      action: 'full',
      level: 'full',
      badge: 'APK/AAB 풀빌드 필수',
      title: `네이티브 변경 감지 (${sample}) → 풀빌드가 필요합니다`,
      detail: 'Android 코드·플러그인·설정이 바뀌어 OTA 패치로 반영할 수 없습니다. 배포 후 새 APK/AAB를 뽑으세요.',
      steps: [needsGit ? 'Git 올리기' : null, '테스트 서버 배포', '라이브 배포', '풀빌드 (APK+AAB)'].filter(Boolean),
    };
  }
  if (pendingPublish && data.stalePatch) {
    return {
      action: 'ota',
      level: 'warn',
      badge: `P${lp.patch} 이후 웹 변경 ${data.sinceLast}건`,
      title: `P${lp.patch} 생성 후 코드가 바뀌었습니다. 최신 OTA 패치를 만드세요.`,
      detail: '최신 패치 생성 후 Git에 올리고 테스트·라이브 서버에 배포한 뒤 파일을 확인하고 발행하세요.',
      steps: ['OTA 패치 만들기', 'Git 올리기', '테스트 서버 배포', '라이브 배포', '업로드 확인 → OTA 발행'],
    };
  }
  if (pendingPublish) {
    const needsTest = !pipeline.deploys.test || git.aheadOfTest !== 0;
    const steps = [needsGit && 'Git 올리기', (needsTest || needsGit) && '테스트 서버 배포',
      (needsLive || needsGit) && '라이브 서버 배포', '라이브 OTA 파일 확인', '발행'].filter(Boolean);
    return {
      action: 'publish',
      level: 'ota',
      badge: `OTA 패치 P${lp.patch} 발행 대기`,
      title: `다음 작업 · ${steps[0]}`,
      detail: '테스트에서 동작을 확인한 후 라이브에 배포하세요. 발행은 버전별로 진행합니다.',
      steps,
    };
  }
  if (hasWeb) {
    return {
      action: 'ota',
      level: 'ota',
      badge: 'OTA 패치로 해결 가능 (빌드 불필요)',
      title: '웹 파일만 수정됨 → 새 APK/AAB 없이 OTA 패치로 반영하세요',
      detail: `네이티브 변경 0건, 웹 변경 ${data.changed.length || sf.web.length}건입니다. 먼저 OTA 패치를 생성한 뒤 서버에 배포하고 발행하세요.`,
      steps: ['OTA 패치 만들기', 'Git 올리기', '테스트 서버 배포', '라이브 배포', '업로드 확인 → OTA 발행'],
    };
  }
  if (hasServer || hasData || needsLive) {
    return {
      action: 'server_only',
      level: 'info',
      badge: '서버/데이터 배포만 필요 (OTA·빌드 불필요)',
      title: '서버 코드 또는 테이블만 변경됨 → 배포만 실행하면 끝납니다',
      detail: '클라이언트 웹/네이티브 변경이 없어 OTA 패치나 APK/AAB 빌드가 필요 없습니다. 시트 변경이 있다면 OPS 반영을 함께 진행하세요.',
      steps: [needsGit ? 'Git 올리기' : null, '테스트 서버 배포', '라이브 배포', hasData ? 'OPS 시트 반영 확인' : null].filter(Boolean),
    };
  }
  if (needsGit) {
    return {
      action: 'git_only',
      level: 'info',
      badge: 'Git 올리기만 남음 (빌드·배포 완료)',
      title: '풀빌드·배포가 완료되었습니다 → 기준선·버전 변경만 Git에 올리세요',
      detail: '풀빌드 과정에서 갱신된 버전 정보와 기준선 파일(release/)을 Git에 커밋·푸시하면 모든 단계가 깨끗하게 마무리됩니다.',
      steps: ['Git 올리기 (커밋 · 푸시)'],
    };
  }
  return {
    action: 'clean',
    level: 'done',
    badge: '최신 상태',
    title: '모든 코드·배포·패치가 최신 상태입니다',
    detail: '시트 데이터만 수정한 경우에는 OPS Hub에서 시트 가져오기 → 반영하기만 진행하면 됩니다.',
    steps: ['OPS 시트 점검 (필요 시)'],
  };
}
function bumpPatchDigit(v) { const p = v.split('.').map(Number); p[2] += 1; return p.join('.'); }

function webChangesSince(manifest, previous, cfg) {
  const skip = buildInfoRel(cfg);
  return Object.keys({ ...manifest, ...previous })
    .filter((name) => name !== skip && manifest[name] !== previous[name]);
}

// ---------- Commands ----------
function statusData() {
  const cfg = loadConfig();
  const st = loadState();
  const pv = platformVersion(cfg);
  const cur = otaTarget(st);
  const pipeline = loadPipeline();
  const git = collectGitInfo(pipeline, cfg);
  const data = {
    platform: pv,
    config: {
      packageId: cfg.packageId,
      appTitle: cfg.appTitle,
      apiBase: cfg.apiBase,
      testApiBase: cfg.testApiBase || '',
      fileBase: cfg.fileBase,
      upload: cfg.upload,
      webDir: webDirRel(cfg),
      outputDir: (cfg.outputDir || 'Build'),
      resolvedOutputDir: resolveOutputDir(cfg),
      opsHubUrl: cfg.opsHubUrl || '',
      deploy: cfg.deploy || null,
      hasOpsCheck: !!(cfg.opsCheck && cfg.opsCheck.sheetId),
    },
    current: cur || null,
    working: st.current,
    storeCodes: st.storeCodes || [],
    activePatch: null,
    offers: st.fulls.map((f) => {
      const history = patchesOf(st, f.versionCode);
      const active = history.filter((p) => p.published).at(-1);
      const latest = history.at(-1);
      return {
        versionCode: f.versionCode, latest: latest?.patch || 0, next: nextNumber(st, f.versionCode),
        pending: latest && !latest.published && !latest.stopped ? latest.patch : null,
        patch: active && !active.stopped ? active.patch : null
      };
    }),
    fulls: st.fulls,
    patches: [],
    nextPatch: 1,
    native: [],
    changed: [],
    changedBytes: 0,
    sinceLast: 0,
    stalePatch: false,
    canPatch: false,
    reason: '',
    dirtyFiles: git.dirtyCount,
    git,
    pipeline,
    verdict: null,
  };
  if (!cur) {
    data.reason = '풀빌드 기록이 없습니다. 먼저 풀빌드를 하세요.';
    data.verdict = computeVerdict(data, git, pipeline);
    return data;
  }
  const list = patchesOf(st, cur.versionCode);
  data.activePatch = list.filter((p) => p.published).at(-1) || null;
  data.patches = list.map((p) => ({
    patch: p.patch, otaVersion: p.otaVersion, kind: p.kind, createdAt: p.createdAt, files: p.files, bytes: p.bytes,
    published: !!p.published, publishedAt: p.publishedAt || null, stopped: p.stopped || null, rollbackTo: p.rollbackTo || null
  }));
  data.nextPatch = nextNumber(st, cur.versionCode);
  if (cur.status !== 'built') { data.reason = '풀빌드가 끝나지 않았습니다. 다시 풀빌드하세요.'; return data; }
  const base = readJson(baselineFile(cur.versionCode), null);
  if (!base) { data.reason = '기준선 파일이 없습니다.'; return data; }
  if (st.current?.status !== 'built' || pv.versionName !== st.current.versionName || pv.versionCode !== st.current.versionCode) {
    data.reason = '작업본 버전과 완료된 풀빌드가 일치하지 않습니다.';
  }
  if (base.versionCode !== cur.versionCode || base.versionName !== cur.versionName) data.reason = 'OTA 대상과 기준선이 다릅니다.';
  data.native = nativeDiff(base.native, nativeFingerprint());
  const { files: manifest, overrides } = otaSnapshot(cfg, cur, base);
  const targetSize = (name) => overrides.get(name)?.length ?? fileSize(cfg, name);
  const changed = changedAgainst(manifest, base.files);
  data.changed = changed.map((n) => ({ name: n, kind: base.files[n] ? '수정' : '추가', size: targetSize(n) }));
  for (const n of Object.keys(base.files)) if (!(n in manifest)) data.changed.push({ name: n, kind: '삭제', size: 0 });
  data.changedBytes = changed.reduce((s, n) => s + targetSize(n), 0);
  const last = list.slice(-1)[0];
  const lastFiles = last ? (readJson(patchFile(cur.versionCode, last.patch), {}).files || {}) : base.files;
  data.sinceLast = webChangesSince(manifest, lastFiles, cfg).length;
  data.stalePatch = Boolean(last && last.kind !== 'rollback' && !last.published && !last.stopped && data.sinceLast);
  if (!inStore(st, cur.versionCode)) {
    data.reason = `vc${cur.versionCode} 출시 미확인 · OTA 대상에서 제외됩니다.`;
    data.verdict = {
      action: 'candidate', level: 'warn', badge: '출시 미확인', title: data.reason,
      detail: data.activePatch && !data.activePatch.stopped ? '기존 OTA 발행 기록이 있습니다. 같은 코드 재빌드 전에 충돌을 확인하세요.' : '출시 전 수정은 풀빌드에 포함하세요.', steps: []
    };
    return data;
  }
  if (data.reason) { data.verdict = computeVerdict(data, git, pipeline); return data; }
  if (data.native.length) data.reason = `네이티브 변경 ${data.native.length}건이 있어 패치로 낼 수 없습니다. 풀빌드가 필요합니다.`;
  else if (!data.sinceLast && !last) data.reason = '풀빌드 이후 바뀐 웹 파일이 없습니다.';
  else if (last && !data.sinceLast) data.reason = `직전 패치 P${last.patch}와 내용이 같습니다.`;
  else data.canPatch = true;
  data.verdict = computeVerdict(data, git, pipeline);
  return data;
}

async function cmdStatus() {
  if (flag('--json')) { console.log(JSON.stringify(statusData())); return; }
  const cfg = loadConfig();
  const st = loadState();
  const pv = platformVersion(cfg);
  const cur = otaTarget(st);
  if (flag('--short')) {
    if (!cur) { console.log(`  풀빌드 기록 없음 · 코드 버전 ${pv.versionName} (${pv.versionCode})`); return; }
    const last = patchesOf(st, cur.versionCode).slice(-1)[0];
    console.log(`  풀빌드 ${cur.versionName} (${cur.versionCode}) [${cur.status === 'built' ? '완료' : '빌드 중단됨'}] · 패치 P${cur.patch || 0}${last ? (last.published ? ' 발행됨' : ' 미발행') : ''}`);
    return;
  }
  console.log('== 릴리스 상태 ==');
  console.log(`코드 버전: ${pv.versionName} (versionCode ${pv.versionCode}) · 웹 폴더: ${webDirRel(cfg)}`);
  console.log(`패키지: ${cfg.packageId} · 파일 주소: ${cfg.fileBase} · 올리기: ${cfg.upload === 'pages' ? 'Pages (웹 배포로 함께 올라감)' : '직접 업로드 (CDN/S3 등)'}`);
  if (!cur) { console.log('풀빌드 기록이 없습니다. 먼저 풀빌드를 하세요.'); return; }
  console.log(`OTA 기준 풀빌드: ${cur.versionName} (${cur.versionCode}) ${cur.status === 'built' ? '완료 ' + (cur.builtAt || '') : '빌드가 끝나지 않음 (다시 풀빌드 필요)'}`);
  const list = patchesOf(st, cur.versionCode);
  const last = list.slice(-1)[0];
  console.log(`패치: ${list.length}개${last ? ` · 마지막 P${last.patch} (${last.otaVersion}) ${last.published ? '발행됨 ' + last.publishedAt : '미발행'}${last.stopped ? ' · 중지됨' : ''}` : ''}`);
  const base = readJson(baselineFile(cur.versionCode), null);
  if (cur.status !== 'built' || !base) return;
  if (!inStore(st, cur.versionCode)) { console.log('출시 미확인 · OTA 생성 및 발행 잠금'); return; }
  const nd = nativeDiff(base.native, nativeFingerprint());
  console.log(nd.length ? `네이티브 변경 ${nd.length}건 → 패치 불가, 풀빌드 필요: ${nd.slice(0, 6).join(', ')}` : '네이티브 변경 없음 (패치 가능)');
  const { files: man } = otaSnapshot(cfg, cur, base);
  const ch = changedAgainst(man, base.files);
  console.log(`풀빌드 이후 바뀐 웹 파일: ${ch.length}개, ${kb(ch.reduce((s, n) => s + fileSize(cfg, n), 0))}`);
  ch.slice(0, 15).forEach((n) => console.log(`  ${base.files[n] ? '수정' : '추가'} ${n}`));
  if (ch.length > 15) console.log(`  ... 외 ${ch.length - 15}개`);
  const dirty = gitDirtyCount();
  if (dirty > 0) console.log(`git 미커밋 변경: ${dirty}건`);
}

async function cmdFull() {
  const cfg = loadConfig();
  const st = loadState();
  const pv = platformVersion(cfg);
  const lastFull = st.fulls.slice(-1)[0];
  const rebuilding = st.current && st.current.status === 'building';
  const defCode = rebuilding ? st.current.versionCode : (lastFull ? Math.max(lastFull.versionCode, pv.versionCode) + 1 : pv.versionCode);
  const defName = rebuilding ? st.current.versionName : (lastFull ? bumpPatchDigit(lastFull.versionName) : pv.versionName);

  console.log('== 풀빌드 (APK + AAB) ==');
  const checks = [];
  const jdk = findJdk21();
  const sdk = findAndroidSdk();
  const ids = gradleIds();
  const capId = readJson(path.join(ROOT, 'capacitor.config.json'), {}).appId;
  checks.push([fs.existsSync(path.join(ROOT, 'android', 'keystore.properties')), 'android/keystore.properties (서명 키 설정)']);
  checks.push([!!jdk, `JDK 21 ${jdk || '없음'}`]);
  checks.push([!!sdk, `Android SDK ${sdk || '없음'}`]);
  checks.push([ids.applicationId === cfg.packageId && capId === cfg.packageId, `패키지 이름 일치 (gradle ${ids.applicationId}, capacitor ${capId}, 설정 ${cfg.packageId})`]);
  checks.forEach(([ok, label]) => console.log(`${ok ? '  [OK] ' : '  [X]  '}${label}`));
  const dirty = gitDirtyCount();
  if (dirty > 0) console.log(`  [주의] git 미커밋 변경 ${dirty}건. 빌드 뒤 커밋해야 나중에 이 빌드 내용을 다시 만들 수 있습니다.`);
  if (checks.some(([ok]) => !ok)) fail('빌드 준비가 안 되었습니다. [X] 항목을 해결하세요.');

  const versionName = opt('--version') || await ask('versionName', defName);
  const versionCode = Number(opt('--code') || await ask('versionCode (Play Console에 올라간 최신 값보다 커야 합니다)', defCode));
  if (!/^\d+\.\d+\.\d+$/.test(versionName)) fail('versionName은 1.2.3 형식이어야 합니다');
  if (!Number.isInteger(versionCode) || versionCode < 1) fail('versionCode는 1 이상의 정수여야 합니다');
  if (lastFull && versionCode < lastFull.versionCode) fail(`versionCode는 마지막 풀빌드(${lastFull.versionCode})보다 작을 수 없습니다`);
  if (lastFull && versionCode === lastFull.versionCode) {
    console.log(`[안내] 같은 버전코드(vc${versionCode})로 재빌드합니다. 출력 파일명에 시각이 붙어 기존 파일과 겹치지 않습니다.`);
  }
  if (st.fulls.some((f) => f.versionName === versionName)) {
    console.log(`[안내] 기존 versionName(${versionName})으로 재빌드합니다.`);
  }

  console.log(`\n빌드할 버전: ${versionName} (versionCode ${versionCode})`);
  console.log('순서: 버전 반영 → 빌드 → precheck → cap sync → gradle assembleRelease bundleRelease → 기준선 기록');
  if (flag('--dry-run')) { console.log('\n--dry-run: 여기서 멈춥니다. 바뀐 것은 없습니다.'); return; }
  if (!(await confirm('풀빌드를 시작할까요?'))) { console.log('취소했습니다.'); return; }

  await checkRebuild(st, cfg, versionCode);
  st.current = { versionName, versionCode, patch: 0, status: 'building', startedAt: now() };
  saveState(st);
  const cmds = cfg.commands || {};
  runConfigured(cmds.syncVersion, ['--set', versionName, String(versionCode)]);
  runConfigured(cmds.build);
  runConfigured(cmds.precheck);

  const env = { ...process.env, JAVA_HOME: jdk, ANDROID_HOME: sdk, PATH: `${path.join(jdk, 'bin')}${path.delimiter}${path.join(sdk, 'platform-tools')}${path.delimiter}${process.env.PATH}` };
  // Exclude staged OTA files (<webDir>/ota) from APK during cap sync.
  const otaDir = pagesOtaDir(cfg);
  const hold = path.join(OUT, '_hold_ota');
  const moved = fs.existsSync(otaDir);
  if (moved) { fs.mkdirSync(OUT, { recursive: true }); if (fs.existsSync(hold)) fail(`${rel(hold)} 가 남아 있습니다. ${rel(otaDir)} 로 되돌린 뒤 다시 실행하세요.`); fs.renameSync(otaDir, hold); }
  try {
    run('npx', ['cap', 'sync', 'android'], { env });
  } finally {
    if (moved) fs.renameSync(hold, otaDir);
  }
  for (const f of [APK_OUT, AAB_OUT]) if (fs.existsSync(f)) fs.rmSync(f);
  const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
  run(gradlew, ['assembleRelease', 'bundleRelease'], { cwd: path.join(ROOT, 'android'), env });
  if (!fs.existsSync(APK_OUT) || !fs.existsSync(AAB_OUT)) fail('APK 또는 AAB가 만들어지지 않았습니다.');

  const kst = new Date(Date.now() + 9 * 3600 * 1000).toISOString();
  const day = kst.slice(0, 10).replace(/-/g, '');
  const hhmm = kst.slice(11, 16).replace(/:/g, '');
  const outDir = resolveOutputDir(cfg);
  fs.mkdirSync(outDir, { recursive: true });
  const titleSlug = String(cfg.appTitle || 'app').replace(/[^A-Za-z0-9._-]+/g, '_');
  let stem = `${titleSlug}_release_${day}_${hhmm}_v${versionName}_vc${versionCode}`;
  for (let i = 2; fs.existsSync(path.join(outDir, stem + '.apk')) || fs.existsSync(path.join(outDir, stem + '.aab')); i++) stem = `${titleSlug}_release_${day}_${hhmm}_v${versionName}_vc${versionCode}_${i}`;
  const apk = path.join(outDir, stem + '.apk');
  const aab = path.join(outDir, stem + '.aab');
  fs.copyFileSync(APK_OUT, apk);
  fs.copyFileSync(AAB_OUT, aab);

  const info = apkInfo(apk);
  if (info.versionCode !== versionCode || info.versionName !== versionName || info.packageId !== cfg.packageId) {
    fail(`만든 APK의 값이 다릅니다: ${info.packageId} ${info.versionName} (${info.versionCode}). 기대 ${cfg.packageId} ${versionName} (${versionCode})`);
  }
  const mismatch = changedAgainst(withCapacitorFiles(webManifest(cfg), info.files), info.files);
  recordFull(st, cfg, info, rel(apk), rel(aab));
  runConfigured(cmds.syncVersion, ['--check']);

  console.log('\n== 풀빌드 완료 ==');
  console.log(`APK: ${rel(apk)}\nAAB: ${rel(aab)}`);
  console.log(`APK 확인: ${info.packageId} ${info.versionName} (versionCode ${info.versionCode})`);
  console.log(`기준선: ${rel(baselineFile(versionCode))} (웹 파일 ${Object.keys(info.files).length}개)`);
  if (mismatch.length) console.log(`[주의] APK와 ${webDirRel(cfg)}가 다른 파일 ${mismatch.length}개: ${mismatch.slice(0, 5).join(', ')}`);
  console.log('다음: 1) 바뀐 파일 커밋  2) 웹 배포로 서버·웹 버전 맞추기  3) Play Console에 AAB 업로드');
  await offerInstall(cfg, apk, sdk);
}

async function offerInstall(cfg, apk, sdk) {
  const adbBin = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const adb = sdk && path.join(sdk, 'platform-tools', adbBin);
  if (!adb || !fs.existsSync(adb) || !process.stdin.isTTY) return;
  const devs = spawnSync(adb, ['devices'], { encoding: 'utf8' }).stdout.split('\n').slice(1).filter((l) => /\tdevice\b/.test(l));
  if (!devs.length) return;
  if (!/^y/i.test(await ask(`연결된 기기 ${devs[0].split('\t')[0]}에 설치하고 실행할까요? (Y/N)`, 'N'))) return;
  run(adb, ['install', '-r', apk]);
  spawnSync(adb, ['shell', 'monkey', '-p', cfg.packageId, '-c', 'android.intent.category.LAUNCHER', '1'], { stdio: 'ignore' });
}

function requireBuilt(st, cfg) {
  const cur = otaTarget(st);
  if (st.current?.status !== 'built' || cur?.status !== 'built') fail('완료된 풀빌드가 없습니다. 먼저 풀빌드를 하세요.');
  const pv = platformVersion(cfg);
  if (pv.versionName !== st.current.versionName || pv.versionCode !== st.current.versionCode) fail('코드 버전과 작업본 풀빌드가 다릅니다.');
  const base = readJson(baselineFile(cur.versionCode), null);
  if (!base) fail(`기준선 파일이 없습니다: ${rel(baselineFile(cur.versionCode))}`);
  if (base.versionCode !== cur.versionCode || base.versionName !== cur.versionName) fail('OTA 대상과 기준선이 다릅니다.');
  if (flag('--expected-patch') && String(patchesOf(st, cur.versionCode).at(-1)?.patch || 0) !== opt('--expected-patch')) {
    fail('패치 이력이 변경됐습니다. 대시보드를 새로고침하세요.');
  }
  return { cur, base };
}

function stagePatch(cfg, id, manifest, names, fromStore, overrides = new Map()) {
  const webRoot = webDirAbs(cfg);
  const otaDir = pagesOtaDir(cfg);
  const upload = path.join(OUT, 'patches', id, 'upload', 'h');
  fs.mkdirSync(upload, { recursive: true });
  fs.mkdirSync(STORE, { recursive: true });
  const hashes = [...new Set(names.map((n) => manifest[n]))];
  for (const h of hashes) {
    const inStore = path.join(STORE, h);
    if (!fs.existsSync(inStore)) {
      if (fromStore) fail(`내용 저장소에 ${h.slice(0, 12)}… 가 없습니다. git에서 그 시점을 받아 패치를 다시 만드세요.`);
      const name = names.find((n) => manifest[n] === h);
      if (overrides.has(name)) fs.writeFileSync(inStore, overrides.get(name));
      else fs.copyFileSync(path.join(webRoot, name), inStore);
    }
    if (sha256(fs.readFileSync(inStore)) !== h) fail(`패치 저장소 해시 불일치: ${h}`);
    fs.copyFileSync(inStore, path.join(upload, h));
    if (cfg.upload === 'pages') {
      fs.mkdirSync(path.join(otaDir, 'h'), { recursive: true });
      fs.copyFileSync(inStore, path.join(otaDir, 'h', h));
    }
  }
  return { upload, hashes };
}

function writePatch(cfg, st, cur, n, kind, manifest, changed, extra) {
  const id = `${cur.versionCode}-p${n}`;
  const otaVersion = otaName(cur.versionName, n);
  const bytes = changed.reduce((s, name) => s + (fs.existsSync(path.join(STORE, manifest[name])) ? fs.statSync(path.join(STORE, manifest[name])).size : fileSize(cfg, name)), 0);
  writeJson(patchFile(cur.versionCode, n), { versionCode: cur.versionCode, patch: n, otaVersion, kind, createdAt: now(), changed, files: manifest, ...extra });
  const body = adminBody(cfg, cur.versionCode, otaVersion, manifest);
  writeJson(path.join(OUT, 'patches', id, 'admin_body.json'), body);
  fs.writeFileSync(path.join(OUT, 'patches', id, 'changes.txt'), changed.join('\n') + '\n', 'utf8');
  const exportDir = path.join(resolveOutputDir(cfg), 'patches', id);
  try {
    fs.mkdirSync(exportDir, { recursive: true });
    fs.cpSync(path.join(OUT, 'patches', id), exportDir, { recursive: true, force: true });
  } catch (e) { console.warn(`[경고] 패치 사본 복사 실패 (${exportDir}): ${e.message}`); }
  st.patches.push({ versionCode: cur.versionCode, patch: n, otaVersion, kind, createdAt: now(), files: changed.length, bytes, published: false, exportDir, ...extra });
  cur.patch = n;
  saveState(st);
  recordPipelineEvent(kind === 'rollback' ? 'rollback' : 'patch', `vc${cur.versionCode} ${kind === 'rollback' ? '되돌리기 패치' : 'OTA 패치'} P${n} (${otaVersion}, ${changed.length}파일)`, { versionCode: cur.versionCode, patch: n, otaVersion, files: changed.length, bytes });
  return { id, otaVersion, bytes };
}

function nextSteps(cfg, id) {
  console.log('\n다음 순서:');
  console.log('  2. Git 올리기 (모든 대상 패치 생성 후 한 번)');
  if (cfg.upload === 'pages') console.log('  3. 테스트 서버 배포 → 동작 확인 → 라이브 서버 배포');
  else console.log(`  3. ota_out/patches/${id}/upload/h/ 파일을 ${cfg.fileBase}h/ 에 업로드`);
  console.log('  4. 대상별 라이브 OTA 파일 확인 → 발행');
}

async function cmdPatch() {
  const cfg = loadConfig();
  const st = loadState();
  const { cur, base } = requireBuilt(st, cfg);
  requireStore(st, cur.versionCode);
  const nd = nativeDiff(base.native, nativeFingerprint());
  if (nd.length) fail(`네이티브 변경이 있어 패치로 내보낼 수 없습니다. 풀빌드가 필요합니다:\n  ${nd.slice(0, 10).join('\n  ')}`);

  const cmds = cfg.commands || {};
  if (!TEST_MODE) runConfigured(cmds.build);
  const n = nextNumber(st, cur.versionCode);
  if (!TEST_MODE) runConfigured(cmds.precheck);
  const { files: manifest, overrides } = otaSnapshot(cfg, cur, base, n);
  const changed = changedAgainst(manifest, base.files);
  const last = patchesOf(st, cur.versionCode).slice(-1)[0];
  const lastFiles = last ? (readJson(patchFile(cur.versionCode, last.patch), {}).files || {}) : base.files;
  const sinceLast = webChangesSince(manifest, lastFiles, cfg);
  if (!sinceLast.length) {
    console.log(last ? `직전 패치 P${last.patch}와 내용이 같습니다. 패치를 만들지 않았습니다.` : '풀빌드 이후 바뀐 웹 파일이 없습니다. 패치를 만들지 않았습니다.');
    return;
  }

  const targetSize = (name) => overrides.get(name)?.length ?? fileSize(cfg, name);
  const bytes = changed.reduce((s, x) => s + targetSize(x), 0);
  console.log(`\n== 패치 P${n} (${otaName(cur.versionName, n)}) · 대상 APK ${cur.versionName} (${cur.versionCode}) ==`);
  console.log(`기기가 받을 파일: ${changed.length}개, ${kb(bytes)} (직전 패치 대비 바뀐 파일 ${sinceLast.length}개)`);
  changed.slice(0, 30).forEach((x) => console.log(`  ${base.files[x] ? '수정' : '추가'} ${x} (${kb(targetSize(x))})`));
  if (changed.length > 30) console.log(`  ... 외 ${changed.length - 30}개`);
  const removed = Object.keys(base.files).filter((x) => !(x in manifest));
  if (removed.length) console.log(`  삭제 ${removed.length}개: ${removed.slice(0, 5).join(', ')}`);
  if (!(await confirm('이 패치를 만들까요?'))) { console.log('취소했습니다.'); return; }

  const id = `${cur.versionCode}-p${n}`;
  stagePatch(cfg, id, manifest, changed, false, overrides);
  writePatch(cfg, st, cur, n, 'patch', manifest, changed, {});
  if (cur === st.current) runConfigured(cmds.syncVersion);
  console.log(`\n패치 P${n} 준비 완료: ota_out/patches/${id}/ (${changed.length}개, ${kb(bytes)})`);
  nextSteps(cfg, id);
}

async function cmdRollback() {
  const cfg = loadConfig();
  const st = loadState();
  const { cur, base } = requireBuilt(st, cfg);
  requireStore(st, cur.versionCode);
  const target = argv[1];
  if (!target) fail('되돌릴 대상을 주세요: base (풀빌드 내용) 또는 패치 번호');
  let files;
  if (target === 'base') files = base.files;
  else {
    const t = readJson(patchFile(cur.versionCode, Number(target)), null);
    if (!t || !patchesOf(st, cur.versionCode).some((p) => p.patch === Number(target))) fail(`패치 P${target} 기록이 없습니다.`);
    files = t.files;
  }
  const n = nextNumber(st, cur.versionCode);
  const changed = changedAgainst(files, base.files);
  console.log(`\n== 되돌리기: ${target === 'base' ? '풀빌드 내용' : 'P' + target + ' 내용'}을 새 패치 P${n} (${otaName(cur.versionName, n)})로 만듭니다 ==`);
  console.log(`기기가 받을 파일: ${changed.length}개${target === 'base' ? ' (APK에 모두 있어 내려받을 것이 없습니다)' : ''}`);
  console.log('화면 표기는 되돌린 내용의 패치 번호를 보여줍니다 (풀빌드 내용이면 패치 표기 없음).');
  if (!(await confirm('되돌리기 패치를 만들까요?'))) { console.log('취소했습니다.'); return; }
  const id = `${cur.versionCode}-p${n}`;
  stagePatch(cfg, id, files, changed, true);
  writePatch(cfg, st, cur, n, 'rollback', files, changed, { rollbackTo: target });
  if (cur === st.current) runConfigured((cfg.commands || {}).syncVersion);
  console.log(`\n되돌리기 패치 P${n} 준비 완료: ota_out/patches/${id}/`);
  nextSteps(cfg, id);
}

async function adminKey(cfg) {
  const envName = adminKeyEnvName(cfg);
  const k = process.env[envName] || process.env.RELEASE_ADMIN_KEY || await askHidden('ADMIN_KEY 입력 (화면에 보이지 않음): ');
  if (!k) fail(`ADMIN_KEY가 없습니다. 환경 변수 ${envName}를 쓰거나 터미널에서 입력하세요.`);
  return k;
}
async function postJson(url, body, headers = {}, signal) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* not json */ }
  return { status: res.status, data, text };
}
async function deviceCheck(cfg, code) {
  return postJson(`${cfg.apiBase}/api/ota/updates`, { platform: 'android', app_id: cfg.packageId, version_name: 'builtin', version_code: String(code), device_id: 'release-tool-check' }, {}, AbortSignal.timeout(15000));
}

async function verifyUploaded(cfg, uploads, verifiedSizes) {
  let pending = [...uploads];
  let failures = [];
  for (const delay of [0, 1000, 2000]) {
    if (delay) {
      console.log(`  파일 ${pending.length}개 재확인 (${delay / 1000}초 후)`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    failures = [];
    for (let i = 0; i < pending.length; i += 8) {
      const results = await Promise.all(pending.slice(i, i + 8).map(async ([hash, name]) => {
        try {
          const res = await fetch(`${cfg.fileBase}h/${hash}`, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
          if (!res.ok) {
            await res.body?.cancel();
            return { hash, name, reason: `HTTP ${res.status}` };
          }
          const bytes = Buffer.from(await res.arrayBuffer());
          if (sha256(bytes) !== hash) return { hash, name, reason: '내용 다름' };
          verifiedSizes.set(hash, bytes.length);
        } catch (e) {
          return { hash, name, reason: `연결 실패 (${e.cause?.code || e.message})` };
        }
      }));
      failures.push(...results.filter(Boolean));
    }
    if (!failures.length) break;
    pending = failures.map(({ hash, name }) => [hash, name]);
  }
  return failures;
}

async function checkPatchUpload(cfg, cur, last, totalSteps) {
  const id = `${cur.versionCode}-p${last.patch}`;
  const body = readJson(path.join(OUT, 'patches', id, 'admin_body.json'), null);
  if (!body) fail(`발행 본문이 없습니다: ota_out/patches/${id}/admin_body.json`);
  const record = readJson(patchFile(cur.versionCode, last.patch), null);
  if (body.versionCode !== cur.versionCode || body.version !== last.otaVersion || !body.enabled ||
      record?.versionCode !== cur.versionCode || record.patch !== last.patch || record.otaVersion !== last.otaVersion ||
      JSON.stringify(body.manifest) !== JSON.stringify(adminBody(cfg, cur.versionCode, last.otaVersion, record.files).manifest)) {
    fail('선택한 버전과 발행 본문 또는 패치 이력이 다릅니다.');
  }
  if (body.fileBase !== cfg.fileBase) fail(`패치를 만들 때의 주소(${body.fileBase})와 지금 설정(${cfg.fileBase})이 다릅니다. 패치를 다시 만드세요.`);
  const baseFiles = readJson(baselineFile(cur.versionCode), {}).files || {};
  const files = Object.fromEntries(body.manifest.map((f) => [f.file_name, f.file_hash]));
  const uploads = new Map(changedAgainst(files, baseFiles).map((name) => [files[name], name]));

  console.log(`1/${totalSteps} 서버 OTA 경로 확인 (${cfg.apiBase})`);
  const probe = await deviceCheck(cfg, cur.versionCode).catch((e) => fail(`서버 OTA 경로에 연결하지 못했습니다 (${e.cause?.code || e.message}). 서버 상태를 확인한 후 다시 검사하세요.`));
  if (probe.status !== 200 || !probe.data || (probe.data.version === undefined && probe.data.message === undefined)) fail(`서버 OTA 경로가 응답하지 않았습니다 (HTTP ${probe.status}). 라이브 배포 상태를 확인하세요.`);
  console.log(`2/${totalSteps} 올라간 파일 확인: ${uploads.size}개 (${cfg.fileBase}h/)`);
  const verifiedSizes = new Map();
  const bad = await verifyUploaded(cfg, uploads, verifiedSizes);
  if (bad.length) {
    const details = bad.slice(0, 10).map(({ hash, name, reason }) => `${name} (${hash.slice(0, 12)}…) ${reason}`);
    fail(`올라가지 않았거나 다른 파일 ${bad.length}개. ${cfg.upload === 'pages' ? '라이브 웹 배포를 확인한 뒤 다시 검사하세요.' : '업로드 폴더를 확인한 뒤 다시 검사하세요.'}\n  ${details.join('\n  ')}`);
  }
  // Keep stored patch bodies compatible. Only the outgoing manifest gets verified byte counts.
  for (const file of body.manifest) {
    if (verifiedSizes.has(file.file_hash)) file.file_size = verifiedSizes.get(file.file_hash);
  }
  console.log(`P${last.patch} 업로드 확인 완료: ${uploads.size}/${uploads.size}개 해시 일치`);
  return { body, liveVersion: probe.data.version };
}

async function cmdVerifyPatch() {
  const cfg = loadConfig();
  const st = loadState();
  const { cur } = requireBuilt(st, cfg);
  const last = patchesOf(st, cur.versionCode).at(-1);
  if (!last) fail('확인할 패치가 없습니다. 먼저 패치를 만드세요.');
  const { liveVersion } = await checkPatchUpload(cfg, cur, last, 2);
  console.log(`라이브 앱 안내 버전: ${liveVersion || '현재 제공 중인 패치 없음'} · 발행 상태 변경 없음`);
}

async function cmdPublish() {
  const cfg = loadConfig();
  const st = loadState();
  const { cur, base } = requireBuilt(st, cfg);
  requireStore(st, cur.versionCode);
  const last = patchesOf(st, cur.versionCode).at(-1);
  if (!last) fail('발행할 패치가 없습니다. 먼저 패치를 만드세요.');
  if (last.published && !last.stopped && !flag('--force')) { console.log(`P${last.patch}는 이미 발행했습니다 (${last.publishedAt}). 다시 보내려면 --force`); return; }
  if (last.kind !== 'rollback' && nativeDiff(base.native, nativeFingerprint()).length) fail('네이티브 변경이 있어 OTA 발행을 중단합니다.');
  if (last.kind !== 'rollback' && (!last.published || last.stopped)) {
    const previous = readJson(patchFile(cur.versionCode, last.patch), {}).files;
    if (!previous) fail(`P${last.patch} 파일 목록이 없습니다. 최신 소스로 OTA 패치를 다시 만드세요.`);
    const { files: manifest } = otaSnapshot(cfg, cur, base, last.patch);
    const diff = webChangesSince(manifest, previous, cfg);
    if (diff.length) fail(`P${last.patch} 생성 후 웹 파일 ${diff.length}개가 바뀌었습니다. 최신 소스로 OTA 패치를 다시 만드세요.`);
  }

  console.log(`== 발행: P${last.patch} (${last.otaVersion}) → versionCode ${cur.versionCode} 기기 ==`);
  const { body } = await checkPatchUpload(cfg, cur, last, 4);
  if (!(await confirm(`versionCode ${cur.versionCode} 기기에 P${last.patch}를 발행할까요?`))) { console.log('취소했습니다.'); return; }
  console.log('3/4 서버에 발행');
  const key = await adminKey(cfg);
  const r = await postJson(`${cfg.apiBase}/api/admin/ota/config`, body, { 'x-admin-key': key });
  if (r.status === 401) fail('ADMIN_KEY가 맞지 않습니다.');
  if (r.status !== 200 || !r.data || !r.data.ok) fail(`발행 실패 (HTTP ${r.status}): ${r.text.slice(0, 200)}`);
  console.log('4/4 기기 입장에서 다시 확인');
  const check = await deviceCheck(cfg, cur.versionCode);
  if (!check.data || check.data.version !== last.otaVersion || !Array.isArray(check.data.manifest) || check.data.manifest.length !== body.manifest.length ||
      check.data.manifest.some((file, i) => file.file_name !== body.manifest[i].file_name || file.file_hash !== body.manifest[i].file_hash)) {
    fail(`발행은 됐지만 기기 확인 응답이 예상과 다릅니다: ${check.text.slice(0, 200)}`);
  }
  last.published = true;
  last.publishedAt = now();
  delete last.stopped;
  saveState(st);
  recordPipelineEvent('publish', `OTA 패치 P${last.patch} 발행 (vc${cur.versionCode})`, { patch: last.patch, otaVersion: last.otaVersion, versionCode: cur.versionCode });
  console.log(`\n발행 완료: versionCode ${cur.versionCode} 기기는 앱을 다시 열거나 백그라운드로 보냈다가 돌아올 때 P${last.patch}를 받습니다.`);
}

async function cmdStop() {
  const cfg = loadConfig();
  const st = loadState();
  const { cur } = requireBuilt(st, cfg);
  if (!(await confirm(`versionCode ${cur.versionCode} 기기에 대한 패치 발행을 멈출까요? (이미 받은 기기는 받은 내용을 계속 씁니다)`))) { console.log('취소했습니다.'); return; }
  const key = await adminKey(cfg);
  const r = await postJson(`${cfg.apiBase}/api/admin/ota/config`, { enabled: false, versionCode: cur.versionCode }, { 'x-admin-key': key });
  if (r.status !== 200 || !r.data || !r.data.ok) fail(`중지 실패 (HTTP ${r.status}): ${r.text.slice(0, 200)}`);
  const check = await deviceCheck(cfg, cur.versionCode);
  if (!check.data || check.data.url) fail(`중지했지만 서버가 아직 패치를 안내합니다: ${check.text.slice(0, 200)}`);
  const last = patchesOf(st, cur.versionCode).filter((p) => p.published).at(-1);
  if (last) { last.stopped = now(); saveState(st); }
  recordPipelineEvent('stop', `OTA 패치 중지 (vc${cur.versionCode})`, { versionCode: cur.versionCode });
  console.log('중지 완료: 새로 패치를 받는 기기가 없습니다. 되돌리려면 rollback 후 publish 하세요.');
}

function cmdHistory() {
  const st = loadState();
  console.log('== 풀빌드 ==');
  if (!st.fulls.length) console.log('  (없음)');
  st.fulls.forEach((f) => console.log(`  ${f.versionName} (${f.versionCode})  ${f.builtAt}  ${f.aab}`));
  console.log('== 패치 ==');
  if (!st.patches.length) console.log('  (없음)');
  st.patches.forEach((p) => console.log(`  [${p.versionCode}] P${p.patch} ${p.otaVersion}  ${p.kind === 'rollback' ? '되돌리기(' + p.rollbackTo + ') ' : ''}파일 ${p.files}개 ${kb(p.bytes || 0)}  ${p.published ? '발행 ' + p.publishedAt : '미발행'}${p.stopped ? ' · 중지 ' + p.stopped : ''}`));
}

async function cmdAdoptApk() {
  const cfg = loadConfig();
  const st = loadState();
  const file = argv[1];
  if (!file || !fs.existsSync(file)) fail('사용법: adopt-apk <APK 파일> [AAB 파일]');
  const aabFile = argv[2] && fs.existsSync(argv[2]) ? argv[2] : null;
  const info = apkInfo(file);
  const pv = platformVersion(cfg);
  console.log(`APK: ${info.packageId} ${info.versionName} (versionCode ${info.versionCode}) · 웹 파일 ${Object.keys(info.files).length}개`);
  if (info.packageId !== cfg.packageId) fail(`패키지가 다릅니다 (설정 ${cfg.packageId})`);
  if (info.versionCode !== pv.versionCode || info.versionName !== pv.versionName) fail(`APK 버전이 코드 버전(${pv.versionName}/${pv.versionCode})와 다릅니다.`);
  const lastFull = st.fulls.filter((f) => f.versionCode !== info.versionCode).slice(-1)[0];
  if (lastFull && info.versionCode <= lastFull.versionCode) fail(`versionCode는 마지막 풀빌드(${lastFull.versionCode})보다 커야 합니다`);
  const diff = changedAgainst(withCapacitorFiles(webManifest(cfg), info.files), info.files);
  if (diff.length) console.log(`[주의] APK와 지금 ${webDirRel(cfg)}가 다른 파일 ${diff.length}개: ${diff.slice(0, 5).join(', ')} (다음 패치에 들어갑니다)`);
  console.log('[주의] 네이티브 지문은 지금 android/ 폴더로 기록합니다. 이 APK를 만든 뒤 android/를 바꿨다면 받아들이지 마세요.');
  if (!(await confirm('이 APK를 현재 풀빌드로 기록할까요?'))) { console.log('취소했습니다.'); return; }
  await checkRebuild(st, cfg, info.versionCode);
  recordFull(st, cfg, info, rel(path.resolve(file)), aabFile ? rel(path.resolve(aabFile)) : null);
  runConfigured((cfg.commands || {}).syncVersion);
  console.log(`기록 완료: ${rel(baselineFile(info.versionCode))}`);
}

function cmdInspectApk() {
  const cfg = loadConfig();
  const file = argv[1];
  if (!file || !fs.existsSync(file)) fail('사용법: inspect-apk <APK 파일>');
  const { files, apkSha256, packageId, versionName, versionCode } = apkInfo(file);
  const man = webManifest(cfg);
  const changed = changedAgainst(man, files);
  const missing = Object.keys(files).filter((n) => !(n in man));
  console.log(`APK: ${file}\n  ${packageId} ${versionName} (versionCode ${versionCode}) · sha256 ${apkSha256.slice(0, 16)}… · 웹 파일 ${Object.keys(files).length}개`);
  console.log(`지금 ${webDirRel(cfg)} 대비: 다른/새 파일 ${changed.length}개 (${kb(changed.reduce((s, n) => s + fileSize(cfg, n), 0))}), ${webDirRel(cfg)}에 없는 파일 ${missing.length}개`);
  changed.slice(0, 20).forEach((n) => console.log(`  ${files[n] ? '수정' : '추가'} ${n}`));
  missing.slice(0, 10).forEach((n) => console.log(`  APK에만 있음 ${n}`));
}

async function cmdGitPush() {
  const cfg = loadConfig();
  const branch = gitOut(['branch', '--show-current']) || 'HEAD';
  const dirty = gitDirtyCount();
  const upstream = gitOut(['rev-parse', '--abbrev-ref', '@{u}']);
  const unpushed = upstream ? (Number(gitOut(['rev-list', '@{u}..HEAD', '--count'])) || 0) : (Number(gitOut(['rev-list', 'HEAD', '--count'])) || 0);
  if (dirty === 0 && unpushed === 0) {
    console.log('올릴 변경 사항이나 미푸시 커밋이 없습니다.');
    return;
  }
  console.log(`[1/3] precheck 검증 중... (브랜치: ${branch})`);
  if (!TEST_MODE) runConfigured((cfg.commands || {}).precheck);
  let msg = (opt('--msg') || '').replace(/[\r\n"]/g, ' ').trim();
  if (dirty > 0) {
    if (!msg) {
      const kst = new Date(Date.now() + 9 * 3600 * 1000).toISOString();
      msg = `${cfg.appTitle || 'App'} release update ${kst.slice(0, 10)} ${kst.slice(11, 16)}`;
    }
    console.log(`[2/3] Git 커밋 중: "${msg}"`);
    run('git', ['add', '-A']);
    run('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=0', 'commit', '-m', msg]);
  } else {
    console.log(`[2/3] 새 변경 없음 (미푸시 커밋 ${unpushed}개 푸시)`);
    msg = gitOut(['log', '-1', '--pretty=%s']) || 'push';
  }
  console.log(`[3/3] 원격 브랜치(${branch}) 푸시 중...`);
  run('git', ['push', '-u', 'origin', 'HEAD']);
  recordPipelineEvent('git_push', `[${branch}] ${msg}`, { branch, dirtyCommitted: dirty });
  console.log(`\n[완료] GitHub(${branch}) 올리기 완료!`);
}

function withPagesInput(webDir, useInput, excludeList = ['server.py', 'test_harness.js', '__pycache__', '.wrangler']) {
  const source = path.resolve(ROOT, webDir);
  fs.mkdirSync(OUT, { recursive: true });
  const stage = fs.mkdtempSync(path.join(OUT, 'pages-upload-'));
  const excluded = new Set(Array.isArray(excludeList) ? excludeList : []);
  const skipped = [];
  try {
    fs.cpSync(source, stage, {
      recursive: true,
      filter(file) {
        const name = path.relative(source, file).replace(/\\/g, '/');
        if (!excluded.has(name)) return true;
        skipped.push(name);
        return false;
      }
    });
    if (skipped.length) console.log('Pages 업로드 제외: ' + skipped.sort().join(', '));
    return useInput(stage);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function deployPages(webDir, project, branch, excludeList) {
  withPagesInput(webDir, (stage) => run('npx', ['wrangler', 'pages', 'deploy', rel(stage), `--project-name=${project}`, `--branch=${branch}`, '--commit-dirty=true']), excludeList);
}

async function runCloudflareDeploy(kind, pagesOnly = false) {
  const cfg = loadConfig();
  const d = cfg.deploy || {};
  const project = d.pagesProject;
  if (!project) fail('release.config.json 의 deploy.pagesProject를 설정하세요.');
  const webDir = webDirRel(cfg);
  const branch = kind === 'live' ? (d.liveBranch || 'main') : (d.testBranch || 'test');
  const label = kind === 'live' ? '라이브 서버' : '테스트 서버';
  const targetUrl = kind === 'live' ? cfg.apiBase : (cfg.testApiBase || cfg.apiBase);
  const excludeList = d.excludeFromPages || ['server.py', 'test_harness.js', '__pycache__', '.wrangler'];
  if (pagesOnly) return deployPages(webDir, project, branch, excludeList);

  console.log(`[1/3] ${label} 배포 전 precheck 검증 중...`);
  if (!TEST_MODE) runConfigured((cfg.commands || {}).precheck);

  const workerCfg = d.workerConfig || '';
  if (workerCfg && fs.existsSync(path.join(ROOT, workerCfg))) {
    console.log(`[2/3] Worker 배포 중 (${workerCfg})...`);
    run('npx', ['wrangler', 'deploy', '--config', workerCfg]);
  } else {
    console.log('[2/3] 별도 Worker 없음 — 건너뜀');
  }

  console.log(`[3/3] Cloudflare Pages ${label} 배포 중 (project=${project}, branch=${branch})...`);
  deployPages(webDir, project, branch, excludeList);
  recordPipelineEvent(kind === 'live' ? 'deploy_live' : 'deploy_test', `${label} 배포 완료 (${branch})`, { url: targetUrl, branch, project });
  console.log(`\n[완료] ${label} 배포 완료: ${targetUrl}`);
}

async function cmdTestApk() {
  const cfg = loadConfig();
  const pv = platformVersion(cfg);
  const testApi = String(cfg.testApiBase || '').replace(/\/+$/, '');
  if (!testApi) fail('release.config.json 에 testApiBase가 없습니다.');
  const jdk = findJdk21();
  const sdk = findAndroidSdk();
  if (!jdk) fail('JDK를 찾지 못했습니다.');
  if (!sdk) fail('Android SDK를 찾지 못했습니다.');

  console.log('\n== 테스트 서버용 APK 빌드 ==');
  console.log(`대상 서버: ${testApi}`);
  console.log(`버전: ${pv.versionName} (versionCode ${pv.versionCode})`);
  console.log('안내: 라이브 기준선(release/state.json, baselines)은 건드리지 않습니다.');
  if (flag('--dry-run')) { console.log('\n--dry-run: 여기서 멈춥니다.'); return; }
  if (!(await confirm('테스트 서버용 APK를 빌드할까요?'))) { console.log('취소했습니다.'); return; }

  const cmds = cfg.commands || {};
  runConfigured(cmds.build);
  runConfigured(cmds.precheck);

  const capPath = path.join(ROOT, 'capacitor.config.json');
  const biRel = buildInfoRel(cfg);
  const buildInfoPath = biRel ? path.join(webDirAbs(cfg), biRel) : null;
  const origCap = fs.readFileSync(capPath, 'utf8');
  const origBuildInfo = buildInfoPath && fs.existsSync(buildInfoPath) ? fs.readFileSync(buildInfoPath, 'utf8') : null;

  const env = { ...process.env, JAVA_HOME: jdk, ANDROID_HOME: sdk, PATH: `${path.join(jdk, 'bin')}${path.delimiter}${path.join(sdk, 'platform-tools')}${path.delimiter}${process.env.PATH}` };
  const otaDir = pagesOtaDir(cfg);
  const hold = path.join(OUT, '_hold_ota');
  const moved = fs.existsSync(otaDir);
  if (moved) { fs.mkdirSync(OUT, { recursive: true }); if (fs.existsSync(hold)) fail(`${rel(hold)} 가 남아 있습니다.`); fs.renameSync(otaDir, hold); }

  try {
    const capCfg = JSON.parse(origCap);
    capCfg.plugins = capCfg.plugins || {};
    capCfg.plugins.CapacitorUpdater = {
      ...(capCfg.plugins.CapacitorUpdater || {}),
      updateUrl: `${testApi}/api/ota/updates`,
      channelUrl: `${testApi}/api/ota/channel`
    };
    fs.writeFileSync(capPath, JSON.stringify(capCfg, null, 2) + '\n', 'utf8');

    if (buildInfoPath) {
      const gv = buildInfoVar(cfg);
      const baseInfo = origBuildInfo || `var ${gv} = { versionName: '${pv.versionName}', versionCode: ${pv.versionCode}, patch: 0 };\n`;
      fs.writeFileSync(
        buildInfoPath,
        `${baseInfo.trimEnd()}\n${gv}.env = 'test';\n${gv}.apiOrigin = '${testApi}';\n`,
        'utf8'
      );
    }

    run('npx', ['cap', 'sync', 'android'], { env });
    if (fs.existsSync(APK_OUT)) fs.rmSync(APK_OUT);
    const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
    run(gradlew, ['assembleRelease'], { cwd: path.join(ROOT, 'android'), env });
    if (!fs.existsSync(APK_OUT)) fail('테스트 APK가 만들어지지 않았습니다.');
  } finally {
    fs.writeFileSync(capPath, origCap, 'utf8');
    if (buildInfoPath && origBuildInfo !== null) fs.writeFileSync(buildInfoPath, origBuildInfo, 'utf8');
    if (moved) fs.renameSync(hold, otaDir);
    try { run('npx', ['cap', 'sync', 'android'], { env }); } catch (_) {}
  }

  const kst = new Date(Date.now() + 9 * 3600 * 1000).toISOString();
  const day = kst.slice(0, 10).replace(/-/g, '');
  const hhmm = kst.slice(11, 16).replace(/:/g, '');
  const outDir = resolveOutputDir(cfg);
  fs.mkdirSync(outDir, { recursive: true });
  const titleSlug = String(cfg.appTitle || 'app').replace(/[^A-Za-z0-9._-]+/g, '_');
  let stem = `${titleSlug}_test_${day}_${hhmm}_v${pv.versionName}_vc${pv.versionCode}`;
  for (let i = 2; fs.existsSync(path.join(outDir, stem + '.apk')); i++) stem = `${titleSlug}_test_${day}_${hhmm}_v${pv.versionName}_vc${pv.versionCode}_${i}`;
  const apk = path.join(outDir, stem + '.apk');
  fs.copyFileSync(APK_OUT, apk);

  recordPipelineEvent('test_apk', `테스트 APK v${pv.versionName} (vc${pv.versionCode}) → ${testApi}`, { versionName: pv.versionName, versionCode: pv.versionCode, apk: rel(apk), apiOrigin: testApi });
  console.log('\n== 테스트 서버용 APK 빌드 완료 ==');
  console.log(`APK: ${rel(apk)}`);
  console.log(`연결 서버: ${testApi}`);
  await offerInstall(cfg, apk, sdk);
}

async function cmdDeployTest() { return runCloudflareDeploy('test'); }
async function cmdDeployLive() { return runCloudflareDeploy('live'); }

const HELP = '사용법: node tools/release.cjs <status|git-push|deploy-test|deploy-live|test-apk|full|patch|verify-patch|publish|stop|rollback|history|adopt-apk|inspect-apk>';
if (require.main === module) {
  (async () => {
    const cmds = {
      status: cmdStatus,
      'git-push': cmdGitPush,
      'deploy-test': cmdDeployTest,
      'deploy-live': cmdDeployLive,
      'pages-test': () => runCloudflareDeploy('test', true),
      'pages-live': () => runCloudflareDeploy('live', true),
      'test-apk': cmdTestApk,
      'record-store': recordStore,
      full: cmdFull,
      patch: cmdPatch,
      publish: cmdPublish,
      'verify-patch': cmdVerifyPatch,
      stop: cmdStop,
      rollback: cmdRollback,
      history: cmdHistory,
      'adopt-apk': cmdAdoptApk,
      'inspect-apk': cmdInspectApk,
    };
    if (!cmds[CMD]) { console.log(HELP + '\nOTA 대상 선택: status, patch, verify-patch, publish, stop, rollback 뒤에 --target-code 6 (생략 시 출시 확인된 최신 코드 우선)'); return; }
    if (argv.some((arg) => arg.startsWith('--target-code='))) fail('대상은 --target-code 6 형식으로 지정하세요.');
    if (flag('--target-code') && !['status', 'patch', 'verify-patch', 'publish', 'stop', 'rollback'].includes(CMD)) fail('이 명령은 OTA 대상 선택을 지원하지 않습니다.');
    if (TEST_MODE) console.log(`[테스트 모드] ${ROOT} (build · precheck 생략)`);
    await cmds[CMD]();
  })().catch((e) => {
    // Let Windows finish closing fetch handles before Node exits.
    process.exitCode = 1;
    if (e instanceof Stop) console.error(`\n[멈춤] ${e.message}`);
    else console.error(e);
  });
}
module.exports = { checkRebuild, cmdStatus, cmdGitPush, cmdDeployTest, cmdDeployLive, cmdPatch, cmdVerifyPatch, cmdPublish, cmdStop, cmdRollback, cmdHistory, cmdAdoptApk, webManifest, nativeFingerprint, apkInfo, changedAgainst, withPagesInput, ROOT, TEST_MODE };
