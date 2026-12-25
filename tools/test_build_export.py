import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

SCRIPT = Path(__file__).with_name("build_export.py")
STATE = {
    "holdings": [], "annualRecords": [], "dividendPayments": [],
    "csvTradeDetails": [], "csvHoldingDetails": [], "csvRealizedDetails": [],
    "csvImportBatches": [], "annualViews": [{"dummy": 1}],
}


class BuildExportTest(unittest.TestCase):
    def run_tool(self, state, out):
        with tempfile.TemporaryDirectory() as td:
            state_path = Path(td) / "state.json"
            state_path.write_text(json.dumps(state), encoding="utf-8")
            return subprocess.run(
                [sys.executable, str(SCRIPT), "--state", str(state_path),
                 "--out", str(out)],
                capture_output=True, text=True)

    def test_zip_excludes_derived_and_is_0600(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "backup.zip"
            result = self.run_tool(STATE, out)
            self.assertEqual(result.returncode, 0, result.stderr)
            if os.name != "nt":
                # Windowsではmode指定が効かない（READMEに注意を記載）。
                self.assertEqual(out.stat().st_mode & 0o777, 0o600)
            with zipfile.ZipFile(out) as zf:
                data = json.loads(zf.read(zf.namelist()[0]))
            self.assertNotIn("annualViews", data)
            self.assertEqual(len(data), 7)

    def test_existing_output_is_refused_and_kept(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "backup.zip"
            out.write_text("keep", encoding="utf-8")
            result = self.run_tool(STATE, out)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(out.read_text(encoding="utf-8"), "keep")

    def test_unknown_key_and_bad_suffix_fail(self):
        with tempfile.TemporaryDirectory() as td:
            bad = dict(STATE, unexpected=1)
            self.assertNotEqual(
                self.run_tool(bad, Path(td) / "x.zip").returncode, 0)
            self.assertNotEqual(
                self.run_tool(STATE, Path(td) / "x.json").returncode, 0)
            self.assertFalse((Path(td) / "x.zip").exists())

    def test_unknown_top_level_key_beside_data_fails(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "x.zip"
            result = self.run_tool({"data": STATE, "extra": 1}, out)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(out.exists())
            ok = self.run_tool({"data": STATE}, Path(td) / "ok.zip")
            self.assertEqual(ok.returncode, 0, ok.stderr)

    def test_bom_utf8_state_is_accepted(self):
        with tempfile.TemporaryDirectory() as td:
            state_path = Path(td) / "state.json"
            state_path.write_bytes(
                b"\xef\xbb\xbf" + json.dumps(STATE).encode("utf-8"))
            out = Path(td) / "x.zip"
            result = subprocess.run(
                [sys.executable, str(SCRIPT), "--state", str(state_path),
                 "--out", str(out)],
                capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(out.exists())

    def test_invalid_utf8_state_fails_without_traceback(self):
        with tempfile.TemporaryDirectory() as td:
            state_path = Path(td) / "state.json"
            state_path.write_bytes(b"\xff\xfe{")
            result = subprocess.run(
                [sys.executable, str(SCRIPT), "--state", str(state_path),
                 "--out", str(Path(td) / "x.zip")],
                capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn("Traceback", result.stderr)


if __name__ == "__main__":
    unittest.main()
