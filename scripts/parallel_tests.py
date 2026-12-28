"""Run unittest discovery in module-sized batches, preserving class fixtures."""

import multiprocessing
import os
import sys
import unittest
from concurrent.futures import ProcessPoolExecutor


def _cases(suite):
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from _cases(test)
        else:
            yield test


def discover():
    """Group the same tests as unittest discover -s tests, including nested packages."""
    loader = unittest.TestLoader()
    suite = loader.discover("tests")
    if loader.errors:
        raise RuntimeError("\n".join(loader.errors))
    modules = {}
    for test in _cases(suite):
        modules.setdefault(type(test).__module__, []).append(test.id())
    if not modules:
        raise RuntimeError("No backend tests discovered")
    return modules


def run_module(item):
    """Fail closed if loading by module would change discovery or skip a fixture."""
    name, expected = item
    suite = unittest.TestLoader().loadTestsFromName(name)
    if [test.id() for test in _cases(suite)] != expected:
        raise RuntimeError(f"Discovery mismatch for {name}")
    result = unittest.TextTestRunner(verbosity=0).run(suite)
    return result.wasSuccessful() and result.testsRun == len(expected)


def main():
    """Start large suites early and propagate worker failures to CI."""
    modules = discover()
    batches = sorted(modules.items(), key=lambda item: len(item[1]), reverse=True)
    workers = min(3, os.process_cpu_count() or 1)
    print(
        f"Running {sum(map(len, modules.values()))} tests in {workers} workers",
        flush=True,
    )
    with ProcessPoolExecutor(
        max_workers=workers, mp_context=multiprocessing.get_context("spawn")
    ) as pool:
        results = list(pool.map(run_module, batches))
    return int(not all(results))


if __name__ == "__main__":
    sys.exit(main())
