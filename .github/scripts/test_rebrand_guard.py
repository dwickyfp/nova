"""Tests for rebrand_guard.py. Run: python3 -m unittest discover -s .github/scripts"""

from __future__ import annotations

import json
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

PHASES = """
[[phases]]
id = "R1"
done = true
scope = "engine error codes"
names = ['\\bNOVA_SYNTAX_ERROR\\b', '\\bnova-code\\b']

[[phases]]
id = "R2"
done = false
scope = "engine crates"
names = ['\\bnova_gateway\\b']
"""

SCOPED = """
[[phases]]
id = "R2"
done = true
scope = "engine crates"
names = ['\\bnova_sql\\b']
paths = ["engine/**"]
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

    def test_repository_allowlist_and_phases_parse(self) -> None:
        root = Path(__file__).resolve().parents[2]
        phases = guard.load_phases((root / guard.PHASES).read_text())
        guard.load_allowlist((root / guard.ALLOWLIST).read_text(), phases)

    def test_an_entry_of_a_finished_phase_is_refused(self) -> None:
        phases = guard.load_phases(PHASES)
        entry = "[[tokens]]\npattern = 'x'\nreason = 'y'\nremoved_in = '{}'\n"
        guard.load_allowlist(entry.format("R2"), phases)
        with self.assertRaisesRegex(ValueError, "outlived phase R1"):
            guard.load_allowlist(entry.format("R1"), phases)

    def test_phases_need_an_id_a_state_a_scope_and_names(self) -> None:
        for bad in (
            "[[phases]]\nid = 'x'\ndone = true\nscope = 's'\nnames = ['a']\n",
            "[[phases]]\nid = 'R1'\ndone = 'yes'\nscope = 's'\nnames = ['a']\n",
            "[[phases]]\nid = 'R1'\ndone = true\nnames = ['a']\n",
            "[[phases]]\nid = 'R1'\ndone = true\nscope = 's'\nnames = []\n",
        ):
            with self.assertRaises(ValueError, msg=bad):
                guard.load_phases(bad)

    def test_a_part_of_a_phase_has_its_own_id_and_keep_marker(self) -> None:
        (part,) = guard.load_phases("[[phases]]\nid = 'R3b'\ndone = true\nscope = 's'\nnames = ['a']\n")
        self.assertEqual(part.keep_marker, "rebrand-r3b: keep")
        with self.assertRaises(ValueError):
            guard.load_phases("[[phases]]\nid = 'R3B'\ndone = true\nscope = 's'\nnames = ['a']\n")

    def test_a_step_of_a_part_has_its_own_id_and_keep_marker(self) -> None:
        (step,) = guard.load_phases("[[phases]]\nid = 'R8e1'\ndone = true\nscope = 's'\nnames = ['a']\n")
        self.assertEqual(step.keep_marker, "rebrand-r8e1: keep")
        with self.assertRaises(ValueError):
            guard.load_phases("[[phases]]\nid = 'R8e12'\ndone = true\nscope = 's'\nnames = ['a']\n")


class LineTest(unittest.TestCase):
    allow = guard.load_allowlist(ALLOW, guard.load_phases(PHASES))

    def test_a_name_of_a_finished_phase_counts(self) -> None:
        for line in ('raise "NOVA_SYNTAX_ERROR"', '.get("nova-code")'):
            self.assertTrue(guard.counts_line(line, self.allow), line)

    def test_names_of_later_phases_are_allowed(self) -> None:
        # Work in flight keeps the names the code has until their phase lands.
        for line in ("use nova_gateway::status;", "NovaError", "useNevaSurface", "Nova"):
            self.assertFalse(guard.counts_line(line, self.allow), line)
            self.assertTrue(guard.has_old_name(line, self.allow), line)

    def test_a_kept_line_does_not_count_for_its_phase_only(self) -> None:
        self.assertFalse(guard.counts_line('OLD = "NOVA_SYNTAX_ERROR"  # rebrand-r1: keep', self.allow))
        self.assertTrue(guard.counts_line('OLD = "NOVA_SYNTAX_ERROR"  # rebrand-r2: keep', self.allow))

    def test_allowlisted_tokens_do_not_count(self) -> None:
        self.assertFalse(guard.has_old_name("fixed in NOVA-54", self.allow))
        self.assertTrue(guard.has_old_name("NOVA-54 and nova_x", self.allow))
        self.assertFalse(guard.has_old_name("LakeSpace and Astro", self.allow))

    def test_a_phase_with_paths_counts_only_there(self) -> None:
        allow = guard.load_allowlist(ALLOW, guard.load_phases(SCOPED))
        self.assertTrue(guard.counts_line("use nova_sql::x;", allow, "engine/a.rs"))
        self.assertFalse(guard.counts_line('table["nova_sql"]', allow, "backend/app/x.py"))
        with self.assertRaisesRegex(ValueError, "list of globs"):
            guard.load_phases(SCOPED.replace('["engine/**"]', '"engine/**"'))

    def test_without_a_finished_phase_nothing_counts(self) -> None:
        allow = guard.load_allowlist(ALLOW)
        self.assertFalse(guard.counts_line("NOVA_SYNTAX_ERROR", allow))

    def test_misspelling_is_reported(self) -> None:
        count, total, bad = guard.scan_text("a.md", "Lakespace\nLakeSpace\nlakespace", self.allow)
        self.assertEqual((count, total), (0, 0))
        self.assertEqual(len(bad), 1)


FINAL = """
[[phases]]
id = "R1"
done = true
scope = "engine error codes"
names = ['\\bNOVA_SYNTAX_ERROR\\b']

[[phases]]
id = "R6"
done = false
scope = "frontend"
names = ['\\bNova\\b']

[[phases]]
id = "R7"
done = false
scope = "W5 physical names"
names = ['\\bnova_meta\\b']

[[phases]]
id = "R8"
done = false
scope = "final guard"
blocks_when_only = ["R7", "R9"]
names = ['(?i)nova|neva']

[[phases]]
id = "R9"
done = false
scope = "repository rename"
names = ['dwickyfp/nova\\b']
"""


# The guard's own configuration names the old names it looks for.
CONFIG = """
[[paths]]
glob = ".github/rebrand-guard/**"
reason = "the guard's configuration"
removed_in = "never"
"""


class FinalGuardTest(unittest.TestCase):
    def test_it_waits_while_another_phase_is_pending(self) -> None:
        allow = guard.load_allowlist(ALLOW, guard.load_phases(FINAL))
        self.assertFalse(allow.blocking)
        self.assertFalse(guard.counts_line("useNevaSurface", allow))

    def test_once_only_r7_and_r9_remain_every_other_old_name_counts(self) -> None:
        phases = guard.load_phases(FINAL.replace('id = "R6"\ndone = false', 'id = "R6"\ndone = true'))
        allow = guard.load_allowlist(ALLOW, phases)
        self.assertTrue(allow.blocking)
        for line in ("useNevaSurface", "nova-page", "Nova"):
            self.assertTrue(guard.counts_line(line, allow), line)
        # R7's and R9's names wait for their phases; allowlisted tokens and
        # kept lines stay free.
        for line in ("SELECT 1 FROM nova_meta.x", "github.com/dwickyfp/nova", "see NOVA-54",
                     "useNevaSurface  # rebrand-r8: keep"):
            self.assertFalse(guard.counts_line(line, allow), line)
        self.assertTrue(guard.counts_line("nova_meta and Nova", allow))

    def test_unknown_waiting_phases_are_refused(self) -> None:
        with self.assertRaisesRegex(ValueError, "unknown phases"):
            guard.load_phases(FINAL.replace('["R7", "R9"]', '["R7", "R10"]'))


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
        (self.root / guard.PHASES).write_text(PHASES)
        (self.root / "engine").mkdir()
        (self.root / "engine/a.rs").write_text('NovaError\n"NOVA_SYNTAX_ERROR"\nok\n')
        (self.root / "docs/reports").mkdir(parents=True)
        (self.root / "docs/reports/old.md").write_text("NOVA_SYNTAX_ERROR\n")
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

    def test_a_new_name_of_a_finished_phase_fails(self) -> None:
        (self.root / "engine/b.rs").write_text('assert_eq!(code, "NOVA_SYNTAX_ERROR");\n')
        self.git("add", "-A")
        self.assertEqual(guard.main([]), 1)

    def test_a_new_name_of_a_later_phase_passes(self) -> None:
        (self.root / "engine/b.rs").write_text("use nova_gateway::status;\nNovaSession\n")
        self.git("add", "-A")
        self.assertEqual(guard.main([]), 0)

    def test_allowlisted_paths_are_free(self) -> None:
        (self.root / "docs/reports/new.md").write_text("NOVA_SYNTAX_ERROR\n")
        self.git("add", "-A")
        self.assertEqual(guard.main([]), 0)

    def test_the_baseline_cannot_be_raised(self) -> None:
        (self.root / "engine/b.rs").write_text("NOVA_SYNTAX_ERROR\n")
        self.git("add", "-A")
        guard.main(["--update"])
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "raise")
        self.assertEqual(guard.main(["--base", "HEAD~1"]), 1)

    def activate_final_guard(self) -> None:
        # Only R7 and R9 pending: R8 counts every other old name.
        phases = FINAL.replace('id = "R6"\ndone = false', 'id = "R6"\ndone = true')
        (self.root / guard.PHASES).write_text(phases)
        (self.root / guard.ALLOWLIST).write_text(ALLOW + CONFIG)

    def test_the_final_guard_needs_its_own_baseline(self) -> None:
        # The narrower baseline allows NovaError; the final guard asks for its
        # own baseline before it passes.
        self.activate_final_guard()
        self.assertEqual(guard.main([]), 1)
        self.assertEqual(guard.main(["--update"]), 0)
        self.assertTrue(json.loads((self.root / guard.BASELINE).read_text())["blocking"])
        self.assertEqual(guard.main([]), 0)

    def test_the_change_that_activates_it_starts_the_ratchet(self) -> None:
        self.activate_final_guard()
        guard.main(["--update"])
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "activate")
        # Higher than the narrower baseline before it, and still passes.
        self.assertEqual(guard.main(["--base", "HEAD~1"]), 0)
        # From then on the counts may only go down.
        (self.root / "engine/b.rs").write_text("NevaPanel\n")
        self.git("add", "-A")
        self.assertEqual(guard.main(["--base", "HEAD"]), 1)
        (self.root / "engine/b.rs").unlink()
        (self.root / "engine/a.rs").write_text("LakeSpaceError\nok\n")
        self.git("add", "-A")
        self.assertEqual(guard.main(["--base", "HEAD"]), 0)
        guard.main(["--update"])
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "lower")
        self.assertEqual(json.loads((self.root / guard.BASELINE).read_text())["counts"]["engine"], 0)

    def test_the_final_baseline_cannot_be_raised(self) -> None:
        self.activate_final_guard()
        guard.main(["--update"])
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "activate")
        (self.root / "engine/b.rs").write_text("NevaPanel\n")
        guard.main(["--update"])
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "raise")
        self.assertEqual(guard.main(["--base", "HEAD~1"]), 1)

    def test_a_lower_count_passes(self) -> None:
        (self.root / "engine/a.rs").write_text('NovaError\n"LAKESPACE_SYNTAX_ERROR"\nok\n')
        self.assertEqual(guard.main(["--base", "HEAD"]), 0)


if __name__ == "__main__":
    unittest.main()
