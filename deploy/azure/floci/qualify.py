"""Exercise the mapping endpoint's Bicep resource contracts on local Floci-AZ."""

import argparse
import copy
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

AZURE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AZURE.parent / "release"))
import manifest

VERSION = "0.17.0"
PORT = 14577
SUB = "00000000-0000-4000-8000-000000000123"
DEFAULT_SUB = "00000000-0000-0000-0000-000000000001"
TENANT = "00000000-0000-0000-0000-000000000002"
REGION = "eastus2"
ARM = "2021-04-01"
APP = "Microsoft.App/containerApps"
ACCOUNT = "Microsoft.Storage/storageAccounts"
CONTAINER = ACCOUNT + "/blobServices/containers"
REGISTRY = "Microsoft.ContainerRegistry/registries"
VAULT = "Microsoft.KeyVault/vaults"
ROLE = "Microsoft.Authorization/roleAssignments"
ROLES = {REGISTRY: "7f951dda-4ed3-4680-a7ca-43fe172d538d",
         VAULT: "4633458b-17de-408a-b874-0445c86b69e6",
         CONTAINER: "ba92f5b4-2d11-453d-a403-e96b0029c9fe"}
NOT_TESTED = ["live Entra identity", "effective Azure RBAC", "private routing",
              "image pull or execution", "Container Apps jobs, traffic and runtime readiness",
              "Blob service retention policy", "whole main.bicep deployment",
              "packaged endpoint activation, invocation and rollback (separate test)"]


class Failure(ValueError):
    pass


def require(ok, message):
    if not ok:
        raise Failure(message)


def same_id(observed, expected):
    # Some Floci storage child IDs omit the leading slash or echo the API version.
    path = observed.removesuffix("?api-version=2023-05-01")
    require(("/" + path.lstrip("/")).lower() == expected.lower(), f"resource ID differs: expected {expected}")


class Loopback:
    """Fixed TCP destination; no Azure SDK, login cache, proxy, redirect or DNS discovery."""

    def request(self, method, path, body=None, headers=None, statuses=(200,)):
        require(re.fullmatch(r"/[A-Za-z0-9/?=.&_%:-]+", path) and not path.startswith("//")
                and ".." not in path, "invalid local request path")
        headers = dict(headers or {})
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=15)
        try:
            conn.request(method, path, body=body, headers=headers)
            response = conn.getresponse()
            data = response.read()
            require(response.status in statuses, f"{method} {path.split('?')[0]}: HTTP {response.status}")
            return response.status, data
        finally:
            conn.close()

    def get(self, path):
        return json.loads(self.request("GET", path)[1])


class Scenario:
    def __init__(self, release, run):
        manifest.validate(release)
        require("ferrule" in release, "release needs measured Ferrule identity fields")
        self.release = release
        self.run = run
        self.group = "qual-" + run
        self.root = f"/subscriptions/{SUB}/resourceGroups/{self.group}"
        self.provider = self.root + "/providers/"
        self.prefix = "q" + run[:8]
        self.registry = self.prefix + "acr"
        self.vault = self.prefix + "-vault"
        self.account = self.prefix + "obj"
        self.container = "braid-private-objects"
        self.ids = {REGISTRY: self.provider + REGISTRY + "/" + self.registry,
                    VAULT: self.provider + VAULT + "/" + self.vault,
                    ACCOUNT: self.provider + ACCOUNT + "/" + self.account,
                    APP: self.provider + APP + "/" + self.prefix + "-orders"}
        self.ids[CONTAINER] = self.ids[ACCOUNT] + "/blobServices/default/containers/" + self.container
        self.identity = self.provider + "Microsoft.ManagedIdentity/userAssignedIdentities/" + self.prefix + "-identity"
        self.environment = self.provider + "Microsoft.App/managedEnvironments/" + self.prefix + "-env"
        self.tags = {"qualification": run, "source-commit": release["sourceCommit"]}
        self.target = {name: str(uuid.uuid5(uuid.NAMESPACE_OID, run + name)) for name in
                       ("organizationId", "projectId", "mappingId", "environmentId", "targetId", "audience")}
        self.registry_server = self.registry + ".azurecr.io"
        self.relative_image = release["images"]["mappingEndpoint"].split("/", 1)[1]
        self.image = self.registry_server + "/" + self.relative_image

    def module_inputs(self, principal):
        base = dict(location=REGION, tags=self.tags)
        network = dict(endpointsSubnetId=self.provider + "Microsoft.Network/virtualNetworks/test/subnets/private",
                       privateDnsZoneId=self.provider + "Microsoft.Network/privateDnsZones/example.invalid")
        target = {k: self.target[k] for k in ("projectId", "mappingId", "environmentId", "targetId")}
        pins = self.release["ferrule"]
        return {
            "registry": dict(base, name=self.registry, pullPrincipalId=principal),
            "keyvault": dict(base, **network, name=self.vault, readerPrincipalId=principal, operatorPrincipalId="",
                             operatorIpRanges=[], postgresAdministratorPassword="unused-synthetic-fixture"),
            "objects": dict(base, **network, name=self.account, containerName=self.container,
                            contributorPrincipalIds=[principal]),
            "mapping-endpoint": dict(base, namePrefix=self.prefix, environmentName=self.prefix + "-env",
                                     identityId=self.identity, registryServer=self.registry_server,
                                     endpointImage=self.relative_image,
                                     braidImage=self.release["images"]["server"].split("/", 1)[1],
                                     vaultUri="https://" + self.vault + ".vault.azure.net/",
                                     organizationId=self.target["organizationId"],
                                     endpoints=[dict(target, name="orders", environmentVersion=2, concurrency=2)],
                                     grantAdministratorId=self.target["organizationId"], tenantId=TENANT,
                                     audience=self.target["audience"], ferruleServiceUrl="https://ferrule.invalid:8443",
                                     ferruleServiceCertificateSha256="a" * 64, ferruleServiceIdentity=pins["native"],
                                     compileToolchain=pins["toolchain"], compiledRuntimeIdentity=pins["runtime"]),
        }


def render(s, principal):
    """Evaluate the production modules; never maintain a second endpoint or role template."""
    result = []
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        shutil.copytree(AZURE / "modules", root / "modules")
        for name, params in s.module_inputs(principal).items():
            path = root / (name + ".bicepparam")
            path.write_text(f"using './modules/{name}.bicep'\n" + "".join(
                f"param {key} = json('{json.dumps(value)}')\n" for key, value in params.items()), encoding="utf-8")
            subprocess.run([os.environ.get("BICEP_CLI", "bicep"), "snapshot", str(path), "--mode", "overwrite", "--resource-group", s.group,
                            "--location", REGION, "--subscription-id", SUB, "--tenant-id", TENANT], check=True)
            result.extend(json.loads(path.with_suffix(".snapshot.json").read_bytes())["predictedResources"])
    return result


def selected(s, principal, resources):
    expected = dict(s.ids)
    result = {}
    excluded = []
    for resource in resources:
        kind, rid = resource["type"], resource["id"]
        require(rid.startswith(s.provider), "Bicep emitted a resource outside selected group/subscription")
        if kind in (ACCOUNT + "/blobServices", "Microsoft.Network/privateEndpoints",
                    "Microsoft.Network/privateEndpoints/privateDnsZoneGroups", VAULT + "/secrets", "Microsoft.App/jobs"):
            excluded.append(rid)
            continue
        if kind == ROLE:
            scope, separator, suffix = rid.rpartition("/providers/" + ROLE + "/")
            require(separator and re.fullmatch(r"[0-9a-f-]{36}", suffix), "unexpected role assignment ID")
            owner = next((key for key in ROLES if s.ids[key] == scope), None)
            require(owner is not None, "unexpected role assignment scope")
            p = resource["properties"]
            require(p["principalId"] == principal and p["principalType"] == "ServicePrincipal"
                    and p["roleDefinitionId"] == definition(ROLES[owner]), "unexpected role assignment")
            key = "role:" + owner
        else:
            require(kind in expected and rid == expected[kind], "unexpected resource " + rid)
            key = kind
        require(key not in result, "duplicate projected resource " + key)
        body = {k: v for k, v in resource.items() if k in ("location", "identity", "tags", "kind", "sku", "properties")}
        result[key] = (rid, resource["apiVersion"], body)
    order = [REGISTRY, VAULT, ACCOUNT, CONTAINER, *("role:" + k for k in ROLES), APP]
    require(set(result) == set(order), "missing endpoint or platform resource in product modules")
    return [result[key] for key in order], excluded


def definition(guid):
    return f"/subscriptions/{SUB}/providers/Microsoft.Authorization/roleDefinitions/{guid}"


def url(rid, version):
    return rid + "?api-version=" + version


def read_resource(client, rid, version):
    doc = client.get(url(rid, version))
    same_id(doc["id"], rid)
    return doc


def verify_template(template, s):
    container, = template["containers"]
    require(container["image"] == s.image and container["name"] == "endpoint" and container["args"] == ["endpoint"],
            "revision's endpoint command or immutable image differs")
    env = {e["name"]: e.get("value") for e in container["env"]}
    pins = s.release["ferrule"]
    expected = {"BRAID_ENDPOINT_" + key: value for key, value in {
        "PROJECT_ID": s.target["projectId"], "MAPPING_ID": s.target["mappingId"], "TARGET_ID": s.target["targetId"],
        "ENVIRONMENT_ID": s.target["environmentId"], "ENVIRONMENT_VERSION": "2", "CONCURRENCY": "2",
        "ORGANIZATION_ID": s.target["organizationId"], "ENTRA_AUDIENCE": s.target["audience"],
        "ENTRA_TENANT_ID": TENANT, "TRANSPORT": "platformIngress"}.items()}
    expected.update(BRAID_FERRULE_RUNNER="service", BRAID_FERRULE_WORKER_IMAGE=pins["native"],
                    BRAID_FERRULE_COMPILE_TOOLCHAIN=pins["toolchain"], BRAID_COMPILED_RUNTIME_IMAGE=pins["runtime"],
                    BRAID_FERRULE_SERVICE_CERTIFICATE_SHA256="a" * 64, BRAID_FERRULE_SERVICE_URL="https://ferrule.invalid:8443")
    for key, value in expected.items():
        require(env.get(key) == value, "revision setting differs: " + key)
    build = hashlib.sha256(("braid.compiler-identity.v1\nnative=" + env["BRAID_FERRULE_WORKER_IMAGE"]
                            + "\ntoolchain=" + env["BRAID_FERRULE_COMPILE_TOOLCHAIN"] + "\n").encode()).hexdigest()
    require("sha256:" + build == pins["build"], "compiler identity differs")
    return {"settings": {key: env[key] for key in expected}, "image": container["image"], "compiler": "sha256:" + build}


def observe(client, s, principal, resources):
    docs = {rid: read_resource(client, rid, version) for rid, version, _ in resources}
    app = docs[s.ids[APP]]
    props = app["properties"]
    require(app["tags"]["source-commit"] == s.release["sourceCommit"] and app["tags"]["qualification"] == s.run,
            "app provenance tags differ")
    require(set(app["identity"]["userAssignedIdentities"]) == {s.identity} and props["environmentId"] == s.environment,
            "endpoint identity/environment differs")
    config = props["configuration"]
    ingress = config["ingress"]
    require(config["activeRevisionsMode"] == "Single" and ingress["external"] is False and ingress["allowInsecure"] is False
            and ingress["transport"] == "http" and ingress["targetPort"] == 8080, "endpoint ingress differs")
    require(config["registries"] == [{"server": s.registry_server, "identity": s.identity}], "registry binding differs")
    require(docs[s.ids[REGISTRY]]["properties"]["loginServer"] == s.registry_server and
            docs[s.ids[REGISTRY]]["properties"]["adminUserEnabled"] is False, "registry settings differ")
    vault = docs[s.ids[VAULT]]["properties"]
    require(vault["enableRbacAuthorization"] is True, "vault authorization mode differs")
    secrets = {entry["name"]: entry for entry in config["secrets"]}
    names = {k + "-connection": "pg-" + k + "-connection" for k in
             ("invocation-writer", "release-reader", "build-reader", "build-run-reader", "runtime", "report", "run-reader", "case-reader")}
    names["ferrule-endpoint-client-pem"] = "braid-ferrule-endpoint-client"
    require(set(secrets) == set(names) and all(secrets[k].get("identity") == s.identity and
            secrets[k].get("keyVaultUrl") == vault["vaultUri"] + "secrets/" + name for k, name in names.items()),
            "endpoint vault references differ")
    rev = props["latestReadyRevisionName"]
    require(re.fullmatch(re.escape(s.prefix + "-orders--") + r"[a-z0-9-]+", rev) and rev == props["latestRevisionName"],
            "unexpected latest revision")
    rev_id = s.ids[APP] + "/revisions/" + rev
    revision = read_resource(client, rev_id, "2024-03-01")["properties"]
    revisions = client.get(url(s.ids[APP] + "/revisions", "2024-03-01"))["value"]
    require([r["id"] for r in revisions] == [rev_id] and revision["active"] is True and revision["trafficWeight"] == 100,
            "expected exactly one configured active revision")
    provenance = verify_template(revision["template"], s)
    require(verify_template(props["template"], s) == provenance, "app and revision differ")
    account = docs[s.ids[ACCOUNT]]["properties"]
    require(account["allowSharedKeyAccess"] is False and account["publicNetworkAccess"] == "Disabled" and
            account["allowBlobPublicAccess"] is False and docs[s.ids[CONTAINER]]["properties"]["publicAccess"] == "None",
            "private object settings differ")
    assignments = client.get(url(s.root + "/providers/" + ROLE, "2022-04-01"))["value"]
    role_ids = {rid for rid in docs if "/providers/" + ROLE + "/" in rid}
    require({r["id"].lower() for r in assignments} == {rid.lower() for rid in role_ids}, "unexpected role inventory")
    roles = []
    for rid in sorted(role_ids):
        role = docs[rid]["properties"]
        owner = next(k for k in ROLES if rid.startswith(s.ids[k] + "/providers/"))
        same_id(role["scope"], s.ids[owner])
        same_id(role["roleDefinitionId"], definition(ROLES[owner]))
        require(role["principalId"] == principal and role["principalType"] == "ServicePrincipal", "role principal differs")
        roles.append({k: role[k] for k in ("scope", "roleDefinitionId", "principalId", "principalType")})
    return dict(revisionId=rev_id, sourceCommitTag=app["tags"]["source-commit"], roles=roles,
                resourceIds=sorted(docs), **provenance)


def probe_blob(client, s, client_id):
    token = json.loads(client.request("GET", "/metadata/identity/oauth2/token?api-version=2018-02-01"
                                      "&resource=https%3A%2F%2Fstorage.azure.com%2F&client_id=" + client_id,
                                      headers={"Metadata": "true"})[1])
    require(token["client_id"] == client_id and token["access_token"], "synthetic storage token identity differs")
    headers = {"Authorization": "Bearer " + token["access_token"], "x-ms-version": "2023-11-03"}
    path = f"/{s.account}/{s.container}/probe-{s.run}"
    data = uuid.uuid4().bytes
    client.request("PUT", path, data, headers | {"x-ms-blob-type": "BlockBlob"}, statuses=(201,))
    try:
        received = client.request("GET", path, headers=headers)[1]
        require(received == data, "Blob readback bytes differ")
    finally:
        client.request("DELETE", path, headers=headers, statuses=(202,))
        client.request("GET", path, headers=headers, statuses=(404,))
    return {"path": path, "bytes": len(received), "sha256": hashlib.sha256(received).hexdigest(), "deleted": True}


def qualify(client, s, receipt):
    health = client.get("/_floci/health")
    require(health == {"version": VERSION, "edition": "floci-az-always-free", "status": "UP"}, "wrong Floci health/version")
    receipt["emulator"] = health
    # A GET by unknown subscription ID can register it on first use in this emulator.
    # Require both the default and the explicitly configured subscription to exist first.
    subscriptions = client.get(url("/subscriptions", ARM))["value"]
    require({DEFAULT_SUB, SUB} <= {sub["subscriptionId"] for sub in subscriptions},
            "configured subscription not present before first use")
    sub = read_resource(client, "/subscriptions/" + SUB, ARM)
    require(sub["subscriptionId"] == SUB and sub["tenantId"] == TENANT and sub["state"] == "Enabled", "wrong subscription")
    group = url(s.root, ARM)
    client.request("GET", group, statuses=(404,))
    resources = []
    # Only this newly created group ever enters cleanup; check the owner again before deletion.
    client.request("PUT", group, {"location": REGION, "tags": s.tags}, statuses=(201,))
    try:
        for rid, version in [(s.identity, "2023-01-31"), (s.environment, "2024-03-01")]:
            client.request("PUT", url(rid, version), {"location": REGION, "tags": s.tags}, statuses=(200, 201))
            read_resource(client, rid, version)
        identity = read_resource(client, s.identity, "2023-01-31")["properties"]
        principal, client_id = (str(uuid.UUID(identity[k])) for k in ("principalId", "clientId"))
        resources, receipt["excludedResources"] = selected(s, principal, render(s, principal))
        receipt["requestsSha256"] = hashlib.sha256(json.dumps(resources, sort_keys=True).encode()).hexdigest()
        observations = receipt["readbacks"] = []
        for _ in range(2):
            for rid, version, body in resources:
                client.request("PUT", url(rid, version), body, statuses=(200, 201))
            observations.append(observe(client, s, principal, resources))
        require(observations[0] == observations[1], "reapplication did not converge")
        rid, version, body = resources[-1]
        bad = copy.deepcopy(body)
        bad["properties"]["template"]["scale"]["maxReplicas"] = 0
        _, error = client.request("PUT", url(rid, version), bad, statuses=(400,))
        require(json.loads(error)["error"]["code"] == "InvalidScaleRule", "wrong invalid deployment refusal")
        require(observe(client, s, principal, resources) == observations[0], "refusal changed the previously deployed state")
        client.request("PUT", url(rid, version), body)
        require(observe(client, s, principal, resources) == observations[0], "redeployment after refusal differs")
        receipt["recovery"] = "InvalidScaleRule; unchanged revision before and after reapply"
        receipt["blob"] = probe_blob(client, s, client_id)
    finally:
        owner = read_resource(client, s.root, ARM)
        require(owner["tags"].get("qualification") == s.run, "group ownership changed; teardown refused")
        # The storage child shares its store with the data plane. Explicitly delete it before its account.
        if resources:
            client.request("DELETE", url(s.ids[CONTAINER], "2023-05-01"), statuses=(200, 204, 404))
        client.request("DELETE", group, statuses=(200, 202, 204))
        for _ in range(60):
            if client.request("GET", group, statuses=(200, 404))[0] == 404:
                break
            time.sleep(0.25)
        else:
            raise Failure("group deletion timed out")
        for rid, version in [(s.identity, "2023-01-31"), (s.environment, "2024-03-01"),
                             *((r, v) for r, v, _ in resources)]:
            client.request("GET", url(rid, version), statuses=(404,))
        receipt["teardown"] = "group and selected resource GETs returned 404"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--subscription", required=True, choices=[SUB])
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--receipt", required=True, type=Path)
    args = parser.parse_args()
    run = uuid.uuid4().hex
    s = Scenario(manifest.read_json(args.manifest), run)
    receipt = dict(lane="floci-control-and-blob", run=run, endpoint=f"http://127.0.0.1:{PORT}",
                   group=s.root, manifest=s.release, target=s.target, unsupported=NOT_TESTED, result="failed")
    with args.receipt.open("x", encoding="utf-8") as output:
        try:
            qualify(Loopback(), s, receipt)
            receipt["result"] = "passed"
        except Exception as exc:
            receipt["error"] = str(exc)
            raise
        finally:
            json.dump(receipt, output, indent=2)
            output.write("\n")


if __name__ == "__main__":
    main()
