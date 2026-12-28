import io
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

from scripts.parallel_tests import discover, run_module


class ParallelTestsTest(unittest.TestCase):
    def test_nested_discovery_preserves_order_and_rejects_mismatch(self):
        suite = unittest.TestSuite([unittest.TestSuite([self])])
        loader = unittest.TestLoader()
        with (
            patch("scripts.parallel_tests.unittest.TestLoader", return_value=loader),
            patch.object(loader, "discover", return_value=suite),
            patch.object(loader, "loadTestsFromName", return_value=suite),
        ):
            self.assertEqual(discover(), {__name__: [self.id()]})
            with self.assertRaisesRegex(RuntimeError, "Discovery mismatch"):
                run_module((__name__, [self.id(), "missing"]))

    def test_failure_is_not_hidden_by_matching_count(self):
        case = unittest.FunctionTestCase(lambda: self.fail("worker failure"))
        with (
            patch.object(
                unittest.TestLoader,
                "loadTestsFromName",
                return_value=unittest.TestSuite([case]),
            ),
            redirect_stderr(io.StringIO()),
        ):
            self.assertFalse(run_module(("fixture", [case.id()])))
