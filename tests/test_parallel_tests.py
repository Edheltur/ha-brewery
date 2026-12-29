import os
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from scripts.parallel_tests import run_module

_MODULE = """
import os
import unittest

def record(event):
    with open(__name__ + ".log", "a") as log:
        print(event, file=log)

def setUpModule():
    record("module start")

def tearDownModule():
    record("module end")

class Example(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        record("class start")

    @classmethod
    def tearDownClass(cls):
        record("class end")

    def test_b(self):
        record(self.id())
        if os.environ.get("FAIL_MODULE") == __name__:
            self.fail("intentional worker failure")

    def test_a(self):
        record(self.id())
"""


class ParallelTestsTest(unittest.TestCase):
    def test_cli_matches_discovery_and_propagates_failures(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        tests = root / "tests"
        nested = tests / "nested"
        nested.mkdir(parents=True)
        (nested / "__init__.py").touch()
        (tests / "test_top.py").write_text(_MODULE)
        (nested / "test_child.py").write_text(_MODULE)

        def run(*args, fail=""):
            return subprocess.run(  # noqa: S603
                [sys.executable, "-m", *args],
                cwd=root,
                env={
                    **os.environ,
                    "PYTHONPATH": str(Path(__file__).resolve().parents[1]),
                    "FAIL_MODULE": fail,
                },
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )

        def traces():
            # Workers may finish in either order. Compare events within each module.
            logs = {p.stem: p.read_text().splitlines() for p in root.glob("*.log")}
            for path in root.glob("*.log"):
                path.unlink()
            return logs

        sequential = run("unittest", "discover", "-s", "tests")
        self.assertEqual(sequential.returncode, 0, sequential.stderr)
        expected = traces()
        self.assertEqual(set(expected), {"test_top", "nested.test_child"})
        parallel = run("scripts.parallel_tests")
        self.assertEqual(parallel.returncode, 0, parallel.stderr)
        for name in expected:
            self.assertIn(f"{name}\n", parallel.stderr)
        self.assertEqual(traces(), expected)

        failed = run("scripts.parallel_tests", fail="nested.test_child")
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("intentional worker failure", failed.stderr)
        self.assertEqual(traces(), expected)

        (tests / "test_broken.py").write_text('raise RuntimeError("broken import")')
        broken = run("scripts.parallel_tests")
        self.assertNotEqual(broken.returncode, 0)
        self.assertIn("broken import", broken.stderr)
        self.assertEqual(traces(), {})

    def test_rejects_mismatched_ids_and_incomplete_execution(self):
        with patch.object(
            unittest.TestLoader,
            "loadTestsFromName",
            return_value=unittest.TestSuite([self]),
        ):
            with self.assertRaisesRegex(RuntimeError, "Discovery mismatch"):
                run_module(("fixture", ["wrong.id"]))
            with patch.object(
                unittest.TextTestRunner, "run", return_value=unittest.TestResult()
            ):
                self.assertFalse(run_module(("fixture", [self.id()])))
