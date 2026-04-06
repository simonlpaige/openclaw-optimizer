# OpenClaw System Optimizer

Keeps your OpenClaw instance lean, fast, and goal-focused. Audits your system and tracks health over time.

## What it checks

| Section | What |
|---------|------|
| **context** | Injected workspace file sizes (token cost per message) |
| **workspace** | Large/stale files in workspace root |
| **memory** | Memory directory bloat, stale daily files |
| **ollama** | Unused/oversized local models |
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

## Scheduling

Recommended: run weekly via OpenClaw cron (Sundays 8am). The tool tracks its own history in `audit-history.jsonl` so you can see trends.

## How it improves

The optimizer tracks metrics over time in `audit-history.jsonl`. Each run appends a snapshot:
- Health score (0-100)
- Token usage from injected context
- Process memory
- Finding counts by severity

Use `--trends` to see if your system is getting leaner or bloating.

## Thresholds

| Metric | Target | Warning |
|--------|--------|---------|
| Injected context | <4,000 tokens | >4,000 |
| Process memory | <2GB | >2GB |
| Memory dir | <512KB | >512KB |
| Individual files | <10KB | >10KB |

## License

MIT
