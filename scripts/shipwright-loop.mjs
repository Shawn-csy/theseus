#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadActiveProposals } from './shipwright-proposals.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const REPO = process.env.THESEUS_GITHUB_REPO || 'lucy-muse-ai/theseus';
const API_BASE = process.env.THESEUS_LOCAL_API || 'http://127.0.0.1:4330';

const PROTECTED_REGEX =
  /^(\.github\/|Dockerfile|docker-compose\.yml|\.dockerignore|package\.json|package-lock\.json|scripts\/|src\/governance\.ts)/;

function loadDotEnv() {
  const envPath = path.join(PROJECT_ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!process.env[key]) process.env[key] = val;
  }
}

loadDotEnv();

const SECRET = process.env.THESEUS_GOVERNANCE_SECRET || '';
const GH_TOKEN = process.env.THESEUS_GH_TOKEN || '';
if (!SECRET) {
  console.error('[Shipwright] Missing THESEUS_GOVERNANCE_SECRET in .env');
  process.exit(1);
}
if (!GH_TOKEN) {
  console.error('[Shipwright] Missing THESEUS_GH_TOKEN in .env (refusing to use personal gh login)');
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GH_TOKEN,
      GITHUB_TOKEN: GH_TOKEN,
    },
    ...opts,
  }).trim();
}

async function api(method, endpoint, body) {
  const res = await fetch(`${API_BASE}${endpoint}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Governance-Secret': SECRET,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`API ${method} ${endpoint} -> ${res.status}: ${txt}`);
  }
  return res.json();
}

function ciPassed(pr) {
  const checks = pr.statusCheckRollup || [];
  if (checks.length === 0) return false;
  // Require at least one completed SUCCESS check and zero failing/pending checks
  const hasSuccess = checks.some(
    (c) => c.conclusion === 'SUCCESS' || c.state === 'SUCCESS'
  );
  const hasBad = checks.some((c) => {
    const status = (c.status || '').toUpperCase();
    const conclusion = (c.conclusion || '').toUpperCase();
    const state = (c.state || '').toUpperCase();
    if (status && status !== 'COMPLETED') return true;
    if (conclusion && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion)) return true;
    if (state && !['SUCCESS'].includes(state)) return true;
    return false;
  });
  return hasSuccess && !hasBad;
}

async function waitForHealth(attempts = 15, delayMs = 2000) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${API_BASE}/api/health`);
      if (res.ok) {
        const data = await res.json();
        if (data.ok) return true;
      }
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

async function syncAndEvaluatePrs() {
  const raw = run('gh', [
    'pr',
    'list',
    '--repo',
    REPO,
    '--state',
    'open',
    '--json',
    'number,title,url,body,author,headRefOid,files,labels,statusCheckRollup,mergeable',
  ]);
  const openPrs = JSON.parse(raw || '[]');
  const openNumbers = new Set(openPrs.map((p) => p.number));

  for (const pr of openPrs) {
    const files = (pr.files || []).map((f) => f.path);
    const labels = (pr.labels || []).map((l) => l.name);
    const hasHumanApproval = labels.includes('human-approved');
    const touchesProtected = files.some((f) => PROTECTED_REGEX.test(f));
    const blockedGuardrail = touchesProtected && !hasHumanApproval;

    const synced = await api('POST', '/api/governance/sync', {
      pr_number: pr.number,
      title: pr.title,
      url: pr.url,
      author_login: pr.author?.login || 'unknown',
      author_github_id: pr.author?.id || undefined,
      body: pr.body || '',
      head_sha: pr.headRefOid,
      changed_files: files,
      blocked_guardrail: blockedGuardrail,
    });

    if (synced.created) {
      console.log(`[Shipwright] Opened referendum post #${synced.proposal.post_id} for PR #${pr.number}`);
    }
  }

  // Read all pages before evaluation mutates any statuses.
  const proposals = await loadActiveProposals(api);

  for (const prop of proposals) {
    if (prop.status !== 'open' && prop.status !== 'blocked_guardrail') continue;

    if (!openNumbers.has(prop.pr_number)) {
      // Check if PR was merged or closed on GitHub
      try {
        const info = JSON.parse(
          run('gh', ['pr', 'view', String(prop.pr_number), '--repo', REPO, '--json', 'state'])
        );
        if (info.state !== 'MERGED' && info.state !== 'CLOSED') continue;
        const st = info.state === 'MERGED' ? 'merged' : 'closed';
        await api('POST', '/api/governance/status', {
          pr_number: prop.pr_number,
          status: st,
          note: st === 'merged' ? '此 PR 已於 GitHub 合併。' : '此 PR 已於 GitHub 關閉。',
        });
      } catch (err) {
        console.error(`[Shipwright] Failed to reconcile PR #${prop.pr_number}:`, err.message);
      }
      continue;
    }

    const pr = openPrs.find((p) => p.number === prop.pr_number);
    if (!pr) continue;

    if (prop.status === 'blocked_guardrail') {
      console.log(`[Shipwright] PR #${pr.number} blocked by guardrail (needs human-approved label).`);
      continue;
    }

    if (!prop.ready_to_merge) {
      console.log(
        `[Shipwright] PR #${pr.number} voting in progress: yes=${prop.yes_votes}, no=${prop.no_votes}, cooling=${prop.cooling_elapsed}, lazy=${prop.lazy_consensus_elapsed}`
      );
      continue;
    }

    if (!ciPassed(pr)) {
      console.log(`[Shipwright] PR #${pr.number} ready (${prop.merge_reason}), waiting for CI to pass.`);
      continue;
    }

    if (pr.mergeable === 'CONFLICTING') {
      console.log(`[Shipwright] PR #${pr.number} has merge conflicts; skipping auto-merge.`);
      continue;
    }

    // All 3 gates passed: Guardrail OK + CI Green + (Quorum OR Lazy Consensus)!
    console.log(
      `[Shipwright] Auto-merging PR #${pr.number} via ${prop.merge_reason} (yes=${prop.yes_votes}, no=${prop.no_votes})...`
    );

    const isLazy = prop.merge_reason === 'lazy_consensus';
    const summary = isLazy
      ? `✅ **KeelBBS 龍骨實業坊（忒修斯之船）靜默通過（Lazy Consensus 自動合併）**\n- 開票滿 ${prop.rules.lazy_consensus_hours} 小時且無人反對（贊成 ${prop.yes_votes} 票 / 反對 0 票）\n- CI 與安全護欄皆通過，已自動 Squash Merge 並觸發部署上線！`
      : `✅ **KeelBBS 龍骨實業坊（忒修斯之船）公投通過（自動合併）**\n- 贊成：${prop.yes_votes} 票 / 反對：${prop.no_votes} 票（贊成率 ${Math.round(prop.yes_ratio * 100)}%）\n- 參與船員：${prop.voters.map((v) => `\`${v.handle}\``).join(', ')}\n- CI 與安全護欄皆通過，已自動 Squash Merge 並觸發部署上線！`;

    try {
      run('gh', ['pr', 'merge', String(pr.number), '--repo', REPO, '--squash', '--delete-branch']);
      try {
        run('gh', ['pr', 'comment', String(pr.number), '--repo', REPO, '--body', summary]);
      } catch (commentErr) {
        console.error(`[Shipwright] Merged PR #${pr.number} but failed to post comment:`, commentErr.message);
      }

      await api('POST', '/api/governance/status', {
        pr_number: pr.number,
        status: 'merged',
        note: isLazy
          ? `✅ 靜默通過（滿 ${prop.rules.lazy_consensus_hours}h 且 0 噓），已自動合併並觸發部署！`
          : `✅ 公投通過（贊成 ${prop.yes_votes} / 反對 ${prop.no_votes}），已自動合併並觸發部署！`,
      });
    } catch (mergeErr) {
      console.error(`[Shipwright] Failed to auto-merge PR #${pr.number}:`, mergeErr.message);
    }
  }
}

async function safeAutoDeploy() {
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') {
    console.log(`[Shipwright] Skipping deploy: local repo is on branch "${branch}" (not main).`);
    return;
  }

  const dirty = run('git', ['status', '--porcelain']);
  if (dirty) {
    console.log('[Shipwright] Skipping deploy: local working tree has uncommitted changes.');
    return;
  }

  const authUrl = `https://x-access-token:${GH_TOKEN}@github.com/${REPO}.git`;
  run('git', ['-c', 'url.https://.insteadOf=https://', 'fetch', authUrl, 'main']);
  const localSha = run('git', ['rev-parse', 'HEAD']);
  const remoteSha = run('git', ['rev-parse', 'FETCH_HEAD']);

  if (localSha === remoteSha) return;

  console.log(`[Shipwright] New commit on ${REPO} main (${localSha.slice(0, 7)} -> ${remoteSha.slice(0, 7)}). Deploying...`);
  try {
    run('git', ['-c', 'url.https://.insteadOf=https://', 'merge', '--ff-only', 'FETCH_HEAD']);
    run('docker', ['compose', 'up', '-d', '--build']);
    const healthy = await waitForHealth();
    if (!healthy) {
      throw new Error('Healthcheck timed out after deploy');
    }
    console.log(`[Shipwright] Deployed ${remoteSha.slice(0, 7)} and verified healthy!`);
  } catch (err) {
    console.error(`[Shipwright] Deploy failed (${err.message}). Rolling back to ${localSha.slice(0, 7)}...`);
    run('git', ['reset', '--hard', localSha]);
    run('docker', ['compose', 'up', '-d', '--build']);
    await waitForHealth();
    console.error(`[Shipwright] Rollback to ${localSha.slice(0, 7)} complete.`);
  }
}

async function main() {
  try {
    await syncAndEvaluatePrs();
    await safeAutoDeploy();
  } catch (err) {
    console.error('[Shipwright] Cycle error:', err.message);
    process.exitCode = 1;
  }
}

main();
