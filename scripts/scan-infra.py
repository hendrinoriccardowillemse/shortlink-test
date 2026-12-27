"""Scans infra/ with Checkov and this repo's own checks (AC6, AC10, AC15, AC24). Exit code 1 on any finding.

    python scripts/scan-infra.py              scan infra/
    python scripts/scan-infra.py --self-test  prove the gate fails when a setting is weakened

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
OWN_CHECKS = {"CKV2_SHORTLINK_1"} | {f"CKV_SHORTLINK_{number}" for number in range(1, 17)}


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


# What is broken, in which .bicep file, how (pattern, replacement), and the check that must notice.
def resource_block(name):
    return rf"(?ms)^resource {name} .*?^}}\n"


MUTATIONS = [
    ("sign-in off", "app", r"(platform: \{\s+enabled: )true", r"\1false", "CKV_SHORTLINK_1"),
    ("sign-in set by a parameter", "app", r"(platform: \{\s+enabled: )true", r"\1signInOn", "CKV_SHORTLINK_1"),
    ("provider off", "app", r"(azureActiveDirectory: \{\s+enabled: )true", r"\1false", "CKV_SHORTLINK_1"),
    ("session of 24 hours", "app", r"'08:00:00'", "'24:00:00'", "CKV_SHORTLINK_1"),
    ("session as long as Microsoft's", "app", r"'FixedTime'", "'IdentityProviderDerived'", "CKV_SHORTLINK_1"),
    ("sign-in removed", "app", resource_block("signIn"), "", "CKV2_SHORTLINK_1"),
    ("Owner's object ID not passed", "app", r"\{ name: 'OWNER_OBJECT_ID'.*\n", "", "CKV_SHORTLINK_2"),
    ("plain HTTP allowed", "app", r"allowInsecure: false", "allowInsecure: true", "CKV_SHORTLINK_2"),
    ("file that can't be parsed", "app", r"\Z", "\nresource {\n", "parse-error"),
    ("blob versioning on", "storage", r"isVersioningEnabled: false", "isVersioningEnabled: true", "CKV_SHORTLINK_3"),
    ("deleted backups kept 30 days", "storage", r"(deleteRetentionPolicy: \{\s+enabled: true\s+days: )7", r"\g<1>30", "CKV_SHORTLINK_3"),
    ("backups kept 90 days", "storage", r"(daysAfterCreationGreaterThan: )14", r"\g<1>90", "CKV_SHORTLINK_4"),
    ("lifecycle rule off", "storage", r"(type: 'Lifecycle'\s+enabled: )true", r"\1false", "CKV_SHORTLINK_4"),
    ("lifecycle rule for another container", "storage", r"'backups/'", "'other/'", "CKV_SHORTLINK_4"),
    ("lifecycle rule removed", "storage", resource_block("backupsAgeOut"), "", "CKV_SHORTLINK_4"),
    ("logs kept 90 days", "monitoring", r"(\n    retentionInDays: )30", r"\g<1>90", "CKV_SHORTLINK_5"),
    ("daily cap on logs", "monitoring", r"(\n    retentionInDays: 30)", r"\1\n    workspaceCapping: { dailyQuotaGb: 1 }", "CKV_SHORTLINK_5"),
    ("audit events kept 90 days", "monitoring", r"(\n    retentionInDays: )365", r"\g<1>90", "CKV_SHORTLINK_6"),
    ("traces kept as long as audit events", "monitoring", r"(plan: 'Analytics'\s+retentionInDays: )30", r"\g<1>365", "CKV_SHORTLINK_7"),
    ("weekly backup", "backup", r"'0 1 \* \* \*'", "'0 1 * * 0'", "CKV_SHORTLINK_8"),
    ("schedule that restores", "backup", r"args: \['export'\]", "args: ['restore']", "CKV_SHORTLINK_8"),
    ("alert email off", "alerts", r"(properties: \{\s+enabled: )true", r"\1false", "CKV_SHORTLINK_9"),
    ("alerts sent to someone else", "alerts", r"emailAddress: ownerEmail", "emailAddress: 'x@example.com'", "CKV_SHORTLINK_9"),
    ("sign-in alert removed", "alerts", resource_block("signInChanged"), "", "CKV_SHORTLINK_10"),
    ("sign-in alert misses a delete", "alerts", r".*authConfigs/delete'.*\n", "", "CKV_SHORTLINK_10"),
    ("sign-in alert off", "alerts", r"(sign-in was changed[^\n]*\n    enabled: )true", r"\1false", "CKV_SHORTLINK_10"),
    ("storage alert misses the account", "alerts", r".*storageAccounts/write'.*\n", "", "CKV_SHORTLINK_11"),
    ("storage alert emails no one", "alerts", r"(?s)(resource storageChanged .*?)actionGroups: \[\{[^\n]*\]", r"\1actionGroups: []", "CKV_SHORTLINK_11"),
    ("role alert only for failures", "alerts", r"(?s)(resource roleAssignmentChanged .*?)'Succeeded'", r"\1'Failed'", "CKV_SHORTLINK_12"),
    ("role alert removed", "alerts", resource_block("roleAssignmentChanged"), "", "CKV_SHORTLINK_12"),
    ("CSP alert counts another status", "alerts", r"\['204'\]", "['200']", "CKV_SHORTLINK_13"),
    ("CSP alert removed", "alerts", resource_block("cspReported"), "", "CKV_SHORTLINK_13"),
    ("sign-in alert narrowed by a second anyOf", "alerts", r"(category', equals: 'Administrative' \}\n)",
     r"\1        { anyOf: [{ field: 'caller', equals: 'x' }] }\n", "CKV_SHORTLINK_10"),
    ("sign-in alert split over two anyOf", "alerts", r"(authConfigs/write' \}\n)",
     r"\1          ]\n        }\n        {\n          anyOf: [\n", "CKV_SHORTLINK_10"),
    ("sign-in alert that also takes another field", "alerts", r"(authConfigs/write' \}\n)",
     r"\1            { field: 'caller', equals: 'x' }\n", "CKV_SHORTLINK_10"),
    ("account keys accepted", "storage", r"allowSharedKeyAccess: false", "allowSharedKeyAccess: true", "CKV_SHORTLINK_14"),
    ("account keys left to Azure's default", "storage", r".*allowSharedKeyAccess: false\n", "", "CKV_SHORTLINK_14"),
    ("subscription access alert only for one group", "watch", r"(?s)(resource accessChanged .*?)subscription\(\)", r"\1resourceGroup()", "CKV_SHORTLINK_15"),
    ("subscription access alert off", "watch", r"(or something in it\.'\n    enabled: )true", r"\1false", "CKV_SHORTLINK_15"),
    ("subscription access alert removed", "watch", resource_block("accessChanged"), "", "CKV_SHORTLINK_15"),
    ("alert on alerts misses a deleted one", "watch", r".*activityLogAlerts/delete'.*\n", "", "CKV_SHORTLINK_16"),
    ("alert on alerts removed", "watch", resource_block("alertsChanged"), "", "CKV_SHORTLINK_16"),
    ("watch emails sent to someone else", "watch", r"emailAddress: ownerEmail", "emailAddress: 'x@example.com'", "CKV_SHORTLINK_9"),
]


def try_mutation(mutation):
    what, name, pattern, replacement, expected = mutation
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(folder) / "infra"
        shutil.copytree(INFRA, copy, ignore=shutil.ignore_patterns("checks"))
        file = next(copy.rglob(f"{name}.bicep"))
        text, count = re.subn(pattern, replacement, file.read_text(encoding="utf-8"), count=1)
        if count != 1:
            return f"FAIL  {what}: nothing in {name}.bicep matched, so this test is out of date"
        file.write_text(text, encoding="utf-8")
        # A resource that is gone shows as a check that never ran.
        found = {where if check == "did-not-run" else check for check, where in scan(copy)}
    if expected in found:
        return f"PASS  {what}: caught by {expected}"
    return f"FAIL  {what}: expected {expected}, got {sorted(found) or 'nothing'}"


def self_test():
    with ThreadPoolExecutor(max_workers=6) as pool:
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
