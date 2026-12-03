'use strict';

/**
 * Klien Jira REST untuk ShipCheck Agent (server remote A2A).
 *
 * Mengikuti docs resmi "Calling Atlassian app APIs from a remote":
 *   - Base URL API diambil dari klaim `app.apiBaseUrl` di Forge Invocation
 *     Token (bukan ditebak dari nama situs).
 *   - Token OAuth Forge dari header `x-forge-oauth-user` (diutamakan —
 *     menghormati izin pengguna yang memanggil agen) atau
 *     `x-forge-oauth-system`, dikirim sebagai `Authorization: Bearer`.
 * Token-token itu hanya tersedia karena endpoint di manifest mengaktifkan
 * `auth.appUserToken` / `auth.appSystemToken`.
 *
 * JQL dan normalisasi issue sama persis dengan resolver Forge
 * (src/resolvers/index.js) dan MCP server, supaya ketiga permukaan ShipCheck
 * menilai data yang identik. Logika skornya sendiri tetap di src/readiness.js.
 */

const ISSUE_FIELDS = 'summary,status,priority,fixVersions,updated,issuetype';

function normalizeIssue(raw) {
  const f = raw.fields || {};
  return {
    key: raw.key,
    summary: f.summary || '',
    status: f.status ? f.status.name : '',
    statusCategory: f.status && f.status.statusCategory ? f.status.statusCategory.key : '',
    priority: f.priority ? f.priority.name : '',
    fixVersions: (f.fixVersions || []).map((v) => v.name),
    updated: f.updated,
    issueType: f.issuetype ? f.issuetype.name : '',
  };
}

async function searchIssues(apiBaseUrl, token, jql) {
  const base = String(apiBaseUrl).replace(/\/$/, '');
  const url =
    `${base}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}` +
    `&fields=${encodeURIComponent(ISSUE_FIELDS)}&maxResults=100`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Jira search gagal (${res.status}) untuk JQL: ${jql}`);
  }
  const data = await res.json();
  return (data.issues || []).map(normalizeIssue);
}

/**
 * Ambil dua set issue yang dibutuhkan assessRelease untuk satu versi:
 * issue di dalam versi target + issue terbuka proyek tanpa fixVersion.
 */
async function fetchIssues({ projectKey, versionName, apiBaseUrl, userToken, systemToken }) {
  if (!apiBaseUrl) {
    throw new Error(
      'Konteks Atlassian tidak lengkap: klaim app.apiBaseUrl tidak ada di Forge Invocation Token.',
    );
  }
  const token = userToken || systemToken;
  if (!token) {
    throw new Error(
      'Token OAuth Forge tidak tersedia (header x-forge-oauth-user/system kosong) — ' +
        'cek blok auth endpoint shipcheck-a2a-endpoint di manifest.yml.',
    );
  }
  const versionIssues = await searchIssues(
    apiBaseUrl,
    token,
    `project = "${projectKey}" AND fixVersion = "${versionName}" ORDER BY priority DESC, updated ASC`,
  );
  const unscheduledOpen = await searchIssues(
    apiBaseUrl,
    token,
    `project = "${projectKey}" AND fixVersion is EMPTY AND statusCategory != Done ORDER BY updated ASC`,
  );
  return { versionIssues, unscheduledOpen };
}

export { fetchIssues, searchIssues, normalizeIssue };
