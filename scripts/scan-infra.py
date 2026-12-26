"""Scans infra/ with Checkov and this repo's own sign-in checks (AC6). Exit code 1 on any finding.

    python scripts/scan-infra.py              scan infra/
    python scripts/scan-infra.py --self-test  prove the gate fails when the sign-in is weakened

Use this and not a bare `checkov -d infra`: Checkov exits 0 when it can't parse a file, so an
unscanned file would pass.
"""

import json
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

INFRA = Path(__file__).resolve().parent.parent / "infra"
OWN_CHECKS = {"CKV_SHORTLINK_1", "CKV_SHORTLINK_2", "CKV2_SHORTLINK_1"}


def scan(folder):
    """Returns the problems found, as (check, where) pairs."""
    run = subprocess.run(
        [sys.executable, "-m", "checkov.main", "-d", str(folder), "--framework", "bicep",
         "--external-checks-dir", str(INFRA / "checks"), "--output", "json", "--compact"],
        capture_output=True, encoding="utf-8",
    )
    try:
        report = json.loads(run.stdout)
        report = report[0] if isinstance(report, list) else report
        results = report["results"]
    except (ValueError, KeyError, IndexError):
        return [("no-report", (run.stderr or run.stdout)[-2000:])]
    problems = [("parse-error", path) for path in results["parsing_errors"]]
    problems += [(c["check_id"], f"{c['file_path']} {c['resource']}: {c['check_name']}") for c in results["failed_checks"]]
    # A check that never ran proves nothing.
    ran = {c["check_id"] for c in results["passed_checks"] + results["failed_checks"]}
    problems += [("did-not-run", check) for check in sorted(OWN_CHECKS - ran)]
    return problems


# What is broken, how (pattern, replacement) in app.bicep, and the check that must notice.
SIGN_IN_BLOCK = r"(?ms)^resource signIn .*?^}\n"
MUTATIONS = [
    ("sign-in off", r"(platform: \{\s+enabled: )true", r"\1false", "CKV_SHORTLINK_1"),
    ("sign-in set by a parameter", r"(platform: \{\s+enabled: )true", r"\1signInOn", "CKV_SHORTLINK_1"),
    ("provider off", r"(azureActiveDirectory: \{\s+enabled: )true", r"\1false", "CKV_SHORTLINK_1"),
    ("session of 24 hours", r"'08:00:00'", "'24:00:00'", "CKV_SHORTLINK_1"),
    ("session as long as Microsoft's", r"'FixedTime'", "'IdentityProviderDerived'", "CKV_SHORTLINK_1"),
    ("sign-in removed", SIGN_IN_BLOCK, "", "CKV2_SHORTLINK_1"),
    ("Owner's object ID not passed", r"\{ name: 'OWNER_OBJECT_ID'.*\n", "", "CKV_SHORTLINK_2"),
    ("plain HTTP allowed", r"allowInsecure: false", "allowInsecure: true", "CKV_SHORTLINK_2"),
    ("file that can't be parsed", r"\Z", "\nresource {\n", "parse-error"),
]


def try_mutation(mutation):
    what, pattern, replacement, expected = mutation
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(folder) / "infra"
        shutil.copytree(INFRA, copy, ignore=shutil.ignore_patterns("checks"))
        file = copy / "modules" / "app.bicep"
        text, count = re.subn(pattern, replacement, file.read_text(encoding="utf-8"), count=1)
        if count != 1:
            return f"FAIL  {what}: nothing in app.bicep matched, so this test is out of date"
        file.write_text(text, encoding="utf-8")
        found = {check for check, _ in scan(copy)}
    if expected in found:
        return f"PASS  {what}: caught by {expected}"
    return f"FAIL  {what}: expected {expected}, got {sorted(found) or 'nothing'}"


def self_test():
    with ThreadPoolExecutor(max_workers=3) as pool:
        lines = list(pool.map(try_mutation, MUTATIONS))
    print("\n".join(lines))
    return any(line.startswith("FAIL") for line in lines)


def main():
    if sys.argv[1:] == ["--self-test"]:
        return self_test()
    problems = scan(INFRA)
    for check, where in problems:
        print(f"FAIL  {check}  {where}")
    if not problems:
        print("PASS  no findings, and every file was scanned")
    return bool(problems)


if __name__ == "__main__":
    sys.exit(main())
