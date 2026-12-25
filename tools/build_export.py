#!/usr/bin/env python3
"""Build a backup export from a saved getstate JSON.

Keeps raw records (holdings, annual records, dividend payments, CSV details
and import batches) and drops derived views. Writes zip (or gzip, by output suffix) JSON to the given
output path and prints only counts and sizes.
"""
import argparse
import gzip
import json
import os
import sys
import zipfile
from pathlib import Path

DERIVED_KEYS = {
    "annualViews",
    "annualViewsWithForecast",
    "cumulativeView",
    "cumulativeViewWithForecast",
    "forecastSummary",
    "years",
    "yearsWithForecast",
}
COUNT_KEYS = [
    "holdings",
    "annualRecords",
    "dividendPayments",
    "csvTradeDetails",
    "csvHoldingDetails",
    "csvRealizedDetails",
    "csvImportBatches",
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", required=True, help="saved getstate JSON")
    parser.add_argument("--out", required=True, help="output .zip or .json.gz path")
    args = parser.parse_args()

    try:
        raw = json.loads(Path(args.state).read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        print("error: cannot read state JSON", file=sys.stderr)
        return 1
    if isinstance(raw, dict) and "data" in raw:
        # data と同階層の未知キーは、バックアップから欠落しても気付けないため
        # エラーにする（許可リスト検査の趣旨）。
        if set(raw) - {"data"}:
            print("error: unknown top-level keys", file=sys.stderr)
            return 1
        data = raw["data"]
    else:
        data = raw if isinstance(raw, dict) else None
    if not isinstance(data, dict):
        print("error: unexpected state shape", file=sys.stderr)
        return 1
    unknown = set(data) - DERIVED_KEYS - set(COUNT_KEYS)
    if unknown:
        print("error: unknown state keys", file=sys.stderr)
        return 1
    for key in COUNT_KEYS:
        if not isinstance(data.get(key), list):
            print(f"error: state key {key} must be a list", file=sys.stderr)
            return 1
    export = {k: data[k] for k in COUNT_KEYS}
    try:
        payload = json.dumps(
            export, ensure_ascii=False, separators=(",", ":")).encode()
    except (TypeError, ValueError):
        print("error: state is not JSON serializable", file=sys.stderr)
        return 1
    out = Path(args.out)
    if not (out.name.endswith(".zip") or out.name.endswith(".json.gz")):
        print("error: --out must end with .zip or .json.gz", file=sys.stderr)
        return 1
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        # 排他的新規作成。POSIXでは作成時点から0600になる。Windowsでは
        # mode指定が効かず本人限定権限にならないため、Windowsで生成する
        # 場合は保存先フォルダのACLで制限すること（README参照）。
        fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        print("error: output already exists", file=sys.stderr)
        return 1
    except OSError:
        print("error: cannot create output", file=sys.stderr)
        return 1
    try:
        with os.fdopen(fd, "wb") as fh:
            if out.name.endswith(".zip"):
                inner = out.name[: -len(".zip")] + ".json"
                with zipfile.ZipFile(fh, "w", zipfile.ZIP_DEFLATED) as zf:
                    zf.writestr(inner, payload)
            else:
                with gzip.GzipFile(fileobj=fh, mode="wb") as gz:
                    gz.write(payload)
    except Exception:
        out.unlink(missing_ok=True)
        print("error: failed to write export", file=sys.stderr)
        return 1
    counts = {k: len(export[k]) for k in COUNT_KEYS}
    try:
        archive_bytes = out.stat().st_size
    except OSError:
        print("error: cannot stat output", file=sys.stderr)
        return 1
    print(json.dumps({
        "counts": counts,
        "json_bytes": len(payload),
        "archive_bytes": archive_bytes,
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
