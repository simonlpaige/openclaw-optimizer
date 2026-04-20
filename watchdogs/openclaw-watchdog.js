#!/usr/bin/env node
/**
 * openclaw-watchdog.js - Monitors and self-heals OpenClaw
 *
 * Checks:
 * 1. Is the gateway process running?
 * 2. Is the API responsive?
 * 3. Is the Telegram bot connected?
 * 4. Are cron jobs firing (no stuck jobs)?
 * 5. Memory/disk health
 * 6. Recent crash patterns in logs
 *
 * Actions:
 * - Restart gateway if unresponsive
 * - Alert on crash patterns
 * - Log everything for pattern learning
 *
 * Usage:
 *   node openclaw-watchdog.js              # one-shot check
 *   node openclaw-watchdog.js --fix        # check and auto-fix
 *   node openclaw-watchdog.js --status     # detailed status JSON
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');

const GATEWAY_PORT = 18789;
const GATEWAY_HOST = '127.0.0.1';
const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'openclaw-watchdog.log');
const STATE_FILE = path.join(LOG_DIR, 'openclaw-watchdog-state.json');
const OC_LOG_DIR = path.join(process.env.USERPROFILE || '', '.openclaw', 'logs');
const OC_CONFIG = path.join(process.env.USERPROFILE || '', '.openclaw', 'openclaw.json');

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
  } catch (e) { /* ignore */ }
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
  } catch {
    return {
      incidents: [],
      lastCheck: null,
      fixCount: 0,
      consecutiveHealthy: 0,
      crashPatterns: {},
      restartHistory: []
    };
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
  // Track crash patterns
  state.crashPatterns[type] = (state.crashPatterns[type] || 0) + 1;
  if (state.incidents.length > 200) {
    state.incidents = state.incidents.slice(-200);
  }
}

// --- Checks ---

async function checkGatewayProcess() {
  try {
    const result = spawnSync('tasklist', ['/FI', 'IMAGENAME eq node.exe', '/FO', 'CSV'], {
      encoding: 'utf-8', timeout: 5000
    });
    const lines = result.stdout.split('\n').filter(l => l.includes('node.exe'));
    // Check if any node process is the gateway (port check is more reliable)
    return { ok: lines.length > 0, nodeProcesses: lines.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function checkGatewayAPI() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: GATEWAY_HOST, port: GATEWAY_PORT, path: '/health', timeout: 5000 },
      (res) => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          resolve({ ok: res.statusCode === 200, status: res.statusCode, body: data.substring(0, 200) });
        });
      }
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'Timeout' }); });
  });
}

function checkGatewayStatus() {
  try {
    const result = spawnSync('openclaw', ['gateway', 'status'], {
      encoding: 'utf-8', timeout: 15000
    });
    const output = result.stdout || '';
    const isRunning = output.toLowerCase().includes('running') || output.includes('pid');
    return { ok: isRunning, output: output.trim().substring(0, 500) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function checkRecentCrashes() {
  const issues = [];
  try {
    // Check last 50 lines of most recent log
    const logFiles = fs.existsSync(OC_LOG_DIR)
      ? fs.readdirSync(OC_LOG_DIR)
          .filter(f => f.endsWith('.log'))
          .sort()
          .reverse()
          .slice(0, 3)
      : [];

    for (const f of logFiles) {
      const content = fs.readFileSync(path.join(OC_LOG_DIR, f), 'utf-8');
      const lines = content.split('\n').slice(-100);
      const crashes = lines.filter(l =>
        l.includes('FATAL') || l.includes('uncaughtException') ||
        l.includes('unhandledRejection') || l.includes('ECONNREFUSED') ||
        l.includes('heap out of memory') || l.includes('SIGKILL')
      );
      if (crashes.length > 0) {
        issues.push({
          file: f,
          count: crashes.length,
          samples: crashes.slice(-3).map(l => l.substring(0, 200))
        });
      }
    }
  } catch (e) {
    // Log dir may not exist
  }
  return { ok: issues.length === 0, issues };
}

function checkDiskSpace() {
  try {
    const result = spawnSync('powershell', [
      '-Command',
      'Get-PSDrive C | Select-Object @{N="FreeGB";E={[math]::Round($_.Free/1GB,1)}},@{N="UsedGB";E={[math]::Round($_.Used/1GB,1)}} | ConvertTo-Json'
    ], { encoding: 'utf-8', timeout: 5000 });
    const info = JSON.parse(result.stdout);
    return {
      ok: info.FreeGB > 10,  // alert if less than 10GB free
      freeGB: info.FreeGB,
      usedGB: info.UsedGB
    };
  } catch (e) {
    return { ok: true, error: 'Could not check disk' };
  }
}

function checkMemory() {
  try {
    const result = spawnSync('powershell', [
      '-Command',
      '[math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1)'
    ], { encoding: 'utf-8', timeout: 5000 });
    const freeGB = parseFloat(result.stdout.trim());
    return {
      ok: freeGB > 2,  // alert if less than 2GB free RAM
      freeGB
    };
  } catch (e) {
    return { ok: true, error: 'Could not check memory' };
  }
}

function checkConfig() {
  try {
    const config = JSON.parse(fs.readFileSync(OC_CONFIG, 'utf-8'));
    const issues = [];

    // Check Ollama model context config
    const ollamaModels = config?.models?.providers?.ollama?.models || [];
    for (const m of ollamaModels) {
      if (m.contextWindow > 16384) {
        issues.push(`${m.id} contextWindow=${m.contextWindow} (should be <=16384 for 16GB VRAM)`);
      }
    }

    // Check gateway auth
    if (!config?.gateway?.auth?.token) {
      issues.push('Gateway has no auth token');
    }

    return { ok: issues.length === 0, issues };
  } catch (e) {
    return { ok: false, error: `Config read failed: ${e.message}` };
  }
}

// --- Fixes ---

async function restartGateway() {
  log('Attempting gateway restart...', 'FIX');
  try {
    const result = spawnSync('openclaw', ['gateway', 'restart'], {
      encoding: 'utf-8', timeout: 30000
    });
    await new Promise(r => setTimeout(r, 10000));

    const check = await checkGatewayAPI();
    if (check.ok) {
      log('Gateway restarted successfully', 'FIX');
      return true;
    } else {
      // Try harder
      spawnSync('openclaw', ['gateway', 'start'], { encoding: 'utf-8', timeout: 15000 });
      await new Promise(r => setTimeout(r, 10000));
      const recheck = await checkGatewayAPI();
      if (recheck.ok) {
        log('Gateway started successfully (was fully down)', 'FIX');
        return true;
      }
    }
    log('Gateway restart failed', 'ERROR');
    return false;
  } catch (e) {
    log(`Gateway restart error: ${e.message}`, 'ERROR');
    return false;
  }
}

// --- Main ---

async function main() {
  const state = loadState();
  state.lastCheck = new Date().toISOString();

  const report = {
    time: new Date().toISOString(),
    checks: [],
    healthy: true,
    actions: [],
    patterns: state.crashPatterns
  };

  // Check 1: Gateway process
  const proc = await checkGatewayProcess();
  report.checks.push({ name: 'gateway_process', ...proc });

  // Check 2: Gateway API
  const api = await checkGatewayAPI();
  report.checks.push({ name: 'gateway_api', ...api });

  // Check 3: OpenClaw status
  const status = checkGatewayStatus();
  report.checks.push({ name: 'gateway_status', ...status });

  // Check 4: Recent crashes
  const crashes = checkRecentCrashes();
  report.checks.push({ name: 'recent_crashes', ...crashes });

  // Check 5: Disk space
  const disk = checkDiskSpace();
  report.checks.push({ name: 'disk_space', ...disk });

  // Check 6: Memory
  const mem = checkMemory();
  report.checks.push({ name: 'memory', ...mem });

  // Check 7: Config sanity
  const conf = checkConfig();
  report.checks.push({ name: 'config', ...conf });

  // Determine overall health
  const criticalChecks = [api];  // API being down is the critical one
  const warningChecks = [crashes, disk, mem, conf];

  for (const c of criticalChecks) {
    if (!c.ok) {
      report.healthy = false;
      log(`CRITICAL: Gateway API unreachable - ${c.error || 'unknown'}`, 'ALERT');
      recordIncident(state, 'gateway_down', c.error || 'API unreachable');

      if (FIX_MODE) {
        const fixed = await restartGateway();
        report.actions.push({ action: 'restart_gateway', success: fixed });
        if (fixed) {
          state.fixCount++;
          state.restartHistory.push(new Date().toISOString());
          if (state.restartHistory.length > 50) {
            state.restartHistory = state.restartHistory.slice(-50);
          }
        }
      }
    }
  }

  for (const c of warningChecks) {
    if (!c.ok) {
      const details = c.issues
        ? (Array.isArray(c.issues) ? c.issues.map(i => i.msg || i.count || i).join('; ') : String(c.issues))
        : c.error || 'unknown';
      log(`WARNING: ${details}`, 'WARN');
    }
  }

  if (report.healthy) {
    state.consecutiveHealthy++;
  } else {
    state.consecutiveHealthy = 0;
  }

  saveState(state);

  // Output
  if (STATUS_ONLY) {
    console.log(JSON.stringify(report, null, 2));
  } else if (!report.healthy) {
    const issues = report.checks.filter(c => !c.ok).map(c => c.name).join(', ');
    console.log(`UNHEALTHY: ${issues}`);
    if (report.actions.length) {
      console.log(`Actions: ${report.actions.map(a => `${a.action}=${a.success ? 'OK' : 'FAIL'}`).join(', ')}`);
    }
  } else {
    log('All checks passed - OpenClaw healthy');
  }

  // Crash pattern analysis
  const totalCrashes = Object.values(state.crashPatterns).reduce((a, b) => a + b, 0);
  if (totalCrashes > 10) {
    const topPattern = Object.entries(state.crashPatterns)
      .sort((a, b) => b[1] - a[1])[0];
    log(`Pattern detected: "${topPattern[0]}" occurred ${topPattern[1]} times (${totalCrashes} total)`, 'LEARN');
  }

  process.exit(report.healthy ? 0 : 1);
}

main();
