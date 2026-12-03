/**
 * ShipCheck Agent — Cloudflare Workers entry (fork dari agent-server/index.js).
 *
 * Lapisan transport HTTP untuk agen remote A2A 1.0 di balik modul Forge
 * `rovo:agentConnector` (inti agen: ./agent.js; pengambilan data Jira:
 * ./jira.js). Rute dan perilakunya IDENTIK dengan versi Node/Render:
 *   GET  /healthz              -> 200 "ok" (tanpa auth)
 *   POST /a2a/json-rpc         JSON-RPC A2A (SendMessage / GetTask / CancelTask)
 *   POST /atlassian/installed  event lifecycle Forge (stateless — diakui 200)
 * Dua rute POST wajib Forge Invocation Token (FIT) valid, selain itu 401.
 *
 * Perbedaan dari versi Node (hanya lapisan transport):
 *   - `node:http` createServer  -> handler `fetch(request, env)` Workers.
 *   - Verifikasi RS256 FIT: `node:crypto` createPublicKey/verify ->
 *     WebCrypto `crypto.subtle.importKey('jwk', ...)` +
 *     `crypto.subtle.verify('RSASSA-PKCS1-v1_5', ...)`; JWKS Atlassian
 *     diambil lewat fetch HTTPS (cache 10 menit per isolate, sama seperti
 *     versi Node). Issuer harus "forge/invocation-token", token belum
 *     kedaluwarsa, audience harus sama dengan FORGE_APP_ID.
 *   - Dekode segmen JWT base64url: `Buffer` -> `atob` + `TextDecoder`.
 *   - `process.env` -> binding `env` Workers. `PORT` tidak ada di Workers.
 *   - Routing memakai `url.pathname` (versi Node mencocokkan req.url persis;
 *     perbedaan satu-satunya: request ber-query-string kini tetap terlayani,
 *     bukan 404 — tidak berpengaruh untuk pemanggil Forge).
 *
 * Environment (atur di dashboard Cloudflare: Worker -> Settings ->
 * Variables and Secrets):
 *   FORGE_APP_ID   ari:cloud:ecosystem::app/<uuid> dari `forge register`;
 *                  bila kosong, cek audience dilewati (WAJIB diisi produksi)
 *   FORGE_JWKS_URL override URL JWKS (default: URL produksi Atlassian)
 */

import { createAgent } from './agent.js';
import { fetchIssues } from './jira.js';

const DEFAULT_JWKS_URL = 'https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json';
const FIT_ISSUER = 'forge/invocation-token';
const JWKS_CACHE_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;

// Cache JWKS per isolate (Workers memakai ulang isolate antar-request,
// jadi cache ini efektif sama seperti cache proses di versi Node).
let jwksCache = { keys: null, fetchedAt: 0 };

async function getJwksKeys(env) {
  if (jwksCache.keys && Date.now() - jwksCache.fetchedAt < JWKS_CACHE_MS) {
    return jwksCache.keys;
  }
  const url = env.FORGE_JWKS_URL || DEFAULT_JWKS_URL;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Gagal mengambil JWKS (${res.status}) dari ${url}`);
  }
  const jwks = await res.json();
  jwksCache = { keys: Array.isArray(jwks.keys) ? jwks.keys : [], fetchedAt: Date.now() };
  return jwksCache.keys;
}

function base64UrlToBytes(segment) {
  const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeSegment(segment) {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment)));
}

/**
 * Verifikasi FIT dari header Authorization. Mengembalikan payload FIT bila
 * valid; melempar Error (yang dipetakan ke HTTP 401) bila tidak.
 */
async function verifyFit(authorization, env) {
  if (!authorization || !authorization.startsWith('Bearer ')) {
    throw new Error('Forge Invocation Token tidak ada di header Authorization.');
  }
  const token = authorization.slice('Bearer '.length).trim();
  const segments = token.split('.');
  if (segments.length !== 3) {
    throw new Error('Format Forge Invocation Token tidak valid.');
  }
  const [headerSeg, payloadSeg, signatureSeg] = segments;
  const header = decodeSegment(headerSeg);
  const payload = decodeSegment(payloadSeg);

  if (header.alg !== 'RS256') {
    throw new Error(`Algoritma FIT tidak didukung: ${header.alg}`);
  }
  const keys = await getJwksKeys(env);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    throw new Error(`Kunci JWKS untuk kid "${header.kid}" tidak ditemukan.`);
  }
  // WebCrypto lebih ketat soal bentuk JWK daripada node:crypto — teruskan
  // hanya field RSA yang dibutuhkan untuk verifikasi RS256.
  const publicKey = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const signatureOk = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    publicKey,
    base64UrlToBytes(signatureSeg),
    new TextEncoder().encode(`${headerSeg}.${payloadSeg}`),
  );
  if (!signatureOk) {
    throw new Error('Tanda tangan FIT tidak valid.');
  }
  if (payload.iss !== FIT_ISSUER) {
    throw new Error(`Issuer FIT tidak dikenal: ${payload.iss}`);
  }
  if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now()) {
    throw new Error('FIT sudah kedaluwarsa.');
  }
  const expectedAudience = env.FORGE_APP_ID;
  if (expectedAudience && payload.aud !== expectedAudience) {
    throw new Error('Audience FIT tidak cocok dengan FORGE_APP_ID.');
  }
  return payload;
}

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseErrorResponse(message) {
  return jsonResponse(400, {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32700, message: `Parse error: ${message}` },
  });
}

const agent = createAgent({ fetchIssues });

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);

      if (request.method === 'GET' && url.pathname === '/healthz') {
        return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } });
      }

      if (
        request.method === 'POST' &&
        (url.pathname === '/a2a/json-rpc' || url.pathname === '/atlassian/installed')
      ) {
        let fit;
        try {
          fit = await verifyFit(request.headers.get('authorization'), env);
        } catch (err) {
          return jsonResponse(401, { error: `Unauthorized: ${err.message}` });
        }

        if (url.pathname === '/atlassian/installed') {
          // Agen stateless: tidak ada data per-instalasi yang disimpan, jadi
          // event instalasi cukup diverifikasi lalu diakui.
          return jsonResponse(200, {});
        }

        const rawBody = await request.text();
        if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
          return parseErrorResponse('Body request terlalu besar.');
        }
        let body;
        try {
          body = JSON.parse(rawBody);
        } catch (err) {
          return parseErrorResponse(`Body bukan JSON valid: ${err.message}`);
        }

        const context = {
          apiBaseUrl: fit.app && fit.app.apiBaseUrl,
          userToken: request.headers.get('x-forge-oauth-user') || undefined,
          systemToken: request.headers.get('x-forge-oauth-system') || undefined,
        };
        const response = await agent.handle(body, context);
        return jsonResponse(200, response);
      }

      return jsonResponse(404, { error: 'Not found' });
    } catch (err) {
      return jsonResponse(500, { error: `Internal error: ${err.message}` });
    }
  },
};
