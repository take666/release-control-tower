# Contributing to Release Control Tower

Thank you for your interest in contributing to **Release Control Tower**!

## Design Principles

1. **Zero runtime dependencies**: Everything in `tools/` must run on Node.js 18+ built-in modules only (`http`, `fs`, `path`, `crypto`, `zlib`, `readline`, `child_process`). Do not add `dependencies` to `package.json`.
2. **Local-first security**: Never relax `127.0.0.1` binding, per-session token verification, `Host`/`Origin` validation, command allowlisting, or memory-only admin key handling.
3. **Config-driven generality**: Avoid hardcoding app-specific paths, package IDs, or private URLs. Keep project-specific behavior configurable via `release/release.config.json`.
4. **Cross-platform compatibility**: Support Windows, macOS, and Linux paths and commands wherever possible.

## Local Development & Testing

No `npm install` is required.

```bash
# Syntax check
node --check tools/release.cjs
node --check tools/release_dashboard.cjs
node --check e2e/release_dashboard_e2e.cjs

# Run full standalone E2E suite (42 security & workflow tests)
npm test
```

## Pull Request Checklist

- [ ] `npm test` passes locally on Node.js 18+.
- [ ] No external runtime dependencies added.
- [ ] New dashboard UI strings are added to all 5 supported languages (`en`, `ko`, `ja`, `zh-CN`, `zh-TW`) in `tools/release_dashboard.html`.
- [ ] No secrets, private URLs, or local machine paths are committed.
- [ ] Documentation (`README.md` or `docs/`) is updated if config keys or CLI flags changed.
