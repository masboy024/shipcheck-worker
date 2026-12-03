'use strict';

/**
 * ShipCheck — logika penilaian kesiapan rilis (release readiness) untuk Jira.
 *
 * Modul ini MURNI (tanpa dependensi Forge/Jira) supaya bisa diuji lokal,
 * dipakai resolver Forge, dan dipakai ulang oleh MCP server.
 *
 * Input dinormalisasi dari Jira REST API:
 *   issue = {
 *     key: 'ABC-123',
 *     summary: '...',
 *     statusCategory: 'new' | 'indeterminate' | 'done',
 *     status: 'In Progress',
 *     priority: 'Highest' | 'High' | 'Medium' | 'Low' | 'Lowest' | 'Blocker' | ...,
 *     fixVersions: ['1.2.0'],
 *     updated: '2026-11-20T10:00:00.000Z' (ISO string),
 *     issueType: 'Bug' | 'Story' | ...
 *   }
 */

const BLOCKER_PRIORITIES = new Set(['blocker', 'critical', 'highest']);
const DEFAULT_STALE_DAYS = 14;

const WEIGHTS = {
  perBlocker: 25, // tiap blocker terbuka
  unresolvedRatio: 40, // proporsional: 40 * (belum selesai / total)
  perStale: 3, // tiap issue basi (tak diperbarui > staleDays)
  staleCap: 15,
  perUnscheduled: 2, // issue terbuka tanpa fixVersion (di luar versi target)
  unscheduledCap: 10,
};

function isDone(issue) {
  return String(issue.statusCategory || '').toLowerCase() === 'done';
}

function isBlocker(issue) {
  return BLOCKER_PRIORITIES.has(String(issue.priority || '').toLowerCase());
}

function daysBetween(later, earlier) {
  return (later.getTime() - earlier.getTime()) / 86400000;
}

/**
 * @param {object} input
 * @param {Array}  input.versionIssues   issue yang fixVersion-nya = versi target
 * @param {Array}  [input.unscheduledOpen] issue terbuka proyek tanpa fixVersion apa pun
 * @param {Date}   [input.now]           waktu penilaian (default: sekarang)
 * @param {number} [input.staleDays]     ambang basi (default 14 hari)
 * @returns {{score:number|null, verdict:string, checks:object, reasons:string[]}}
 */
function assessRelease(input) {
  const versionIssues = Array.isArray(input.versionIssues) ? input.versionIssues : [];
  const unscheduledOpen = Array.isArray(input.unscheduledOpen) ? input.unscheduledOpen : [];
  const now = input.now instanceof Date ? input.now : new Date();
  const staleDays = typeof input.staleDays === 'number' ? input.staleDays : DEFAULT_STALE_DAYS;

  const openBlockers = versionIssues.filter((i) => !isDone(i) && isBlocker(i));
  const unresolved = versionIssues.filter((i) => !isDone(i));
  const stale = unresolved.filter((i) => {
    const updated = new Date(i.updated);
    return !Number.isNaN(updated.getTime()) && daysBetween(now, updated) > staleDays;
  });

  const checks = {
    totalIssues: versionIssues.length,
    resolvedCount: versionIssues.length - unresolved.length,
    openBlockers: openBlockers.map((i) => i.key),
    unresolved: unresolved.map((i) => i.key),
    stale: stale.map((i) => i.key),
    unscheduledOpenCount: unscheduledOpen.length,
    unscheduledOpen: unscheduledOpen.map((i) => i.key),
  };

  if (versionIssues.length === 0) {
    return {
      score: null,
      verdict: 'INSUFFICIENT_DATA',
      checks,
      reasons: ['Versi target tidak memiliki issue sama sekali — kesiapan tidak bisa dinilai.'],
    };
  }

  let score = 100;
  const reasons = [];

  if (openBlockers.length > 0) {
    score -= WEIGHTS.perBlocker * openBlockers.length;
    reasons.push(`${openBlockers.length} blocker masih terbuka: ${checks.openBlockers.join(', ')}`);
  }

  const unresolvedPenalty = WEIGHTS.unresolvedRatio * (unresolved.length / versionIssues.length);
  if (unresolvedPenalty > 0) {
    score -= unresolvedPenalty;
    reasons.push(
      `${unresolved.length} dari ${versionIssues.length} issue belum selesai (${Math.round(
        (unresolved.length / versionIssues.length) * 100,
      )}%).`,
    );
  }

  if (stale.length > 0) {
    score -= Math.min(WEIGHTS.perStale * stale.length, WEIGHTS.staleCap);
    reasons.push(`${stale.length} issue basi (tidak diperbarui > ${staleDays} hari): ${checks.stale.join(', ')}`);
  }

  if (unscheduledOpen.length > 0) {
    score -= Math.min(WEIGHTS.perUnscheduled * unscheduledOpen.length, WEIGHTS.unscheduledCap);
    reasons.push(`${unscheduledOpen.length} issue terbuka di proyek tanpa fixVersion (belum terjadwal).`);
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  let verdict;
  if (openBlockers.length > 0) {
    verdict = 'NO-GO';
  } else if (score >= 85) {
    verdict = 'GO';
  } else if (score >= 60) {
    verdict = 'CAUTION';
  } else {
    verdict = 'NO-GO';
  }

  if (verdict === 'GO' && reasons.length === 0) {
    reasons.push('Semua pemeriksaan lulus: tidak ada blocker, semua issue selesai, tidak ada yang basi.');
  }

  return { score, verdict, checks, reasons };
}

export { assessRelease, isDone, isBlocker, WEIGHTS, DEFAULT_STALE_DAYS };
