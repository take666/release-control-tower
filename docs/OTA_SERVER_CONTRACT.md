# OTA Server API Contract

Release Control Tower is backend-agnostic: it works with any Cloudflare Pages Functions / Workers, Node.js, or REST backend that implements these two JSON endpoints.

---

## 1. Device Update Check (`POST /api/ota/updates`)

Called by devices (and by `verify-patch` / `publish` / `stop` for verification).

### Request
```json
{
  "platform": "android",
  "app_id": "com.example.myapp",
  "version_name": "builtin",
  "version_code": "12",
  "device_id": "release-tool-check"
}
```

### Response (active OTA patch)
```json
{
  "version": "1.2.0-p2",
  "url": "https://my-app.pages.dev/ota/",
  "manifest": [
    {
      "file_name": "index.html",
      "file_hash": "<sha256-hex>",
      "download_url": "https://my-app.pages.dev/ota/h/<sha256-hex>",
      "file_size": 1024
    }
  ]
}
```

### Response (no update / stopped)
```json
{
  "message": "no update"
}
```

---

## 2. Admin Publish / Stop (`POST /api/admin/ota/config`)

Authenticated with the `x-admin-key` HTTP header (supplied in memory via `RELEASE_ADMIN_KEY`).

### Publish Request
```json
{
  "enabled": true,
  "versionCode": 12,
  "version": "1.2.0-p2",
  "fileBase": "https://my-app.pages.dev/ota/",
  "manifest": [
    {
      "file_name": "index.html",
      "file_hash": "<sha256-hex>",
      "download_url": "https://my-app.pages.dev/ota/h/<sha256-hex>",
      "file_size": 1024
    }
  ]
}
```

### Stop Rollout Request
```json
{
  "enabled": false,
  "versionCode": 12
}
```

### Response
```json
{
  "ok": true
}
```

---

## 3. Content-Addressed OTA File Hosting (`GET <fileBase>h/<sha256>`)

Each changed file is staged under `<fileBase>h/<sha256-hex>`. Before publishing, `release.cjs` fetches every changed file from `<fileBase>h/<sha256>` and verifies that its downloaded SHA-256 hash matches byte-for-byte.
