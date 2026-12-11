from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import sys
import time
from collections import Counter

from dotenv import load_dotenv

from backend.config.loader import Company, load_config
from backend.services import health
from backend.services.job_store import JobPostingStore
from backend.services.poller import Poller, format_plan, format_summary

# Load environment variables from .env file
load_dotenv()

log_level = os.getenv("LOG_LEVEL", "INFO").upper()
logging.basicConfig(
    level=getattr(logging, log_level, logging.INFO),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="python -m backend",
        description="Poll job boards configured in backend/config/companies.toml.",
    )
    parser.add_argument(
        "--config", help="Path to a companies.toml (defaults to the bundled one)."
    )
    parser.add_argument(
        "--company",
        action="append",
        default=[],
        help="Only poll this company (repeatable). Works for disabled companies too.",
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="Poll every company, including disabled ones.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Fetch and classify only; no database writes, no Discord.",
    )
    parser.add_argument(
        "--list", action="store_true", help="List companies and tracks, then exit."
    )
    parser.add_argument(
        "--local",
        action="store_true",
        help="Poll the local_only companies (boards that block GitHub's runners, "
        "e.g. Tesla). Run this on your own machine; it adds to the shared database.",
    )
    parser.add_argument(
        "--show",
        action="store_true",
        help="With --dry-run: list every posting that matches a track, not just 5.",
    )
    parser.add_argument(
        "--provider",
        action="append",
        default=[],
        help="Only poll the scheduled companies of this provider (repeatable), "
        "e.g. --provider workday. Used by the per-connector GitHub jobs.",
    )
    parser.add_argument(
        "--groups",
        action="store_true",
        help="Print the scheduled companies' providers as a JSON job matrix, then exit.",
    )
    parser.add_argument(
        "--setup",
        action="store_true",
        help="Create or update the database tables and views, then exit.",
    )
    parser.add_argument(
        "--housekeeping",
        action="store_true",
        help="Re-classify stored postings after track changes and prune old "
        "poll-health rows, then exit.",
    )
    parser.add_argument(
        "--skip-backfill",
        action="store_true",
        help="Don't re-classify stored postings first (the housekeeping job does it).",
    )
    parser.add_argument(
        "--skip-setup",
        action="store_true",
        help="Don't create/alter tables first (a setup step already ran).",
    )
    parser.add_argument(
        "--fail-when-down",
        action="store_true",
        help="Exit 1 if every polled board failed (the connector looks down).",
    )
    parser.add_argument(
        "--every",
        type=float,
        metavar="MINUTES",
        help="Keep polling every MINUTES (Ctrl+C to stop) instead of once.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    config = load_config(args.config)

    if args.list:
        for track in config.tracks:
            print(f"track  {track.key:<12} {track.color_hex}  {track.label}")
        for company in config.companies:
            state = ("loc" if company.local_only else "on ") if company.enabled else "off"
            print(f"[{state}] {company.name:<20} {company.provider}")
        return 0

    if args.groups:
        counts = Counter(c.provider for c in scheduled(config))
        groups = [{"provider": p, "boards": n} for p, n in counts.most_common()]
        print(json.dumps(groups))
        return 0

    if args.setup or args.housekeeping:
        return maintain(config, args)

    companies = select_companies(config, args)
    if companies is None:
        return 2

    if not args.dry_run and args.skip_setup:
        # Parallel jobs: only touch the database while writing.
        JobPostingStore.keep_connections = False

    while True:
        started = time.monotonic()
        poller = Poller(
            config,
            dry_run=args.dry_run,
            sample_size=None if args.show else 5,
            create_schema=not args.skip_setup,
        )
        try:
            if not args.dry_run and not args.skip_setup:
                health.setup(poller.store)
            results = asyncio.run(poller.run(companies, backfill=not args.skip_backfill))
        finally:
            poller.close()
        report(results, config, args)
        if not args.every:
            failed = [r for r in results if r.error]
            if args.fail_when_down and results and len(failed) == len(results):
                print(f"\nEvery board failed ({len(results)}): the connector looks down.", file=sys.stderr)
                return 1
            return 0
        wait = max(60.0, args.every * 60 - (time.monotonic() - started))
        print(f"\nNext poll in {wait / 60:.0f} min (Ctrl+C to stop).", flush=True)
        time.sleep(wait)


def scheduled(config) -> list[Company]:
    """What the scheduled run polls: enabled and not local_only."""
    return [c for c in config.enabled_companies if not c.local_only]


def maintain(config, args) -> int:
    """--setup: create/update tables and views. --housekeeping: that, then
    re-classify stored postings and prune old poll-health rows. Both run once,
    before the parallel connector jobs, so those never alter the schema or
    rewrite many rows at the same time."""
    store = JobPostingStore()  # creates/updates job_postings
    try:
        ok = health.setup(store)
        if args.housekeeping:
            poller = Poller(config, dry_run=True)  # dry_run: no second store
            poller.store = store
            poller.backfill()
            print(f"Pruned {health.prune(store)} poll-health rows older than {health.KEEP_DAYS} days.")
    finally:
        store.close()
    return 0 if ok else 1


def select_companies(config, args) -> list[Company] | None:
    """--company: exactly those (any state). --local: the local_only ones.
    --all: everything. Default (the scheduled run): enabled, not local_only."""
    if args.company:
        wanted = {name.lower() for name in args.company}
        companies = [c for c in config.companies if c.name.lower() in wanted]
        missing = wanted - {c.name.lower() for c in companies}
        if missing:
            print(f"Unknown company: {', '.join(sorted(missing))}", file=sys.stderr)
            return None
        return companies
    if args.all:
        return list(config.companies)
    if args.provider:
        wanted = {p.lower() for p in args.provider}
        companies = [c for c in scheduled(config) if c.provider.lower() in wanted]
        if not companies:
            print(f"No scheduled company uses provider {', '.join(sorted(wanted))}", file=sys.stderr)
            return None
        return companies
    if args.local:
        companies = [c for c in config.enabled_companies if c.local_only]
        if not companies:
            print("No company has local_only = true in companies.toml.", file=sys.stderr)
            return None
        return companies
    return scheduled(config)


def report(results, config, args) -> None:
    print(format_summary(results, config.tracks))
    github_report(results, args)
    if not args.dry_run:
        return
    print("\nHow each board was queried:")
    print(format_plan(results))
    print()
    for result in results:
        for posting in sorted(result.samples, key=lambda p: (p.category or "", p.title)):
            print(
                f"  {result.company:<18} [{posting.category or '-':<11}] "
                f"{posting.title[:70]:<70} | {posting.location[:30]} | {posting.url}"
            )

def github_report(results, args) -> None:
    """Inside GitHub Actions: a warning annotation per failing or empty board
    (shown on the run page) and a table in the job summary."""
    if os.getenv("GITHUB_ACTIONS") != "true":
        return
    rows = []
    for r in sorted(results, key=lambda r: r.company.lower()):
        error = r.error.split(": <", 1)[0].split("\n", 1)[0][:200]
        status = health.status_of(r.fetched, error)
        if status == "error":
            print(f"::warning title={r.company} failed::{error}")
        elif status == "empty":
            print(f"::warning title={r.company} returned no postings::The board answered but listed nothing. It may have moved to another ATS.")
        mark = {"ok": "✅", "empty": "⚠️ empty", "error": "❌"}[status]
        rows.append(f"| {r.company} | {mark} | {r.fetched} | {r.seconds:.1f}s | {error.replace('|', '/')} |")
    path = os.getenv("GITHUB_STEP_SUMMARY")
    if not path:
        return
    label = ", ".join(args.provider) or "all"
    ok = sum(1 for r in results if not r.error and r.fetched)
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(f"### {label}: {ok}/{len(results)} boards OK\n\n")
        fh.write("| Board | Status | Fetched | Time | Error |\n|---|---|---:|---:|---|\n")
        fh.write("\n".join(rows) + "\n")


if __name__ == "__main__":
    sys.exit(main())
