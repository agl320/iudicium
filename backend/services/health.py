"""Poll health: one row per board per run, for the site's #/status page.

Each run records, for every board it polled, whether the board answered
(`ok`), answered with no postings at all (`empty`: usually a board that moved
to another ATS), or failed (`error`, with a short `error_kind`). The status
page reads three views built on top of it.

Access: like job_postings, only signed-in users can read (row level security),
and only the poller (table owner, direct connection) writes.

Recording health must never break polling: every function here logs and
returns on database errors instead of raising.
"""

from __future__ import annotations

import logging
import os
import re
import time
from datetime import datetime, timezone
from typing import Iterable

logger = logging.getLogger(__name__)

KEEP_DAYS = 120

SCHEMA = """
CREATE TABLE IF NOT EXISTS poll_runs (
    id BIGSERIAL PRIMARY KEY,
    run_id TEXT NOT NULL,            -- GitHub run (all connector jobs share it) or local-<time>
    source TEXT NOT NULL,            -- 'github' | 'local'
    started_at TIMESTAMPTZ NOT NULL,
    company TEXT NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL,            -- ok | empty | error
    error_kind TEXT,                 -- http_404, timeout, dns, ... (status = error)
    error TEXT,
    fetched INTEGER NOT NULL DEFAULT 0,
    seconds REAL NOT NULL DEFAULT 0,
    requests INTEGER NOT NULL DEFAULT 0,
    retries INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_poll_runs_started ON poll_runs (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_poll_runs_company_started ON poll_runs (company, started_at DESC);

ALTER TABLE poll_runs ENABLE ROW LEVEL SECURITY;

-- Daily roll-up per board.
CREATE OR REPLACE VIEW poll_daily WITH (security_invoker = true) AS
SELECT company,
       provider,
       (started_at AT TIME ZONE 'UTC')::date AS day,
       count(*) AS runs,
       count(*) FILTER (WHERE status = 'ok') AS ok,
       count(*) FILTER (WHERE status = 'empty') AS empty,
       count(*) FILTER (WHERE status = 'error') AS errors,
       round(avg(fetched)) AS avg_fetched,
       round(avg(seconds)::numeric, 1) AS avg_seconds
FROM poll_runs
GROUP BY 1, 2, 3;

-- Latest result per board, with its last success and last non-empty answer.
CREATE OR REPLACE VIEW poll_latest WITH (security_invoker = true) AS
SELECT DISTINCT ON (p.company)
       p.company,
       p.provider,
       p.started_at AS last_run_at,
       p.status,
       p.error_kind,
       p.error,
       p.fetched,
       p.seconds,
       (SELECT max(started_at) FROM poll_runs o
         WHERE o.company = p.company AND o.status = 'ok') AS last_ok_at,
       (SELECT min(started_at) FROM poll_runs f
         WHERE f.company = p.company AND f.started_at > coalesce(
           (SELECT max(started_at) FROM poll_runs o2
             WHERE o2.company = p.company AND o2.status = 'ok'), '-infinity')) AS failing_since
FROM poll_runs p
ORDER BY p.company, p.started_at DESC;

-- Runs per day (one per GitHub run, however many connector jobs it had).
CREATE OR REPLACE VIEW poll_batches_daily WITH (security_invoker = true) AS
SELECT (started_at AT TIME ZONE 'UTC')::date AS day,
       source,
       count(DISTINCT run_id) AS batches,
       max(started_at) AS last_at
FROM poll_runs
GROUP BY 1, 2;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE tablename = 'poll_runs' AND policyname = 'signed-in users read poll runs') THEN
      CREATE POLICY "signed-in users read poll runs" ON poll_runs
        FOR SELECT TO authenticated USING (true);
    END IF;
    GRANT SELECT ON poll_runs, poll_daily, poll_latest, poll_batches_daily TO authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON poll_runs, poll_daily, poll_latest, poll_batches_daily FROM anon;
  END IF;
END $$;
"""

_HTTP = re.compile(r"\bHTTP (?:Error )?(\d{3})\b|\b(\d{3}) (?:Client|Server) Error\b|status(?: code)?[ =:]+(\d{3})\b", re.I)
_KINDS = (
    ("timeout", re.compile(r"timed? ?out|timeout", re.I)),
    ("dns", re.compile(r"getaddrinfo|name or service not known|nodename|no address associated|name resolution", re.I)),
    ("ssl", re.compile(r"\bssl\b|certificate", re.I)),
    ("connection", re.compile(r"connection (reset|refused|aborted)|server disconnected|cannot connect|eof occurred", re.I)),
    ("not_found", re.compile(r"not found|no such board|board .* (missing|gone)", re.I)),
    ("parse", re.compile(r"json|unexpected (response|format)|expected .* in response|parse", re.I)),
)


def error_kind(error: str) -> str:
    match = _HTTP.search(error)
    if match:
        return f"http_{next(g for g in match.groups() if g)}"
    for kind, pattern in _KINDS:
        if pattern.search(error):
            return kind
    return "other"


def status_of(fetched: int, error: str) -> str:
    if error:
        return "error"
    return "ok" if fetched else "empty"


def run_identity() -> tuple[str, str]:
    """(run_id, source). All connector jobs of one GitHub run share the id."""
    if os.getenv("GITHUB_ACTIONS") == "true" and os.getenv("GITHUB_RUN_ID"):
        return f"{os.environ['GITHUB_RUN_ID']}-{os.getenv('GITHUB_RUN_ATTEMPT', '1')}", "github"
    return f"local-{int(time.time())}", "local"


def setup(store) -> bool:
    """Create the table, views and access rules. Returns False on failure."""
    conn = None
    try:
        conn = store._get_conn()
        with conn.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_xact_lock(hashtext('iudicium.schema'))")
            cursor.execute(SCHEMA)
        conn.commit()
        return True
    except Exception as exc:  # never block polling over the status page
        logger.warning("Poll health setup failed: %s", exc)
        if conn is not None:
            conn.rollback()
        return False
    finally:
        if conn is not None:
            store._put_conn(conn)


def record(store, results: Iterable, providers: dict[str, str], started_at: datetime | None = None) -> int:
    """Store one row per polled board. Returns the number written (0 on failure)."""
    run_id, source = run_identity()
    started = started_at or datetime.now(timezone.utc)
    rows = []
    for r in results:
        error = (r.error or "").split(": <", 1)[0][:500]  # HTML error pages: status line only
        status = status_of(r.fetched, error)
        rows.append(
            (
                run_id,
                source,
                started,
                r.company,
                providers.get(r.company, "?"),
                status,
                error_kind(error) if error else None,
                error or None,
                r.fetched,
                round(r.seconds, 2),
                r.requests,
                r.retries,
                r.attempts,
            )
        )
    if not rows:
        return 0
    conn = None
    try:
        import psycopg2.extras

        conn = store._get_conn()
        with conn.cursor() as cursor:
            psycopg2.extras.execute_values(
                cursor,
                """INSERT INTO poll_runs (run_id, source, started_at, company, provider, status,
                   error_kind, error, fetched, seconds, requests, retries, attempts) VALUES %s""",
                rows,
            )
        conn.commit()
        return len(rows)
    except Exception as exc:
        logger.warning("Could not record poll health: %s", exc)
        if conn is not None:
            conn.rollback()
        return 0
    finally:
        if conn is not None:
            store._put_conn(conn)


def prune(store, keep_days: int = KEEP_DAYS) -> int:
    conn = None
    try:
        conn = store._get_conn()
        with conn.cursor() as cursor:
            cursor.execute(
                "DELETE FROM poll_runs WHERE started_at < now() - make_interval(days => %s)",
                (keep_days,),
            )
            deleted = cursor.rowcount
        conn.commit()
        return deleted
    except Exception as exc:
        logger.warning("Could not prune poll health: %s", exc)
        if conn is not None:
            conn.rollback()
        return 0
    finally:
        if conn is not None:
            store._put_conn(conn)
