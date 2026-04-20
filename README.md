# OpenClaw System Optimizer

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Python](https://img.shields.io/badge/Python-3.10%2B-blue)](https://python.org)
[![OpenClaw](https://img.shields.io/badge/OpenClaw-compatible-green)](https://github.com/openclaw/openclaw)

Keeps your [OpenClaw](https://github.com/openclaw/openclaw) instance lean, fast, and goal-focused. Audits your system and tracks health over time.

Built for consumer hardware setups (8-32GB RAM, single GPU) where every token and megabyte counts.

## What it checks

| Section | What |
|---------|------|
| **context** | Injected workspace file sizes (token cost per message) |
| **workspace** | Large/stale files in workspace root |
| **memory** | Memory directory bloat, stale daily files |
| **ollama** | Unused/oversized local models (checks against actual usage) |
| **cron** | Dead, errored, or overlapping cron jobs |
| **processes** | RAM usage of OpenClaw-related processes |
| **disk** | Log/cache sizes |
| **version** | OpenClaw version vs latest |

## Usage

```bash
# Full audit
python optimizer.py

# Auto-fix safe issues
python optimizer.py --fix

# Dry run (show what --fix would do)
python optimizer.py --dry-run

# JSON output (for piping to other tools)
python optimizer.py --json

# Run specific section
python optimizer.py --section cron

# View health score trends
python optimizer.py --trends
```

## Example Output

```
╔══════════════════════════════════════════╗
║  OpenClaw System Health: 87/100         ║
╚══════════════════════════════════════════╝

✅ Context: 2,847 tokens injected (target: <4,000)
✅ Workspace: 12 files, 48KB total
⚠️  Memory: 23 daily files (consider archiving 30+ day old)
✅ Ollama: 2 models loaded, 7.8GB VRAM
⚠️  Cron: 1 job errored 3 times in last 24h
✅ Processes: 1.2GB total RAM
✅ Disk: 340MB logs/cache
✅ Version: v0.9.12 (latest)

2 warnings, 0 errors — Score: 87/100
```

## Health Score Trends

The optimizer tracks metrics over time in `audit-history.jsonl`. Each run appends a snapshot:
- Health score (0-100)
- Token usage from injected context
- Process memory
- Finding counts by severity

Use `--trends` to see if your system is getting leaner or bloating:

```
Health Score (last 8 weeks):
  Week 1: ████████░░ 82
  Week 2: █████████░ 87
  Week 3: █████████░ 89
  Week 4: █████████░ 91
  Week 5: ████████░░ 85  ← model swap
  Week 6: █████████░ 88
  Week 7: █████████░ 90
  Week 8: █████████░ 91
```

## Scheduling

Recommended: run weekly via OpenClaw cron (Sundays 8am):

```json
{
  "schedule": { "kind": "cron", "expr": "0 8 * * 0" },
  "payload": { "kind": "agentTurn", "message": "Run the system optimizer and report findings" }
}
```

## Thresholds

| Metric | Target | Warning |
|--------|--------|---------|
| Injected context | <4,000 tokens | >4,000 |
| Process memory | <2GB | >2GB |
| Memory dir | <512KB | >512KB |
| Individual files | <10KB | >10KB |
| Ollama VRAM | <80% capacity | >80% |

## License

MIT


---

## Watchdogs (Node.js)

In addition to the Python optimizer (cold audits), this repo now ships
two active-monitor watchdogs for continuous health:

### ollama-watchdog.js
Monitors Ollama for:
- Context-window sprawl (catches oversized `num_ctx` requests - the main
  cause of GPU → CPU spillover on 8-16GB VRAM rigs)
- CPU spillover when a model bigger than VRAM gets scheduled
- Process health (Ollama server responding)

Auto-fixes where safe: unloads offending model, relaunches with a sane
`num_ctx`, logs incident to state file.

Run:
```bash
node watchdogs/ollama-watchdog.js           # status check
node watchdogs/ollama-watchdog.js --fix     # check + auto-heal
node watchdogs/ollama-watchdog.js --status  # detailed JSON
```

### openclaw-watchdog.js
Monitors OpenClaw gateway health:
- API responsiveness
- Crash-loop patterns (>N incidents in window)
- Disk + memory headroom

Auto-restarts the gateway if down and restart is safe. Logs incident
history for post-mortem.

Run:
```bash
node watchdogs/openclaw-watchdog.js --fix
```

### Suggested cron
- Ollama watchdog: every 5 minutes
- OpenClaw watchdog: every 10 minutes
- Python optimizer: daily at 8am (cold audit)

The three are independent - run what you need.
