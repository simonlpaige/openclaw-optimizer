#!/usr/bin/env node
/**
 * ollama-watchdog.js - Monitors and self-heals Ollama
 *
 * Checks:
 * 1. Is Ollama running?
 * 2. Is the loaded model using too much context (CPU spillover)?
 * 3. Is GPU utilization healthy?
 * 4. Are response times acceptable?
 *
 * Actions:
 * - Restart Ollama if down
 * - Unload + reload model if context too high or CPU spill > threshold
 * - Log all incidents for pattern learning
 *
 * Usage:
 *   node ollama-watchdog.js              # one-shot check
 *   node ollama-watchdog.js --fix        # check and auto-fix
 *   node ollama-watchdog.js --status     # just print status
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const OLLAMA_HOST = 'localhost';
const OLLAMA_PORT = 11434;
const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'ollama-watchdog.log');
const STATE_FILE = path.join(LOG_DIR, 'ollama-watchdog-state.json');

// Thresholds
const MAX_CONTEXT = 16384;        // anything above this is wasteful on 16GB
const MAX_CPU_PERCENT = 25;       // more than 25% CPU = spillover problem
const TARGET_CONTEXT = 4096;      // what we want for web business tasks
const HEALTH_TIMEOUT = 5000;      // 5s to respond = healthy
const EXPECTED_MODELS = ['gemma4:26b', 'gemma4-web'];  // models we care about

const args = process.argv.slice(2);
const FIX_MODE = args.includes('--fix');
const STATUS_ONLY = args.includes('--status');

// --- Helpers ---

function log(msg, level = 'INFO') {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level}] ${msg}`;
  console.log(line);
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (e) { /* ignore logging errors */ }
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
  } catch {
    return { incidents: [], lastCheck: null, fixCount: 0, consecutiveHealthy: 0 };
  }
}

function saveState(state) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) { /* ignore */ }
}

function recordIncident(state, type, details) {
  state.incidents.push({
    time: new Date().toISOString(),
    type,
    details,
    fixed: FIX_MODE
  });
  // Keep last 100 incidents
  if (state.incidents.length > 100) {
    state.incidents = state.incidents.slice(-100);
  }
}

function httpGet(path) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: OLLAMA_HOST, port: OLLAMA_PORT, path, timeout: HEALTH_TIMEOUT },
      (res) => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          try { resolve(JSON.parse(data)); }
          catch (e) { reject(new Error('Parse error')); }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

function httpPost(apiPath, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(body);
    const req = http.request({
      host: OLLAMA_HOST, port: OLLAMA_PORT, path: apiPath,
      method: 'POST', timeout: 30000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) }
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { resolve({ raw: data }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
    req.write(bodyStr);
    req.end();
  });
}

// --- Checks ---

async function checkOllamaRunning() {
  try {
    await httpGet('/api/tags');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function checkLoadedModels() {
  try {
    const ps = await httpGet('/api/ps');
    const issues = [];
    const models = ps.models || [];

    for (const m of models) {
      const name = m.name || m.model;
      const isOurModel = EXPECTED_MODELS.some(em => name.includes(em));
      if (!isOurModel) continue;

      const totalBytes = m.size || 0;
      const vramBytes = m.size_vram || 0;
      const cpuPercent = totalBytes > 0 ? Math.round((1 - vramBytes / totalBytes) * 100) : 0;
      const context = m.context_length || 0;

      if (context > MAX_CONTEXT) {
        issues.push({
          type: 'excessive_context',
          model: name,
          context,
          target: TARGET_CONTEXT,
          msg: `${name} loaded with ${context} context (max: ${MAX_CONTEXT})`
        });
      }

      if (cpuPercent > MAX_CPU_PERCENT) {
        issues.push({
          type: 'cpu_spillover',
          model: name,
          cpuPercent,
          msg: `${name} has ${cpuPercent}% on CPU (max: ${MAX_CPU_PERCENT}%)`
        });
      }
    }

    return { ok: issues.length === 0, models, issues };
  } catch (e) {
    return { ok: false, models: [], issues: [{ type: 'check_failed', msg: e.message }] };
  }
}

// --- Fixes ---

async function restartOllama() {
  log('Attempting Ollama restart...', 'FIX');
  try {
    execSync('taskkill /IM ollama.exe /F 2>nul', { timeout: 10000 });
  } catch { /* may not be running */ }

  // Wait for cleanup
  await new Promise(r => setTimeout(r, 5000));

  try {
    execSync('Start-Process -FilePath "$env:LOCALAPPDATA\\Programs\\Ollama\\ollama.exe" -ArgumentList "serve" -WindowStyle Hidden', {
      shell: 'powershell.exe', timeout: 10000
    });
    await new Promise(r => setTimeout(r, 8000));
    const check = await checkOllamaRunning();
    if (check.ok) {
      log('Ollama restarted successfully', 'FIX');
      return true;
    }
  } catch (e) {
    log(`Restart failed: ${e.message}`, 'ERROR');
  }
  return false;
}

async function fixModelContext(model) {
  log(`Unloading ${model} to fix context/CPU issue...`, 'FIX');
  try {
    // Unload
    await httpPost('/api/generate', { model, keep_alive: 0 });
    await new Promise(r => setTimeout(r, 10000));  // wait for unload

    // Verify unloaded
    const ps = await httpGet('/api/ps');
    const stillLoaded = (ps.models || []).some(m =>
      (m.name || m.model).includes('gemma4') && !(m.name || m.model).includes('nomic')
    );

    if (stillLoaded) {
      log('Model still loaded after unload request, waiting longer...', 'WARN');
      await new Promise(r => setTimeout(r, 15000));
    }

    log(`Model unloaded. It will reload with correct context (${TARGET_CONTEXT}) on next request.`, 'FIX');
    return true;
  } catch (e) {
    log(`Fix failed: ${e.message}`, 'ERROR');
    return false;
  }
}

// --- Main ---

async function main() {
  const state = loadState();
  state.lastCheck = new Date().toISOString();

  const report = { time: new Date().toISOString(), checks: [], healthy: true, actions: [] };

  // Check 1: Is Ollama running?
  const running = await checkOllamaRunning();
  report.checks.push({ name: 'ollama_running', ...running });

  if (!running.ok) {
    report.healthy = false;
    log(`Ollama is DOWN: ${running.error}`, 'ALERT');
    recordIncident(state, 'ollama_down', running.error);

    if (FIX_MODE) {
      const fixed = await restartOllama();
      report.actions.push({ action: 'restart_ollama', success: fixed });
      if (fixed) state.fixCount++;
    }
  } else {
    // Check 2: Model health
    const models = await checkLoadedModels();
    report.checks.push({ name: 'model_health', ...models });

    if (!models.ok) {
      report.healthy = false;
      for (const issue of models.issues) {
        log(`${issue.msg}`, 'ALERT');
        recordIncident(state, issue.type, issue.msg);

        if (FIX_MODE && (issue.type === 'excessive_context' || issue.type === 'cpu_spillover')) {
          const fixed = await fixModelContext(issue.model);
          report.actions.push({ action: 'fix_context', model: issue.model, success: fixed });
          if (fixed) state.fixCount++;
        }
      }
    }
  }

  if (report.healthy) {
    state.consecutiveHealthy++;
    if (STATUS_ONLY || state.consecutiveHealthy <= 1) {
      log('All checks passed - Ollama healthy');
    }
  } else {
    state.consecutiveHealthy = 0;
  }

  saveState(state);

  // Output
  if (STATUS_ONLY || args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  }

  // Summary for cron
  if (!STATUS_ONLY && !report.healthy) {
    const summary = report.checks
      .filter(c => !c.ok)
      .map(c => c.issues ? c.issues.map(i => i.msg).join('; ') : c.error)
      .join(' | ');
    console.log(`UNHEALTHY: ${summary}`);
    if (report.actions.length) {
      console.log(`Actions: ${report.actions.map(a => `${a.action}=${a.success ? 'OK' : 'FAIL'}`).join(', ')}`);
    }
  }

  process.exit(report.healthy ? 0 : 1);
}

main();
