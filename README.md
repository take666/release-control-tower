# Release Control Tower

> **Zero-dependency local web control tower & CLI** for orchestrating Git, Cloudflare Pages/Workers deployments, Capacitor Android builds (APK/AAB), and multi-version Web OTA patching & rollback — running safely on `127.0.0.1` with zero external runtime packages.

[![CI](https://github.com/take666/release-control-tower/actions/workflows/ci.yml/badge.svg)](https://github.com/take666/release-control-tower/actions/workflows/ci.yml)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-blue.svg)](#why-zero-dependency)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

![Release Control Tower Dashboard](docs/dashboard-preview.png)

---

## Why Release Control Tower?

Shipping hybrid mobile apps (Capacitor + Web + Edge backend) usually involves fragile shell scripts, accidental full rebuilds when only a JS/CSS file changed, or risky OTA pushes to the wrong `versionCode`.

**Release Control Tower** replaces ad-hoc scripts with a single auditable, zero-dependency Node.js toolkit that:

- **Automatically decides what needs to ship** — diffs native fingerprints (`android/`, `capacitor.config.json`, `package.json#dependencies`) vs. web assets (`SHA-256` manifest against the actual built APK) to tell you whether you need a **server-only deploy**, a **Web OTA patch**, or a **full APK/AAB rebuild**.
- **Parses real APKs natively** — includes a pure Node.js ZIP + binary `AndroidManifest.xml` (AXML) parser to verify `packageId`, `versionName`, `versionCode`, and embedded `assets/public/` hashes directly from the built artifact.
- **Supports multi-version Web OTA & instant rollback** — stage, verify live CDN/Pages file hashes with retries, publish per `versionCode`, stop active rollouts, or roll back to `base` or any prior patch number.
- **Hardened for local use** — binds strictly to `127.0.0.1`, generates a cryptographic per-session token (`crypto.randomBytes(24)` + `timingSafeEqual`), validates `Host` and `Origin` headers against DNS rebinding/CSRF, passes admin keys in child-process memory only (never written to disk or logs), and invokes an explicit command allowlist with no shell interpolation.
- **Built-in 5-language Dashboard UI** — instant header language switcher with automatic browser locale detection for **English, 한국어, 日本語, 简体中文, and 繁體中文**.

---

## Architecture

```text
+-----------------------------------------------------------------------+
|  Browser UI (tools/release_dashboard.html)                            |
|  - Automatic release verdict banner (Full / OTA / Server-only / Clean)|
|  - 4-step pipeline: OTA Patch -> Git Push -> Test/Live Deploy -> Pub  |
|  - Multi-version OTA selector, rollback, live log stream, history     |
+-------------------------------+---------------------------------------+
                                | HTTP (127.0.0.1 only)
                                | ?t=<session-token> & x-release-token
                                | Host & Origin validation
                                v
+-----------------------------------------------------------------------+
|  Local Control Server (tools/release_dashboard.cjs)                   |
|  - Zero npm dependencies (Node.js http/fs/path/crypto/child_process)  |
|  - Allowlisted command dispatcher (spawn without shell)               |
|  - Memory-only admin key injection (RELEASE_ADMIN_KEY)                |
|  - Optional live /api/content & Google Sheet sync inspector           |
+-------------------------------+---------------------------------------+
                                | spawn(node, [tools/release.cjs, ...])
                                v
+-----------------------------------------------------------------------+
|  Config-Driven Release CLI (tools/release.cjs)                        |
|  - Reads release/release.config.json                                  |
|  - Native fingerprint + APK AXML/ZIP baseline extractor               |
|  - Content-addressed OTA staging (SHA-256) & live hash verification   |
|  - Git commit/push, Cloudflare Pages/Workers, Gradle APK/AAB builds   |
+-----------------------------------------------------------------------+
```

---

## Quick Start

### Requirements
- **Node.js 18+** (tested on Node 20 and Node 22)
- Zero `npm install` needed — no runtime dependencies.

### 1. Clone & configure

```bash
git clone https://github.com/take666/release-control-tower.git
cd release-control-tower
cp release/release.config.example.json release/release.config.json
```

Edit `release/release.config.json` with your app's `packageId`, `apiBase`, `fileBase`, `deploy.pagesProject`, `deploy.webDir`, and optional `commands` (`build`, `precheck`, `syncVersion`).

> `release/release.config.json`, `release/state.json`, `release/baselines/`, `ota_out/`, and `Build/` are gitignored by default so local release state and artifacts stay clean.

### 2. Launch the local dashboard

```bash
npm start
# or on Windows: double-click release-tower.bat
```

The server starts on an ephemeral port on `127.0.0.1` and prints a one-time tokenized URL:

```text
== 릴리스 대시보드 ==
주소: http://127.0.0.1:54321/?t=<48-char-hex-token>
```

### 3. Run the standalone E2E test suite

```bash
npm test
```

Runs **42 end-to-end security and workflow tests** against an isolated temporary fixture (no external project files or live network calls required).

---

## Configuration (`release/release.config.json`)

See [`release/release.config.example.json`](release/release.config.example.json) for the full template:

| Key | Description | Example |
| :--- | :--- | :--- |
| `appTitle` | Short app name used in UI title & artifact filenames | `"MyApp"` |
| `packageId` | Android `applicationId` / Capacitor `appId` | `"com.example.myapp"` |
| `apiBase` | Live API & OTA server base URL | `"https://my-app.pages.dev"` |
| `testApiBase` | Staging/test server base URL | `"https://test.my-app.pages.dev"` |
| `fileBase` | HTTPS directory URL for content-addressed OTA files (trailing `/`) | `"https://my-app.pages.dev/ota/"` |
| `upload` | `"pages"` (bundle into `<webDir>/ota/h/`) or `"manual"` (stage for S3/CDN) | `"pages"` |
| `outputDir` | Output folder for built APK/AAB and patch copies | `"Build"` |
| `adminKeyEnv` | Env var name for OTA publish/stop admin key | `"RELEASE_ADMIN_KEY"` |
| `deploy.pagesProject` | Cloudflare Pages project name | `"my-app"` |
| `deploy.webDir` | Built web assets directory | `"dist"` |
| `deploy.testBranch` / `liveBranch` | Cloudflare Pages target branches | `"test"` / `"main"` |
| `deploy.workerConfig` | Optional Wrangler Worker config path | `""` |
| `commands.build` / `precheck` / `syncVersion` | Optional project hooks (empty string = skip) | `"npm run build"` |
| `buildInfo` | Optional `{ path, globalVar }` for projecting OTA version metadata without editing workspace files | `{ "path": "", "globalVar": "APP_BUILD" }` |
| `opsCheck` | Optional Google Sheet & `/api/content` sync check configuration | `{ "sheetId": "", "tables": [], "internalDocPaths": [] }` |

---

## CLI Commands

All dashboard actions map 1:1 to `tools/release.cjs`:

```bash
node tools/release.cjs status [--short] [--json] [--target-code <vc>]
node tools/release.cjs full [--dry-run] [--version 1.2.3 --code 12] [--yes]
node tools/release.cjs test-apk [--dry-run] [--out <dir>] [--yes]
node tools/release.cjs patch [--target-code <vc>] [--yes]
node tools/release.cjs verify-patch [--target-code <vc>]
node tools/release.cjs publish [--target-code <vc>] [--yes]
node tools/release.cjs stop [--target-code <vc>] [--yes]
node tools/release.cjs rollback <base|patchNumber> [--target-code <vc>] [--yes]
node tools/release.cjs git-push [--msg "release update"] [--yes]
node tools/release.cjs deploy-test [--yes]
node tools/release.cjs deploy-live [--yes]
node tools/release.cjs adopt-apk <path/to/app.apk> [path/to/app.aab]
node tools/release.cjs inspect-apk <path/to/app.apk>
node tools/release.cjs history
```

---

## Security Model

1. **Loopback-only binding**: `server.listen(PORT, '127.0.0.1')` — never exposed to LAN or WAN.
2. **Per-session secret token**: 192-bit random hex token checked via `crypto.timingSafeEqual` on both `/?t=` and `x-release-token`.
3. **DNS Rebinding & CSRF protection**: Strict `Host` (`127.0.0.1:<port>` / `localhost:<port>`) and `Origin` checks on every request.
4. **No shell injection**: Dashboard API validates all parameters (`versionName`, `versionCode`, `target`, `targetCode`) and spawns `node tools/release.cjs` directly with argv arrays.
5. **Memory-only secrets**: The OTA `ADMIN_KEY` is never written to disk, never echoed in HTTP responses, and never logged — passed exclusively via child-process environment variables (`RELEASE_ADMIN_KEY`) during `publish` and `stop`. Verified automatically by `npm test`.

---

## 한국어 요약 (Korean Summary)

**Release Control Tower**는 외부 npm 패키지 의존성이 전혀 없는(Zero-dependency) 로컬 전용 릴리스 컨트롤 타워 및 CLI입니다.

- **핵심 기능**: Git 커밋/푸시, Cloudflare Pages/Workers 테스트·라이브 배포, Capacitor Android 풀빌드(APK/AAB) 및 QA용 테스트 APK 빌드, 버전코드(`versionCode`)별 멀티 Web OTA 패치 생성·검증·발행·중지·롤백을 한 화면에서 제어합니다.
- **5개 언어 UI 지원**: 대시보드 상단 메뉴에서 **English / 한국어 / 日本語 / 简体中文 / 繁體中文** 즉시 전환 및 브라우저 언어 자동 감지를 지원합니다.
- **자동 릴리스 판결**: 실제 APK 내부의 `AndroidManifest.xml`(AXML)과 웹 파일 SHA-256 해시, 그리고 네이티브 지문(`android/`, `capacitor.config.json`)을 비교해 **서버만 배포 / OTA 패치 / 풀빌드 필수** 여부를 자동으로 판단합니다.
- **로컬 보안 설계**: `127.0.0.1` 전용 바인딩, 실행 시마다 생성되는 192-bit 세션 토큰, `Host`/`Origin` 검증, 허용 명령 화이트리스트, 관리자 키 메모리 전용 전달(디스크·로그 미저장)을 적용했으며 `npm test`(41개 E2E 보안·워크플로 테스트)로 자동 검증합니다.
- **빠른 시작**: `release/release.config.example.json`을 `release/release.config.json`으로 복사해 프로젝트 정보를 입력한 뒤 `npm start`(또는 `release-tower.bat`)로 실행하세요.

---

## Documentation & Community

- **OTA Backend Contract**: [`docs/OTA_SERVER_CONTRACT.md`](docs/OTA_SERVER_CONTRACT.md)
- **Contributing Guide**: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **Security Policy**: [`SECURITY.md`](SECURITY.md)
- **Maintainer**: ddasub (yglelele / [@take666](https://github.com/take666))

---

## License

[MIT](LICENSE) © 2026 ddasub (yglelele)
