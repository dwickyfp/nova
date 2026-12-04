"""Tests for rebrand_guard.py. Run: python3 -m unittest discover -s .github/scripts"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import rebrand_guard as guard  # noqa: E402

ALLOW = """
[[paths]]
glob = "docs/reports/**"
reason = "history"
removed_in = "never"

[[tokens]]
pattern = '\\bNOVA-[0-9]+\\b'
reason = "tickets"
removed_in = "never"
"""


class GlobTest(unittest.TestCase):
    def test_double_star_spans_directories_and_star_does_not(self) -> None:
        self.assertTrue(guard.glob_regex("docs/reports/**").match("docs/reports/a/b.md"))
        self.assertTrue(guard.glob_regex("docs/*/source/**").match("docs/x/source/y.md"))
        self.assertFalse(guard.glob_regex("docs/*/source/**").match("docs/x/y/source/z.md"))
        self.assertFalse(guard.glob_regex("backend/x/0*.sql").match("backend/x/rollback/0001.sql"))


class AllowlistTest(unittest.TestCase):
    def test_entries_need_a_reason_and_a_phase(self) -> None:
        with self.assertRaisesRegex(ValueError, "reason"):
            guard.load_allowlist('[[paths]]\nglob = "a/**"\nremoved_in = "R1"\n')
        with self.assertRaisesRegex(ValueError, "removed_in"):
            guard.load_allowlist("[[tokens]]\npattern = 'x'\nreason = 'y'\n")
        with self.assertRaisesRegex(ValueError, "unknown"):
            guard.load_allowlist("[[files]]\nglob = 'x'\n")

    def test_repository_allowlist_parses(self) -> None:
        root = Path(__file__).resolve().parents[2]
        guard.load_allowlist((root / guard.ALLOWLIST).read_text())


class LineTest(unittest.TestCase):
    allow = guard.load_allowlist(ALLOW)

    def test_counts_every_casing_and_compound(self) -> None:
        for line in ("Nova", "NOVA_X", "nova-gateway", "useNevaSurface", "NovaError"):
            self.assertTrue(guard.counts_line(line, self.allow), line)

    def test_allowlisted_tokens_do_not_count(self) -> None:
        self.assertFalse(guard.counts_line("fixed in NOVA-54", self.allow))
        self.assertTrue(guard.counts_line("NOVA-54 and nova_x", self.allow))
        self.assertFalse(guard.counts_line("LakeSpace and Astro", self.allow))

    def test_misspelling_is_reported(self) -> None:
        count, bad = guard.scan_text("a.md", "Lakespace\nLakeSpace\nlakespace", self.allow)
        self.assertEqual(count, 0)
        self.assertEqual(len(bad), 1)


class CompareTest(unittest.TestCase):
    def test_any_area_above_the_baseline_fails(self) -> None:
        self.assertEqual(guard.compare(Counter(engine=3, docs=1), {"engine": 3, "docs": 2}), [])
        self.assertEqual(
            guard.compare(Counter(engine=4), {"engine": 3}), ["engine: 4 > baseline 3"]
        )


class RepositoryTest(unittest.TestCase):
    """End to end in a scratch repository."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.cwd = os.getcwd()
        os.chdir(self.root)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "guard@example.invalid")
        self.git("config", "user.name", "guard")
        (self.root / guard.CONFIG_DIR).mkdir(parents=True)
        (self.root / guard.ALLOWLIST).write_text(ALLOW)
        (self.root / "engine").mkdir()
        (self.root / "engine/a.rs").write_text("NovaError\nok\n")
        (self.root / "docs/reports").mkdir(parents=True)
        (self.root / "docs/reports/old.md").write_text("Nova\n")
        self.git("add", "-A")
        self.assertEqual(guard.main(["--update"]), 0)
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "base")

    def tearDown(self) -> None:
        os.chdir(self.cwd)
        self.tmp.cleanup()

    def git(self, *args: str) -> None:
        subprocess.run(["git", *args], check=True, cwd=self.root)

    def test_unchanged_tree_passes(self) -> None:
        self.assertEqual(guard.main(["--base", "HEAD"]), 0)

    def test_a_new_old_name_fails(self) -> None:
        (self.root / "engine/b.rs").write_text("nova_thing\n")
        self.git("add", "-A")
        self.assertEqual(guard.main([]), 1)

    def test_allowlisted_paths_are_free(self) -> None:
        (self.root / "docs/reports/new.md").write_text("Nova\n")
        self.git("add", "-A")
        self.assertEqual(guard.main([]), 0)

    def test_the_baseline_cannot_be_raised(self) -> None:
        (self.root / "engine/b.rs").write_text("nova_thing\n")
        self.git("add", "-A")
        guard.main(["--update"])
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "raise")
        self.assertEqual(guard.main(["--base", "HEAD~1"]), 1)

    def test_a_lower_count_passes(self) -> None:
        (self.root / "engine/a.rs").write_text("LakeSpaceError\nok\n")
        self.assertEqual(guard.main(["--base", "HEAD"]), 0)


if __name__ == "__main__":
    unittest.main()
