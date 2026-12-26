"""AC6: the IaC gate fails if the built-in sign-in is off, or the app isn't told who the Owner is.

Values must be written out in the Bicep file. A parameter or expression fails, because
the gate couldn't tell what it will be. sign_in_exists.yaml covers a missing sign-in.
"""

import re

from checkov.bicep.checks.resource.base_resource_check import BaseResourceCheck
from checkov.common.models.enums import CheckCategories, CheckResult

MAX_SESSION_SECONDS = 8 * 60 * 60


def at(conf, *path):
    for key in path:
        if not isinstance(conf, dict):
            return None
        conf = conf.get(key)
    return conf


def result(passed):
    return CheckResult.PASSED if passed else CheckResult.FAILED


def session_is_short(cookie):
    match = re.fullmatch(r"(\d\d):([0-5]\d):([0-5]\d)", str(at(cookie, "timeToExpiration")))
    if at(cookie, "convention") != "FixedTime" or not match:
        return False
    hours, minutes, seconds = map(int, match.groups())
    return 0 < hours * 3600 + minutes * 60 + seconds <= MAX_SESSION_SECONDS


class SignInIsOn(BaseResourceCheck):
    def __init__(self):
        super().__init__(
            name="The built-in sign-in is on, uses HTTPS, and its session lasts at most 8 hours",
            id="CKV_SHORTLINK_1",
            categories=[CheckCategories.IAM],
            supported_resources=["Microsoft.App/containerApps/authConfigs"],
        )

    def scan_resource_conf(self, conf):
        properties = conf.get("properties")
        return result(
            conf.get("name") == "current"
            and at(properties, "platform", "enabled") is True
            and at(properties, "httpSettings", "requireHttps") is True
            and at(properties, "identityProviders", "azureActiveDirectory", "enabled") is True
            and session_is_short(at(properties, "login", "cookieExpiration"))
        )


class AppKnowsTheOwner(BaseResourceCheck):
    def __init__(self):
        super().__init__(
            name="The app is given the Owner's IDs and is reachable over HTTPS only",
            id="CKV_SHORTLINK_2",
            categories=[CheckCategories.IAM],
            supported_resources=["Microsoft.App/containerApps"],
        )

    def scan_resource_conf(self, conf):
        properties = conf.get("properties")
        containers = at(properties, "template", "containers")
        if not isinstance(containers, list) or not containers:
            return CheckResult.FAILED
        for container in containers:
            env = at(container, "env")
            names = {at(entry, "name") for entry in env} if isinstance(env, list) else set()
            if not {"OWNER_OBJECT_ID", "OWNER_TENANT_ID"} <= names:
                return CheckResult.FAILED
        return result(at(properties, "configuration", "ingress", "allowInsecure") is False)


sign_in_is_on = SignInIsOn()
app_knows_the_owner = AppKnowsTheOwner()
