"""Poll health: error classification, per-connector selection, and the
poll_runs table/views (against an embedded Postgres when pgserver is
installed)."""

import argparse
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

try:
    import pgserver
except ImportError:  # pragma: no cover
    pgserver = None

import psycopg2

import backend.__main__ as main_module
from backend.config.loader import load_config
from backend.providers.ashby.api import AshbyAPIError, AshbyAPIClient
from backend.services import health
from backend.services.job_store import JobPostingStore
from backend.services.poller import CompanyResult


class ClassifyTests(unittest.TestCase):
    def test_error_kind(self):
        cases = {
            "Greenhouse API request failed: HTTP 404 Not Found: {}": "http_404",
            "Workday API request failed: HTTP 429 Too Many Requests": "http_429",
            "Lever request failed: <urlopen error timed out>": "timeout",
            "<urlopen error [Errno 11001] getaddrinfo failed>": "dns",
            "Ashby board not found: cursor": "not_found",
            "Invalid JSON response: Expecting value": "parse",
            "something odd": "other",
        }
        for error, kind in cases.items():
            self.assertEqual(health.error_kind(error), kind, error)

    def test_status(self):
        self.assertEqual(health.status_of(10, ""), "ok")
        self.assertEqual(health.status_of(0, ""), "empty")
        self.assertEqual(health.status_of(0, "HTTP 500"), "error")

    def test_run_identity(self):
        with mock.patch.dict("os.environ", {"GITHUB_ACTIONS": "true", "GITHUB_RUN_ID": "42", "GITHUB_RUN_ATTEMPT": "2"}):
            self.assertEqual(health.run_identity(), ("42-2", "github"))
        with mock.patch.dict("os.environ", {"GITHUB_ACTIONS": ""}):
            run_id, source = health.run_identity()
            self.assertTrue(run_id.startswith("local-"))
            self.assertEqual(source, "local")


class SelectionTests(unittest.TestCase):
    def args(self, **kw):
        base = dict(company=[], all=False, local=False, provider=[])
        base.update(kw)
        return argparse.Namespace(**base)

    def test_provider_groups_cover_the_scheduled_run(self):
        config = load_config()
        scheduled = main_module.select_companies(config, self.args())
        providers = {c.provider for c in scheduled}
        by_group = []
        for p in providers:
            by_group += main_module.select_companies(config, self.args(provider=[p]))
        # Every scheduled board lands in exactly one connector job.
        self.assertEqual(sorted(c.name for c in by_group), sorted(c.name for c in scheduled))

    def test_unknown_provider(self):
        self.assertIsNone(main_module.select_companies(load_config(), self.args(provider=["nope"])))


class AshbyTests(unittest.TestCase):
    def test_missing_board_is_an_error_not_an_empty_board(self):
        client = AshbyAPIClient()
        with self.assertRaises(AshbyAPIError):
            client._parse_job_postings({"data": {"jobBoard": None}}, "Cursor", "cursor.com", "cursor")
        self.assertEqual(
            client._parse_job_postings({"data": {"jobBoard": {"jobPostings": []}}}, "Cursor", "cursor.com", "cursor"),
            [],
        )


@unittest.skipIf(pgserver is None, "pgserver not installed")
class HealthDatabaseTests(unittest.TestCase):
    def setUp(self):
        self.server = pgserver.get_server(tempfile.mkdtemp(), cleanup_mode="stop")
        self.uri = self.server.get_uri()
        JobPostingStore._connection_pool = None
        self.store = JobPostingStore(self.uri)

    def tearDown(self):
        self.store.close()

    def test_setup_record_views_and_prune(self):
        self.assertTrue(health.setup(self.store))
        self.assertTrue(health.setup(self.store))  # idempotent
        now = datetime.now(timezone.utc)
        results = [
            CompanyResult(company="Stripe", fetched=120, seconds=1.2, requests=1),
            CompanyResult(company="Cursor", fetched=0),
            CompanyResult(company="xAI", error="Greenhouse API request failed: HTTP 404 Not Found: <html>x</html>"),
        ]
        providers = {"Stripe": "greenhouse", "Cursor": "ashby", "xAI": "greenhouse"}
        self.assertEqual(health.record(self.store, results, providers, now - timedelta(days=200)), 3)
        self.assertEqual(health.record(self.store, results[:2], providers, now), 2)
        with psycopg2.connect(self.uri) as conn, conn.cursor() as cur:
            cur.execute("SELECT company, status, error_kind, error FROM poll_latest ORDER BY company")
            latest = cur.fetchall()
            cur.execute("SELECT count(*) FROM poll_daily")
            days = cur.fetchone()[0]
            cur.execute("SELECT sum(batches) FROM poll_batches_daily")
            batches = cur.fetchone()[0]
        self.assertEqual(
            latest,
            [
                ("Cursor", "empty", None, None),
                ("Stripe", "ok", None, None),
                ("xAI", "error", "http_404", "Greenhouse API request failed: HTTP 404 Not Found"),
            ],
        )
        self.assertEqual(days, 5)  # 3 boards on the old day, 2 today
        self.assertGreaterEqual(batches, 1)
        self.assertEqual(health.prune(self.store), 3)

    def test_record_without_table_does_not_raise(self):
        self.assertEqual(health.record(self.store, [CompanyResult(company="A", fetched=1)], {}), 0)


if __name__ == "__main__":
    unittest.main()
