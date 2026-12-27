"""SR2, SR8 and SR10: the IaC gate fails if storage takes account keys, backups outlive their limits,
logs are kept for the wrong time, the backup job could do more than it needs, or an alert no longer
reaches the Owner.

Values must be written out in the Bicep file, as in sign_in.py. Each alert and table has a check
of its own that looks only at that one resource, so scan-infra.py notices when it is missing:
its check never ran.
"""

from checkov.bicep.checks.resource.base_resource_check import BaseResourceCheck
from checkov.common.models.enums import CheckCategories, CheckResult

from sign_in import at, result

TABLES = "Microsoft.OperationalInsights/workspaces/tables"
ACTIVITY_ALERT = "Microsoft.Insights/activityLogAlerts"


class Check(BaseResourceCheck):
    """`passes` judges one resource. With `only`, resources of any other name are left alone."""

    def __init__(self, id, name, resource, passes, only=None):
        self.passes, self.only = passes, only
        super().__init__(name=name, id=id, categories=[CheckCategories.BACKUP_AND_RECOVERY], supported_resources=[resource])

    def scan_resource_conf(self, conf):
        # Checkov wraps a resource made in a loop.
        conf = conf["config"] if "loop_type" in conf else conf
        if self.only and conf.get("name") != self.only:
            return CheckResult.UNKNOWN
        return result(self.passes(conf.get("properties")))


def only_item(value):
    return value[0] if isinstance(value, list) and len(value) == 1 else None


def is_days(value, days):
    return value is not True and value == days


def deleted_copies_go(properties):
    def seven_days(policy):
        return at(properties, policy, "enabled") is True and is_days(at(properties, policy, "days"), 7)

    return (
        at(properties, "isVersioningEnabled") is False
        and seven_days("deleteRetentionPolicy")
        and seven_days("containerDeleteRetentionPolicy")
    )


def backups_age_out(properties):
    rule = only_item(at(properties, "policy", "rules"))
    return (
        at(rule, "enabled") is True
        and at(rule, "definition", "filters", "prefixMatch") == ["backups/"]
        and is_days(at(rule, "definition", "actions", "baseBlob", "delete", "daysAfterCreationGreaterThan"), 14)
    )


def logs_kept_30_days(properties):
    return is_days(at(properties, "retentionInDays"), 30) and at(properties, "workspaceCapping") is None


def table_kept(days):
    return lambda properties: (
        is_days(at(properties, "retentionInDays"), days) and is_days(at(properties, "totalRetentionInDays"), days)
    )


def runs_nightly(properties):
    configuration = at(properties, "configuration")
    schedule = str(at(configuration, "scheduleTriggerConfig", "cronExpression")).split()
    container = only_item(at(properties, "template", "containers"))
    return (
        at(configuration, "triggerType") == "Schedule"
        and len(schedule) == 5
        and schedule[0].isdigit() and schedule[1].isdigit() and schedule[2:] == ["*", "*", "*"]
        # A second try the same day would only find the first one's backup.
        and at(configuration, "replicaRetryLimit") == 0
        and at(properties, "workloadProfileName") == "Consumption"
        and at(container, "args") == ["export"]
    )


def emails_owner(properties):
    receiver = only_item(at(properties, "emailReceivers"))
    return at(properties, "enabled") is True and "ownerEmail" in str(at(receiver, "emailAddress"))


def watches(*operations, scope="resource_group"):
    def passes(properties):
        conditions = at(properties, "condition", "allOf")
        if not isinstance(conditions, list):
            return False
        # Exactly one, or none of them could match: an event has only one operation name.
        any_of = at(only_item([c for c in conditions if at(c, "anyOf") is not None]), "anyOf")
        if not isinstance(any_of, list) or any(at(c, "field") != "operationName" for c in any_of):
            return False
        rest = {(at(c, "field"), at(c, "equals")) for c in conditions if at(c, "anyOf") is None}
        return (
            at(properties, "enabled") is True
            and set(operations) <= {at(c, "equals") for c in any_of}
            # Anything else here could silence the alert.
            and rest == {("category", "Administrative"), ("status", "Succeeded")}
            and at(only_item(at(properties, "scopes")), "function", "type") == scope
            and bool(at(properties, "actions", "actionGroups"))
        )

    return passes


def counts_csp_reports(properties):
    criterion = only_item(at(properties, "criteria", "allOf"))
    dimension = only_item(at(criterion, "dimensions"))
    return (
        at(properties, "enabled") is True
        and at(criterion, "metricName") == "Requests"
        and at(dimension, "name") == "statusCode"
        and at(dimension, "values") == ["204"]
        and at(criterion, "operator") == "GreaterThan"
        and at(criterion, "threshold") == 0
        and bool(at(properties, "actions"))
    )


checks = [
    Check("CKV_SHORTLINK_3", "Every copy of a deleted backup is gone after 7 days (AC24)",
          "Microsoft.Storage/storageAccounts/blobServices", deleted_copies_go),
    Check("CKV_SHORTLINK_4", "Backups are deleted after 14 days (AC24)",
          "Microsoft.Storage/storageAccounts/managementPolicies", backups_age_out),
    Check("CKV_SHORTLINK_5", "Logs are kept 30 days, with no daily cap that could drop audit events",
          "Microsoft.OperationalInsights/workspaces", logs_kept_30_days),
    Check("CKV_SHORTLINK_6", "Audit events are kept 1 year", TABLES, table_kept(365), only="AppEvents"),
    Check("CKV_SHORTLINK_7", "Application Insights' other tables are kept 30 days", TABLES, table_kept(30), only="table"),
    Check("CKV_SHORTLINK_8", "The backup job exports every night", "Microsoft.App/jobs", runs_nightly),
    Check("CKV_SHORTLINK_9", "Alerts email the Owner", "Microsoft.Insights/actionGroups", emails_owner),
    Check("CKV_SHORTLINK_10", "Changing the sign-in alerts the Owner (AC15)", ACTIVITY_ALERT,
          watches("Microsoft.App/containerApps/authConfigs/write", "Microsoft.App/containerApps/authConfigs/delete"),
          only="sign-in-changed"),
    Check("CKV_SHORTLINK_11", "Changing the storage account alerts the Owner (AC15)", ACTIVITY_ALERT,
          watches("Microsoft.Storage/storageAccounts/write", "Microsoft.Storage/storageAccounts/delete",
                  "Microsoft.Storage/storageAccounts/blobServices/write",
                  "Microsoft.Storage/storageAccounts/managementPolicies/write",
                  "Microsoft.Storage/storageAccounts/managementPolicies/delete"),
          only="storage-changed"),
    Check("CKV_SHORTLINK_12", "Granting or removing a role alerts the Owner (AC15)", ACTIVITY_ALERT,
          watches("Microsoft.Authorization/roleAssignments/write", "Microsoft.Authorization/roleAssignments/delete"),
          only="role-assignment-changed"),
    Check("CKV_SHORTLINK_13", "A CSP violation report alerts the Owner (AC15)", "Microsoft.Insights/metricAlerts", counts_csp_reports),
    Check("CKV_SHORTLINK_14", "Storage refuses account keys (AC10)", "Microsoft.Storage/storageAccounts",
          lambda properties: at(properties, "allowSharedKeyAccess") is False),
    Check("CKV_SHORTLINK_15", "Granting or removing a role anywhere in the subscription alerts the Owner", ACTIVITY_ALERT,
          watches("Microsoft.Authorization/roleAssignments/write", "Microsoft.Authorization/roleAssignments/delete", scope="subscription"),
          only="subscription-access-changed"),
    Check("CKV_SHORTLINK_16", "Changing or removing an alert alerts the Owner", ACTIVITY_ALERT,
          watches(*(f"Microsoft.Insights/{kind}/{change}" for kind in ("activityLogAlerts", "metricAlerts", "actionGroups")
                    for change in ("write", "delete")), scope="subscription"),
          only="alerts-changed"),
]
