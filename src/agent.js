'use strict';

/**
 * ShipCheck Agent — inti agen remote A2A 1.0 untuk modul Forge `rovo:agentConnector`.
 *
 * Mengimplementasikan subset metode JSON-RPC yang dipakai Jira untuk remote
 * agent (docs resmi: "Integrate remote agents with Jira",
 * developer.atlassian.com/platform/forge/remote-agents-in-jira):
 *   - SendMessage : tugas baru / pesan chat / follow-up dalam satu context
 *   - GetTask     : Jira mem-poll status tugas yang masih aktif
 *   - CancelTask  : pengguna membatalkan tugas aktif
 *
 * Bentuk respons mengikuti contoh resmi: SendMessage membungkus tugas dalam
 * `result.task`, sedangkan GetTask/CancelTask mengembalikan tugas langsung
 * sebagai `result`.
 *
 * Modul ini transport-agnostic: tanpa HTTP dan tanpa jaringan. Pengambilan
 * data Jira disuntikkan lewat `fetchIssues` (lihat jira.js), dan penilaian
 * memakai mesin skor yang SAMA dengan app Forge + MCP server
 * (./readiness.js — salinan persis src/readiness.js). Tidak ada logika skor yang diduplikasi di sini —
 * file ini hanya mem-parse permintaan bahasa natural, memanggil
 * assessRelease, lalu memformat jawaban dari hasil terstrukturnya.
 */

import { assessRelease, DEFAULT_STALE_DAYS } from './readiness.js';
// FORK Workers: `randomUUID` dari node:crypto diganti global WebCrypto
// `crypto.randomUUID()` (tersedia di Workers dan Node >= 19).

const TERMINAL_STATES = new Set([
  'TASK_STATE_COMPLETED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_FAILED',
  'TASK_STATE_REJECTED',
]);

// Token kapital umum yang BUKAN project key Jira (jangan sampai "GO" atau
// "JIRA" terbaca sebagai kunci proyek saat mem-parse bahasa natural).
const NOT_PROJECT_KEYS = new Set([
  'GO', 'NO', 'A2A', 'API', 'REST', 'JIRA', 'ROVO', 'JSON', 'RPC', 'THE',
  'AND', 'FOR', 'IS', 'IT', 'TO', 'OF', 'IN', 'ON', 'SHIP', 'CHECK',
  'RELEASE', 'READY', 'PLEASE', 'VERSION', 'VERSI', 'RILIS', 'PROYEK',
]);

/**
 * Ekstrak { projectKey, versionName } dari teks bahasa natural, mis.
 * "Is project ABC ready to ship version 1.0.0?" -> { ABC, 1.0.0 }.
 * Nilai yang tidak ditemukan bernilai null.
 */
function parseReadinessRequest(text) {
  const t = String(text || '');
  let projectKey = null;
  let versionName = null;

  // 1) Issue key eksplisit, mis. "ABC-123" -> proyek "ABC".
  const issueKey = t.match(/\b([A-Z][A-Z0-9]{1,9})-\d+\b/);
  if (issueKey) projectKey = issueKey[1];

  // 2) Label "project/proyek ...", mis. "project ABC" / "proyek: ABC".
  if (!projectKey) {
    const labelled = t.match(/\b(?:project|proyek)\s+(?:key\s+)?["'`]?([A-Za-z][A-Za-z0-9]{1,9})["'`]?/i);
    if (labelled) projectKey = labelled[1].toUpperCase();
  }

  // 3) Token kapital pertama yang bukan kata umum.
  if (!projectKey) {
    const tokens = t.match(/\b[A-Z][A-Z0-9]{1,9}\b/g) || [];
    const candidate = tokens.find((tok) => !NOT_PROJECT_KEYS.has(tok));
    if (candidate) projectKey = candidate;
  }

  // 4) Versi berlabel, mis. "version 1.0.0", "versi: 2.1", "fixVersion 1.0.0".
  const labelledVersion = t.match(
    /\b(?:fix\s*version|version|versi|release|rilis)\s*[:#]?\s*["'`]?v?([0-9][0-9A-Za-z.\-]*)["'`]?/i,
  );
  if (labelledVersion) {
    versionName = labelledVersion[1].replace(/[.\-]+$/, '');
  }

  // 5) Token semver bebas, mis. "1.0.0" / "v2.1.3".
  if (!versionName) {
    const semver = t.match(/\bv?(\d+\.\d+(?:\.\d+)?)\b/);
    if (semver) versionName = semver[1];
  }

  return { projectKey, versionName };
}

/**
 * Format hasil assessRelease menjadi jawaban markdown untuk pengguna Jira.
 * Hanya memformat keluaran terstruktur mesin skor (verdict/score/checks) —
 * tidak menghitung ulang skor apa pun.
 */
function formatAssessment({ projectKey, versionName }, result) {
  const { score, verdict, checks } = result;
  const lines = [];

  if (verdict === 'INSUFFICIENT_DATA') {
    lines.push(`## ShipCheck: ${projectKey} version ${versionName} — INSUFFICIENT DATA`);
    lines.push('');
    lines.push(
      `Version "${versionName}" in project ${projectKey} has no issues at all, so its ` +
        'readiness cannot be assessed. Add issues to the version (or double-check the ' +
        'version name) and ask me again.',
    );
    return lines.join('\n');
  }

  const mark = verdict === 'GO' ? '✅' : verdict === 'CAUTION' ? '⚠️' : '⛔';
  lines.push(`## ShipCheck: ${projectKey} version ${versionName} — ${mark} ${verdict}`);
  lines.push('');
  lines.push(
    `**Readiness score: ${score}/100** — ${checks.resolvedCount} of ${checks.totalIssues} issues in the version are resolved.`,
  );
  lines.push('');
  lines.push('Why:');
  if (checks.openBlockers.length > 0) {
    lines.push(
      `- ⛔ ${checks.openBlockers.length} open blocker(s): ${checks.openBlockers.join(', ')} — any open blocker forces a NO-GO.`,
    );
  }
  if (checks.unresolved.length > 0) {
    lines.push(`- ${checks.unresolved.length} issue(s) not yet Done: ${checks.unresolved.join(', ')}.`);
  }
  if (checks.stale.length > 0) {
    lines.push(
      `- ${checks.stale.length} stale issue(s) (not updated in over ${DEFAULT_STALE_DAYS} days): ${checks.stale.join(', ')}.`,
    );
  }
  if (checks.unscheduledOpenCount > 0) {
    lines.push(
      `- ${checks.unscheduledOpenCount} open issue(s) in project ${projectKey} have no fixVersion at all (unscheduled work).`,
    );
  }
  if (
    checks.openBlockers.length === 0 &&
    checks.unresolved.length === 0 &&
    checks.stale.length === 0 &&
    checks.unscheduledOpenCount === 0
  ) {
    lines.push('- All checks passed: no open blockers, everything resolved, nothing stale.');
  }
  return lines.join('\n');
}

function rpcError(code, message, data) {
  const err = new Error(message);
  err.rpc = { code, message };
  if (data) err.rpc.data = data;
  return err;
}

function taskNotFound(id) {
  return rpcError(-32001, 'Task not found', [
    {
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'TASK_NOT_FOUND',
      domain: 'a2a-protocol.org',
      metadata: { taskId: String(id) },
    },
  ]);
}

function taskNotCancelable(id) {
  return rpcError(-32002, 'Task not cancelable', [
    {
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'TASK_NOT_CANCELABLE',
      domain: 'a2a-protocol.org',
      metadata: { taskId: String(id) },
    },
  ]);
}

/**
 * Buat instance agen.
 * @param {object} deps
 * @param {function} deps.fetchIssues  ({projectKey, versionName, apiBaseUrl,
 *   userToken, systemToken}) -> Promise<{versionIssues, unscheduledOpen}>
 *   dengan issue yang sudah dinormalisasi (bentuk sama seperti resolver).
 * @param {function} [deps.now]        pemasok waktu (untuk tes deterministik).
 */
function createAgent(deps = {}) {
  const { fetchIssues } = deps;
  if (typeof fetchIssues !== 'function') {
    throw new Error('createAgent butuh deps.fetchIssues (fungsi async pengambilan issue Jira).');
  }
  const nowFn = typeof deps.now === 'function' ? deps.now : () => new Date();

  const tasks = new Map(); // taskId -> record tugas internal
  const contextIndex = new Map(); // contextId -> taskId terakhir

  function setStatus(task, state, text) {
    task.status = {
      state,
      message: {
        role: 'ROLE_AGENT',
        parts: [{ text }],
        messageId: crypto.randomUUID(),
        taskId: task.id,
        contextId: task.contextId,
      },
      timestamp: nowFn().toISOString(),
    };
  }

  function publicTask(task) {
    return { id: task.id, contextId: task.contextId, status: task.status };
  }

  async function sendMessage(params, context) {
    const message = params.message || {};
    const parts = Array.isArray(message.parts) ? message.parts : [];
    const textParts = parts.filter((p) => p && typeof p.text === 'string').map((p) => p.text);
    const dataPart = parts.find((p) => p && typeof p.data === 'object' && p.data !== null);
    const data = dataPart ? dataPart.data : {};

    // Satu context = satu percakapan; tugas aktif di context itu dipakai
    // ulang untuk follow-up (aturan "single active task per context").
    const contextId = typeof message.contextId === 'string' && message.contextId
      ? message.contextId
      : crypto.randomUUID();
    let task = null;
    const existingId = contextIndex.get(contextId);
    if (existingId && tasks.has(existingId)) {
      const existing = tasks.get(existingId);
      if (!TERMINAL_STATES.has(existing.status.state)) task = existing;
    }
    if (!task) {
      task = { id: crypto.randomUUID(), contextId, slots: {} };
      tasks.set(task.id, task);
      contextIndex.set(contextId, task.id);
      setStatus(task, 'TASK_STATE_SUBMITTED', 'ShipCheck received your request.');
    }

    // Konteks terstruktur dari data part ikut diparse (summary/description
    // work item, body komentar, prompt automation bisa menyebut versi).
    const extraText = [];
    if (data.comment && data.comment.body) extraText.push(String(data.comment.body));
    if (data.automation && data.automation.prompt) extraText.push(String(data.automation.prompt));
    if (data.issue && data.issue.fields) {
      if (data.issue.fields.summary) extraText.push(String(data.issue.fields.summary));
      if (data.issue.fields.description) extraText.push(String(data.issue.fields.description));
    }
    const parsed = parseReadinessRequest([...textParts, ...extraText].join('\n'));

    // Slot hanya diisi bila masih kosong (follow-up melengkapi, bukan menimpa),
    // kecuali project key dari issue key terstruktur — itu otoritatif.
    if (parsed.projectKey && !task.slots.projectKey) task.slots.projectKey = parsed.projectKey;
    if (parsed.versionName && !task.slots.versionName) task.slots.versionName = parsed.versionName;
    if (data.issue && data.issue.fields && typeof data.issue.fields.key === 'string') {
      const prefix = data.issue.fields.key.split('-')[0];
      if (prefix) task.slots.projectKey = prefix.toUpperCase();
    }

    const { projectKey, versionName } = task.slots;
    if (!projectKey || !versionName) {
      const missing = [];
      if (!projectKey) missing.push('the Jira project key (e.g. ABC)');
      if (!versionName) missing.push('the release version name (e.g. 1.0.0)');
      setStatus(
        task,
        'TASK_STATE_INPUT_REQUIRED',
        'I can check release readiness for you — I just need ' +
          missing.join(' and ') +
          '. For example: "Is project ABC ready to ship version 1.0.0?"',
      );
      return publicTask(task);
    }

    try {
      const { versionIssues, unscheduledOpen } = await fetchIssues({
        projectKey,
        versionName,
        apiBaseUrl: context.apiBaseUrl,
        userToken: context.userToken,
        systemToken: context.systemToken,
      });
      const result = assessRelease({ versionIssues, unscheduledOpen, now: nowFn() });
      setStatus(task, 'TASK_STATE_COMPLETED', formatAssessment({ projectKey, versionName }, result));
    } catch (err) {
      setStatus(
        task,
        'TASK_STATE_FAILED',
        `ShipCheck could not complete the readiness check for ${projectKey} version ${versionName}: ${err.message}`,
      );
    }
    return publicTask(task);
  }

  function getTask(params) {
    const task = params.id ? tasks.get(params.id) : null;
    if (!task) throw taskNotFound(params.id);
    return publicTask(task);
  }

  function cancelTask(params) {
    const task = params.id ? tasks.get(params.id) : null;
    if (!task) throw taskNotFound(params.id);
    if (TERMINAL_STATES.has(task.status.state)) throw taskNotCancelable(params.id);
    setStatus(task, 'TASK_STATE_CANCELED', "ShipCheck task canceled at the user's request.");
    return publicTask(task);
  }

  /**
   * Tangani satu request JSON-RPC A2A.
   * @param {object} request  { jsonrpc, id, method, params }
   * @param {object} [context] { apiBaseUrl, userToken, systemToken } dari
   *   header invocation Forge (diisi lapisan transport, lihat index.js).
   * @returns {Promise<object>} respons JSON-RPC lengkap.
   */
  async function handle(request, context = {}) {
    const req = request || {};
    const id = req.id === undefined ? null : req.id;
    try {
      switch (req.method) {
        case 'SendMessage':
          return { jsonrpc: '2.0', id, result: { task: await sendMessage(req.params || {}, context) } };
        case 'GetTask':
          return { jsonrpc: '2.0', id, result: getTask(req.params || {}) };
        case 'CancelTask':
          return { jsonrpc: '2.0', id, result: cancelTask(req.params || {}) };
        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          };
      }
    } catch (err) {
      if (err && err.rpc) return { jsonrpc: '2.0', id, error: err.rpc };
      return { jsonrpc: '2.0', id, error: { code: -32603, message: `Internal error: ${err.message}` } };
    }
  }

  return { handle };
}

export { createAgent, parseReadinessRequest, formatAssessment };
