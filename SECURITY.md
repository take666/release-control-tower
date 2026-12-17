# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `1.x` | Yes |

## Security Architecture

Release Control Tower is designed to run **strictly on localhost (`127.0.0.1`)** and enforces:

- **Per-session 192-bit token** checked with `crypto.timingSafeEqual` on both page (`/?t=`) and API (`x-release-token`) requests.
- **Strict `Host` and `Origin` validation** to prevent DNS rebinding and cross-origin attacks.
- **Allowlisted command execution** without shell interpolation in `tools/release_dashboard.cjs`.
- **Memory-only secrets**: OTA admin keys (`RELEASE_ADMIN_KEY`) are never written to disk, logged, or echoed by API responses.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report security issues via GitHub Security Advisories on this repository:
https://github.com/take666/release-control-tower/security/advisories/new

We aim to acknowledge reports within 48 hours and release a fix promptly once verified.
