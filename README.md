# ShipCheck Agent — Cloudflare Workers

Versi **Cloudflare Workers** dari server agen remote ShipCheck (A2A 1.0)
untuk modul Forge `rovo:agentConnector`. Rute dan perilaku **identik**
dengan versi Node (`project/agent-server/`, paket Render di
`../render-ready/`):

| Rute | Perilaku |
| --- | --- |
| `GET /healthz` | 200 `ok`, tanpa auth |
| `POST /a2a/json-rpc` | JSON-RPC A2A (`SendMessage` / `GetTask` / `CancelTask`), wajib FIT valid |
| `POST /atlassian/installed` | Event lifecycle Forge, wajib FIT valid, diakui 200 `{}` |

Verifikasi Forge Invocation Token memakai **WebCrypto**
(`crypto.subtle`, RSASSA-PKCS1-v1_5/SHA-256) terhadap JWKS Atlassian —
tanpa `node:crypto`, tanpa flag `nodejs_compat`, nol dependensi npm.
Kenapa Workers: free plan **tanpa kartu kredit**, URL `workers.dev`
persisten, dan **tidak ada sleep/cold start** seperti Render free
(±50 detik) — lebih aman untuk jendela judging.

## Isi paket

```
workers-ready/           <- folder ini = root repo / root Worker
  wrangler.toml          name "shipcheck-agent", main src/index.js, workers_dev
  package.json           type: module (untuk harness lokal; Workers abaikan)
  src/
    index.js             entry Worker: routing + verifikasi FIT (WebCrypto)
    agent.js             inti agen A2A (fork ESM dari agent-server/agent.js)
    jira.js              klien Jira REST (fork ESM dari agent-server/jira.js)
    readiness.js         mesin skor (salinan persis project/src/readiness.js)
```

## Environment variables

Atur di dashboard Cloudflare (Worker → **Settings → Variables and
Secrets**), bukan di repo:

| Variable | Nilai | Catatan |
| --- | --- | --- |
| `FORGE_APP_ID` | `ari:cloud:ecosystem::app/55730309-29a8-4f3f-aecd-7055c8b0a278` | **WAJIB** — audience FIT dicek terhadap nilai ini |
| `FORGE_JWKS_URL` | *(kosongkan)* | Opsional; override hanya untuk tes lokal |

## Langkah deploy persis (dashboard, oleh parent di browser)

1. **Repo GitHub.** Push isi folder ini sebagai **root** repo:
   - Opsi A (disarankan): repo baru, mis. `masboy024/shipcheck-agent-workers`.
   - Opsi B: pakai ulang `masboy024/shipcheck-agent` — ganti isinya dengan
     folder ini, **atau** push folder ini sebagai subfolder `workers-ready/`
     dan set *Root directory* integrasi Git ke `workers-ready` pada
     langkah 2.
2. **Cloudflare**: buka https://dash.cloudflare.com → masuk / daftar
   (akun free, **tanpa kartu kredit**). Bila diminta memilih subdomain
   `workers.dev` saat pertama membuat Worker, terima/simpan subdomain
   yang diberikan — URL final berbentuk
   `https://shipcheck-agent.<subdomain>.workers.dev`.
3. **Workers & Pages → Create → Connect to Git** → otorisasi GitHub →
   pilih repo dari langkah 1 → Production branch `main`, Root directory
   `/` (atau `workers-ready` untuk Opsi B subfolder), Framework preset
   *None*, build command bawaan (`npx wrangler deploy`) → **Save and
   Deploy**. Tunggu deploy pertama selesai (status aktif, tanpa error).
4. **Isi variable**: buka Worker `shipcheck-agent` → **Settings →
   Variables and Secrets → Add** → nama `FORGE_APP_ID`, nilai app id pada
   tabel di atas, tipe *Text* → **Deploy/Save** (perubahan variable
   memicu deploy baru — tunggu sampai selesai).
5. **Verifikasi (gerbang sebelum menyentuh Forge)** dari terminal mana pun:
   ```bash
   curl -s https://shipcheck-agent.<subdomain>.workers.dev/healthz
   # harus: ok
   curl -s -o /dev/null -w '%{http_code}' -X POST \
     https://shipcheck-agent.<subdomain>.workers.dev/a2a/json-rpc -d '{}'
   # harus: 401 (gerbang FIT hidup)
   ```
6. **Sambungkan ke Forge** (parent, terminal — sama seperti rencana
   Render, lihat `../ROVO-HOSTING-PREP.md` bagian "Setelah URL live"):
   ubah `remotes.shipcheck-agent-remote.baseUrl` di `project/manifest.yml`
   menjadi `https://shipcheck-agent.<subdomain>.workers.dev` (URL aktual
   dari dashboard, **tanpa path**), lalu `forge lint` + `npm test` →
   `forge deploy --environment development` → `forge install --upgrade`
   bila diminta → uji agen Rovo (runbook Langkah 7.6).

## Pengembangan lokal (opsional)

```bash
npx wrangler dev        # butuh akun Cloudflare; menjalankan worker lokal
```

Harness E2E tanpa akun (Node + shim fetch-API) yang dipakai untuk
memverifikasi paket ini tercatat di `../WORKERS-PREP.md`.
