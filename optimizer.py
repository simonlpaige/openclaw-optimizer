#!/usr/bin/env python3
"""
OpenClaw System Optimizer
Keeps your OpenClaw instance lean and goal-focused.

Audits: cron jobs, Ollama models, workspace bloat, memory usage,
injected context size, and generates actionable recommendations.

Usage:
  python optimizer.py                  # Full audit, report only
  python optimizer.py --fix            # Auto-fix safe issues
  python optimizer.py --json           # JSON output for piping
  python optimizer.py --section cron   # Run specific section
"""

import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path
from dataclasses import dataclass, field, asdict
from typing import Optional

# --- Config ---
WORKSPACE = Path(os.environ.get("OPENCLAW_WORKSPACE", Path.home() / ".openclaw" / "workspace"))
INJECTED_FILES = ["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md", "USER.md", "HEARTBEAT.md", "MEMORY.md", "BOOTSTRAP.md"]
TOKENS_PER_KB = 256  # rough estimate for markdown
MAX_INJECTED_TOKENS = 4000  # target ceiling for injected context
OLLAMA_MODELS_ESSENTIAL = {"nomic-embed-text"}  # never recommend removing these

# --- Data classes ---
@dataclass
class Finding:
    section: str
    severity: str  # info, warn, critical
    message: str
    fix_cmd: Optional[str] = None
    auto_fixable: bool = False

@dataclass
class AuditReport:
    timestamp: str = ""
    findings: list = field(default_factory=list)
    metrics: dict = field(default_factory=dict)
    score: int = 100  # health score 0-100

    def add(self, finding: Finding):
        self.findings.append(finding)
        if finding.severity == "critical":
            self.score -= 15
        elif finding.severity == "warn":
            self.score -= 5
        self.score = max(0, self.score)


def run_cmd(cmd: str, timeout: int = 30) -> tuple[int, str]:
    """Run a shell command, return (returncode, output)."""
    try:
        r = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
        return r.returncode, (r.stdout + r.stderr).strip()
    except subprocess.TimeoutExpired:
        return 1, "TIMEOUT"
    except Exception as e:
        return 1, str(e)


# --- Auditors ---

def audit_injected_context(report: AuditReport):
    """Check total size of workspace files injected into every prompt."""
    total_bytes = 0
    file_sizes = {}
    for fname in INJECTED_FILES:
        fpath = WORKSPACE / fname
        if fpath.exists():
            size = fpath.stat().st_size
            total_bytes += size
            file_sizes[fname] = size

    total_kb = total_bytes / 1024
    est_tokens = int(total_kb * TOKENS_PER_KB)
    report.metrics["injected_context"] = {
        "total_bytes": total_bytes,
        "est_tokens": est_tokens,
        "files": {k: v for k, v in sorted(file_sizes.items(), key=lambda x: -x[1])}
    }

    if est_tokens > MAX_INJECTED_TOKENS:
        report.add(Finding(
            "context", "warn",
            f"Injected context ~{est_tokens} tokens (target: <{MAX_INJECTED_TOKENS}). "
            f"Largest: {max(file_sizes, key=file_sizes.get)} ({file_sizes[max(file_sizes, key=file_sizes.get)]//1024}KB)"
        ))
    else:
        report.add(Finding("context", "info", f"Injected context ~{est_tokens} tokens — within budget."))


def audit_workspace_bloat(report: AuditReport):
    """Check for large or stale files in workspace root."""
    large_files = []
    total_size = 0
    for f in WORKSPACE.iterdir():
        if f.is_file():
            size = f.stat().st_size
            total_size += size
            if size > 10240 and f.suffix == ".md":  # >10KB markdown
                large_files.append((f.name, size))

    report.metrics["workspace"] = {
        "total_root_bytes": total_size,
        "large_files": [(n, s) for n, s in sorted(large_files, key=lambda x: -x[1])]
    }

    for name, size in large_files:
        if name not in INJECTED_FILES:
            report.add(Finding(
                "workspace", "info",
                f"{name} is {size//1024}KB — consider archiving if stale."
            ))


def audit_memory_files(report: AuditReport):
    """Check memory directory for stale/oversized daily files."""
    mem_dir = WORKSPACE / "memory"
    if not mem_dir.exists():
        report.add(Finding("memory", "warn", "No memory/ directory found."))
        return

    files = sorted(mem_dir.glob("*.md"))
    total_size = sum(f.stat().st_size for f in files)
    report.metrics["memory"] = {
        "file_count": len(files),
        "total_bytes": total_size
    }

    # Check for files older than 14 days that aren't archive.md
    cutoff = datetime.now() - timedelta(days=14)
    stale = []
    for f in files:
        if f.name == "archive.md":
            continue
        try:
            date_str = f.stem  # YYYY-MM-DD
            if len(date_str) == 10:
                fdate = datetime.strptime(date_str, "%Y-%m-%d")
                if fdate < cutoff:
                    stale.append(f.name)
        except ValueError:
            pass

    if stale:
        report.add(Finding(
            "memory", "info",
            f"{len(stale)} memory files older than 14 days. Consider promoting key items to MEMORY.md and archiving."
        ))

    if total_size > 512 * 1024:  # >512KB total
        report.add(Finding(
            "memory", "warn",
            f"Memory directory is {total_size//1024}KB — getting heavy. Archive older entries."
        ))


def audit_ollama(report: AuditReport):
    """Check Ollama models for unused/oversized entries."""
    code, output = run_cmd("ollama list")
    if code != 0:
        report.add(Finding("ollama", "info", "Ollama not running or not installed."))
        return

    models = []
    total_size_gb = 0
    for line in output.splitlines()[1:]:  # skip header
        parts = line.split()
        if len(parts) >= 3:
            name = parts[0]
            size_str = parts[2] + " " + parts[3] if len(parts) > 3 else parts[2]
            models.append({"name": name, "size": size_str})
            # Parse size
            try:
                num = float(parts[2])
                unit = parts[3].upper() if len(parts) > 3 else ""
                if "GB" in unit:
                    total_size_gb += num
                elif "MB" in unit:
                    total_size_gb += num / 1024
            except (ValueError, IndexError):
                pass

    report.metrics["ollama"] = {
        "models": models,
        "total_size_gb": round(total_size_gb, 1)
    }

    # Flag models that aren't essential and aren't the primary model
    for m in models:
        name = m["name"].split(":")[0]
        if name not in OLLAMA_MODELS_ESSENTIAL:
            # Check if model was used recently via ps
            code2, ps_out = run_cmd("ollama ps")
            if name not in ps_out:
                report.add(Finding(
                    "ollama", "info",
                    f"Model '{m['name']}' ({m['size']}) not currently loaded. Verify it's still needed.",
                    fix_cmd=f"ollama rm {m['name']}"
                ))


def audit_cron_jobs(report: AuditReport):
    """Check OpenClaw cron jobs for dead/overlapping entries."""
    code, output = run_cmd("openclaw cron list")
    if code != 0:
        report.add(Finding("cron", "warn", "Could not list cron jobs."))
        return

    jobs = []
    lines = output.splitlines()
    if len(lines) <= 1:
        report.add(Finding("cron", "info", "No cron jobs configured."))
        return

    # Parse the table output
    for line in lines[1:]:  # skip header
        parts = line.split()
        if len(parts) >= 2:
            job_id = parts[0]
            # Find status
            status = "unknown"
            for p in parts:
                if p in ("ok", "idle", "error", "disabled"):
                    status = p
                    break
            jobs.append({"id": job_id, "status": status, "raw": line.strip()})

    report.metrics["cron"] = {"job_count": len(jobs), "jobs": jobs}

    error_jobs = [j for j in jobs if j["status"] == "error"]
    idle_jobs = [j for j in jobs if j["status"] == "idle"]

    if error_jobs:
        report.add(Finding(
            "cron", "critical",
            f"{len(error_jobs)} cron job(s) in error state. Review and fix or remove."
        ))

    if len(idle_jobs) > len(jobs) // 2 and len(jobs) > 3:
        report.add(Finding(
            "cron", "info",
            f"{len(idle_jobs)}/{len(jobs)} cron jobs idle — verify they're still needed."
        ))


def audit_processes(report: AuditReport):
    """Check system memory usage for OpenClaw-related processes."""
    code, output = run_cmd(
        'powershell -c "Get-Process | Where-Object { $_.ProcessName -match \'ollama|node|paperclip\' } | '
        'Select-Object ProcessName, Id, @{N=\'MemMB\';E={[math]::Round($_.WorkingSet64/1MB)}} | '
        'Sort-Object MemMB -Descending | ConvertTo-Json"'
    )
    if code != 0:
        # Try unix-style
        code, output = run_cmd("ps aux | grep -E 'ollama|node|openclaw' | grep -v grep")
        if code != 0:
            report.add(Finding("processes", "info", "Could not audit processes."))
            return

    try:
        procs = json.loads(output)
        if isinstance(procs, dict):
            procs = [procs]
    except json.JSONDecodeError:
        report.add(Finding("processes", "info", "Could not parse process list."))
        return

    total_mb = sum(p.get("MemMB", 0) for p in procs)
    report.metrics["processes"] = {
        "total_mem_mb": total_mb,
        "count": len(procs),
        "top_5": [{"name": p.get("ProcessName", "?"), "mem_mb": p.get("MemMB", 0)} for p in procs[:5]]
    }

    if total_mb > 2048:
        report.add(Finding(
            "processes", "warn",
            f"OpenClaw-related processes using {total_mb}MB RAM. Consider restarting bloated services."
        ))
    else:
        report.add(Finding("processes", "info", f"Process memory: {total_mb}MB — healthy."))


def audit_disk_cache(report: AuditReport):
    """Check for large caches/logs that can be cleaned."""
    paths_to_check = [
        (Path.home() / ".openclaw" / "logs", "OpenClaw logs"),
        (Path.home() / ".ollama" / "models", "Ollama models cache"),
    ]

    for path, label in paths_to_check:
        if path.exists():
            try:
                total = sum(f.stat().st_size for f in path.rglob("*") if f.is_file())
                report.metrics.setdefault("disk", {})[label] = total
                if total > 500 * 1024 * 1024:  # >500MB
                    report.add(Finding(
                        "disk", "info",
                        f"{label}: {total // (1024*1024)}MB"
                    ))
            except PermissionError:
                pass


def audit_openclaw_version(report: AuditReport):
    """Check if OpenClaw is up to date."""
    code, version = run_cmd("openclaw --version")
    if code != 0:
        report.add(Finding("version", "warn", "Could not determine OpenClaw version."))
        return

    report.metrics["openclaw_version"] = version.strip()

    # Check npm for latest
    code, npm_out = run_cmd("npm view openclaw version")
    if code == 0:
        latest = npm_out.strip()
        report.metrics["openclaw_latest"] = latest
        current = version.strip().split()[1] if " " in version.strip() else version.strip()
        if current != latest:
            report.add(Finding(
                "version", "info",
                f"OpenClaw {current} installed, {latest} available.",
                fix_cmd=f"npm update -g openclaw"
            ))
        else:
            report.add(Finding("version", "info", f"OpenClaw {current} — up to date."))


# --- Report formatting ---

def format_report(report: AuditReport, json_mode: bool = False) -> str:
    if json_mode:
        return json.dumps(asdict(report), indent=2, default=str)

    # Severity breakdown for the summary line
    n_critical = sum(1 for f in report.findings if f.severity == "critical")
    n_warn = sum(1 for f in report.findings if f.severity == "warn")
    n_info = sum(1 for f in report.findings if f.severity == "info")
    breakdown = f"{n_critical} critical, {n_warn} warnings, {n_info} info"

    lines = [
        f"# OpenClaw System Audit — {report.timestamp}",
        f"## Health Score: {report.score}/100",
        f"*Findings: {breakdown} — score deductions: critical=−15, warn=−5, info=0*",
        ""
    ]

    # Group findings by section
    sections = {}
    for f in report.findings:
        sections.setdefault(f.section, []).append(f)

    severity_icon = {"critical": "🔴", "warn": "🟡", "info": "🟢"}

    for section, findings in sections.items():
        lines.append(f"### {section.title()}")
        for f in findings:
            icon = severity_icon.get(f.severity, "⚪")
            lines.append(f"- {icon} {f.message}")
            if f.fix_cmd:
                lines.append(f"  - Fix: `{f.fix_cmd}`")
        lines.append("")

    # Metrics summary
    lines.append("### Metrics")
    ctx = report.metrics.get("injected_context", {})
    if ctx:
        lines.append(f"- Injected context: ~{ctx.get('est_tokens', '?')} tokens")
    proc = report.metrics.get("processes", {})
    if proc:
        lines.append(f"- Process memory: {proc.get('total_mem_mb', '?')}MB")
    ollama = report.metrics.get("ollama", {})
    if ollama:
        lines.append(f"- Ollama models: {len(ollama.get('models', []))} ({ollama.get('total_size_gb', '?')}GB)")
    cron = report.metrics.get("cron", {})
    if cron:
        lines.append(f"- Cron jobs: {cron.get('job_count', '?')}")
    mem = report.metrics.get("memory", {})
    if mem:
        lines.append(f"- Memory files: {mem.get('file_count', '?')} ({mem.get('total_bytes', 0)//1024}KB)")

    return "\n".join(lines)


def apply_fixes(report: AuditReport, dry_run: bool = False):
    """Apply auto-fixable findings."""
    fixed = 0
    for f in report.findings:
        if f.auto_fixable and f.fix_cmd:
            if dry_run:
                print(f"[DRY RUN] Would run: {f.fix_cmd}")
            else:
                print(f"[FIX] Running: {f.fix_cmd}")
                code, out = run_cmd(f.fix_cmd)
                if code == 0:
                    print(f"  ✅ Done")
                    fixed += 1
                else:
                    print(f"  ❌ Failed: {out}")
    return fixed


# --- History tracking ---

def save_history(report: AuditReport):
    """Append report metrics to history for trend tracking."""
    history_file = WORKSPACE / "tools" / "openclaw-optimizer" / "audit-history.jsonl"
    history_file.parent.mkdir(parents=True, exist_ok=True)
    entry = {
        "timestamp": report.timestamp,
        "score": report.score,
        "injected_tokens": report.metrics.get("injected_context", {}).get("est_tokens", 0),
        "process_mem_mb": report.metrics.get("processes", {}).get("total_mem_mb", 0),
        "cron_jobs": report.metrics.get("cron", {}).get("job_count", 0),
        "memory_files": report.metrics.get("memory", {}).get("file_count", 0),
        "findings_critical": len([f for f in report.findings if f.severity == "critical"]),
        "findings_warn": len([f for f in report.findings if f.severity == "warn"]),
    }
    with open(history_file, "a") as fh:
        fh.write(json.dumps(entry) + "\n")


def show_trends():
    """Show score trend from history."""
    history_file = WORKSPACE / "tools" / "openclaw-optimizer" / "audit-history.jsonl"
    if not history_file.exists():
        print("No audit history yet.")
        return

    entries = []
    with open(history_file) as fh:
        for line in fh:
            try:
                entries.append(json.loads(line))
            except json.JSONDecodeError:
                continue

    if len(entries) < 2:
        print("Need at least 2 audits for trends.")
        return

    latest = entries[-1]
    prev = entries[-2]
    delta = latest["score"] - prev["score"]
    arrow = "↑" if delta > 0 else "↓" if delta < 0 else "→"
    print(f"\nTrend: {prev['score']} → {latest['score']} ({arrow}{abs(delta)})")
    print(f"Token trend: {prev['injected_tokens']} → {latest['injected_tokens']}")
    print(f"Memory trend: {prev['process_mem_mb']}MB → {latest['process_mem_mb']}MB")


# --- Main ---

def main():
    parser = argparse.ArgumentParser(description="OpenClaw System Optimizer")
    parser.add_argument("--fix", action="store_true", help="Auto-fix safe issues")
    parser.add_argument("--dry-run", action="store_true", help="Show what --fix would do")
    parser.add_argument("--json", action="store_true", help="JSON output")
    parser.add_argument("--section", type=str, help="Run specific section only")
    parser.add_argument("--trends", action="store_true", help="Show score trends")
    args = parser.parse_args()

    if args.trends:
        show_trends()
        return

    report = AuditReport(timestamp=datetime.now().isoformat())

    auditors = {
        "context": audit_injected_context,
        "workspace": audit_workspace_bloat,
        "memory": audit_memory_files,
        "ollama": audit_ollama,
        "cron": audit_cron_jobs,
        "processes": audit_processes,
        "disk": audit_disk_cache,
        "version": audit_openclaw_version,
    }

    if args.section:
        if args.section in auditors:
            auditors[args.section](report)
        else:
            print(f"Unknown section: {args.section}. Available: {', '.join(auditors.keys())}")
            sys.exit(1)
    else:
        for name, fn in auditors.items():
            try:
                fn(report)
            except Exception as e:
                report.add(Finding(name, "warn", f"Audit failed: {e}"))

    # Save history
    save_history(report)

    # Output
    print(format_report(report, json_mode=args.json))

    # Apply fixes if requested
    if args.fix or args.dry_run:
        print("\n--- Auto-Fix ---")
        fixed = apply_fixes(report, dry_run=args.dry_run)
        print(f"\n{fixed} issue(s) fixed.")

    sys.exit(0 if report.score >= 70 else 1)


if __name__ == "__main__":
    main()
