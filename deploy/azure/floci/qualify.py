"""Exercise the mapping endpoint's Bicep resource contracts on local Floci-AZ."""

import argparse
import copy
import hashlib
import http.client
import json
from pathlib import Path
import re
import sys
import time
from urllib.parse import urlsplit
import uuid

import projection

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
IDENTITY = "Microsoft.ManagedIdentity/userAssignedIdentities"
ENVIRONMENT = "Microsoft.App/managedEnvironments"
VNET = "Microsoft.Network/virtualNetworks"
ZONE = "Microsoft.Network/privateDnsZones"
LINK = ZONE + "/virtualNetworkLinks"
PRIVATE_ENDPOINT = "Microsoft.Network/privateEndpoints"
ZONE_GROUP = PRIVATE_ENDPOINT + "/privateDnsZoneGroups"
POSTGRES = "Microsoft.DBforPostgreSQL/flexibleServers"
INFRA_TYPES = [ZONE, LINK, PRIVATE_ENDPOINT, ZONE_GROUP, POSTGRES, ENVIRONMENT]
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
              "PostgreSQL runtime, private access, extension policy and backup, Azure Files mounts, logging and Blob retention",
              "whole main.bicep deployment",
              "packaged endpoint activation, invocation and rollback (separate test)"]
APP_CONTAINERS = {"app": {"server": "server", "edge": "edge"}, "worker": {"worker": "worker"},
                  "ferrule": {"ferrule": "ferruleService"}, "orders": {"endpoint": "mappingEndpoint"}}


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
    location, subscription, tenant = REGION, SUB, TENANT

    def __init__(self, release, run):
        manifest.validate(release)
        require("ferrule" in release, "release needs measured Ferrule identity fields")
        self.release = release
        self.run = run
        self.group = "qual-" + run
        self.root = f"/subscriptions/{SUB}/resourceGroups/{self.group}"
        self.provider = self.root + "/providers/"
        self.prefix = "q" + run[:8]
        self.suffix = run[8:14]
        self.registry = self.prefix + "acr" + self.suffix
        self.vault = self.prefix + "-kv-" + self.suffix
        self.account = self.prefix + "obj" + self.suffix
        self.keyring_account = self.provider + ACCOUNT + "/" + self.prefix + "st" + self.suffix
        self.network = self.provider + VNET + "/" + self.prefix + "-vnet"
        self.database = self.provider + POSTGRES + "/" + self.prefix + "-pg-" + self.suffix
        self.database_password = "Qa!" + uuid.uuid4().hex
        self.container = "braid-private-objects"
        self.ids = {REGISTRY: self.provider + REGISTRY + "/" + self.registry,
                    VAULT: self.provider + VAULT + "/" + self.vault,
                    ACCOUNT: self.provider + ACCOUNT + "/" + self.account,
                    APP: self.provider + APP + "/" + self.prefix + "-orders"}
        self.ids[CONTAINER] = self.ids[ACCOUNT] + "/blobServices/default/containers/" + self.container
        self.identity = self.provider + IDENTITY + "/" + self.prefix + "-identity"
        self.worker_identity = self.provider + IDENTITY + "/" + self.prefix + "-worker-identity"
        self.environment = self.provider + ENVIRONMENT + "/" + self.prefix + "-env"
        self.apps = {key: self.provider + APP + "/" + self.prefix + "-" + key for key in APP_CONTAINERS}
        self.tags = {"qualification": run, "source-commit": release["sourceCommit"]}
        self.target = {name: str(uuid.uuid5(uuid.NAMESPACE_OID, run + name)) for name in
                       ("organizationId", "projectId", "mappingId", "environmentId", "targetId", "audience", "sessionClientId")}
        self.registry_server = self.registry + ".azurecr.io"
        self.images = {key: value.split("/", 1)[1] for key, value in release["images"].items()}
        self.image = self.registry_server + "/" + self.images["mappingEndpoint"]

    def parameters(self):
        target = {k: self.target[k] for k in ("projectId", "mappingId", "environmentId", "targetId")}
        pins = self.release["ferrule"]
        return dict(name=self.prefix, uniqueSuffix=self.suffix, location=REGION, tags=self.tags,
                    postgresAdministratorPassword=self.database_password, entraTenantId=TENANT,
                    entraClientId=self.target["sessionClientId"], organizationId=self.target["organizationId"],
                    deployApplication=True, nativeWorkEnabled=True, ferruleRunner="service", ferruleServiceCompile=True,
                    serverImage=self.images["server"], edgeImage=self.images["edge"], workerImage=self.images["worker"],
                    ferruleServiceImage=self.images["ferruleService"], mappingEndpointImage=self.images["mappingEndpoint"],
                    mappingEndpoints=[dict(target, name="orders", environmentVersion=2, concurrency=2)],
                    mappingEndpointAudience=self.target["audience"], ferruleServiceCertificateSha256="a" * 64,
                    ferruleServiceClientCertificateSha256="b" * 64, ferruleServiceWorkerClientCertificateSha256="c" * 64,
                    ferruleServiceEndpointClientCertificateSha256="d" * 64, ferruleServiceIdentity=pins["native"],
                    ferruleCompileToolchain=pins["toolchain"], compiledRuntimeIdentity=pins["runtime"])


def request_parts(resource):
    return (resource["id"], resource["apiVersion"],
            {k: v for k, v in resource.items() if k in ("location", "identity", "tags", "kind", "sku", "properties")})


def selected(s, resources):
    roots = [s.identity, s.worker_identity, s.network, s.keyring_account, *(s.ids[k] for k in (REGISTRY, VAULT, ACCOUNT, CONTAINER))]
    foundation = {}
    infrastructure = []
    pending = []
    excluded = []
    for resource in resources:
        kind, rid = resource["type"], resource["id"]
        if kind in (APP, ROLE):
            pending.append(resource)
        elif kind in INFRA_TYPES:
            if kind == ENVIRONMENT:
                # Log Analytics shared keys aren't served on the local provider.
                resource = copy.deepcopy(resource)
                del resource["properties"]["appLogsConfiguration"]
            infrastructure.append(resource)
        elif rid in roots:
            require(rid not in foundation, "duplicate foundation resource")
            item = request_parts(resource)
            require('"[' not in json.dumps(item[2]), "unresolved foundation input")
            foundation[rid] = item
        else:
            require(rid.startswith(s.provider), "resource outside selected group/subscription")
            extension_policy = (kind == POSTGRES + "/configurations"
                                and rid == s.database + "/configurations/azure.extensions")
            require(extension_policy or kind in {
                ACCOUNT + "/blobServices", ACCOUNT + "/fileServices", ACCOUNT + "/fileServices/shares",
                VAULT + "/secrets", ENVIRONMENT + "/storages", "Microsoft.App/jobs",
                "Microsoft.OperationalInsights/workspaces"}, "unclassified resource " + kind)
            excluded.append(rid)
    require(set(foundation) == set(roots), "missing foundation resource in main.bicep")
    return [foundation[rid] for rid in roots], infrastructure, pending, excluded


def infrastructure_requests(s, resources, foundation, docs):
    network_version = next(version for rid, version, _ in foundation if rid == s.network)
    subnets = docs[s.network]["properties"]["subnets"]
    require([item["name"] for item in subnets] == ["apps", "database", "endpoints"], "unexpected VNet subnet order")
    for item in subnets:
        same_id(item["id"], s.network + "/subnets/" + item["name"])
    blob_host = urlsplit(docs[s.ids[ACCOUNT]]["properties"]["primaryEndpoints"]["blob"]).hostname or ""
    require(blob_host.startswith(s.account + ".blob."), "unexpected provider Blob host")
    bound = projection.bind(resources, {(s.network, network_version): {"subnets": subnets}}, s,
                            blob_host.removeprefix(s.account + ".blob."))
    ordered = sorted(bound, key=lambda resource: INFRA_TYPES.index(resource["type"]))
    require(all(r["id"].startswith(s.provider) for r in ordered)
            and len({r["id"] for r in ordered}) == len(ordered), "unexpected infrastructure scope or duplicate ID")
    require([sum(r["type"] == k for r in ordered) for k in INFRA_TYPES] == [4, 4, 3, 3, 1, 1]
            and {s.database, s.environment} <= {r["id"] for r in ordered}, "incomplete infrastructure topology")
    return [request_parts(r) for r in ordered]


def role_inventory(s, principals):
    return {(s.ids[k], principal): definition(ROLES[k]) for k in ROLES
            for principal in (principals if k == CONTAINER else principals[:1])}


def workload_requests(s, principals, resources):
    roles = role_inventory(s, principals)
    apps = {}
    assignments = []
    for resource in resources:
        rid = resource["id"]
        if resource["type"] == ROLE:
            scope, _, suffix = rid.rpartition("/providers/" + ROLE + "/")
            p = resource["properties"]
            require(re.fullmatch(r"[0-9a-f-]{36}", suffix) and p["principalType"] == "ServicePrincipal"
                    and roles.pop((scope, p["principalId"]), None) == p["roleDefinitionId"],
                    "unexpected role assignment scope, principal or definition")
            assignments.append(request_parts(resource))
        else:
            require(resource["type"] == APP and rid in s.apps.values() and rid not in apps, "unexpected workload")
            apps[rid] = request_parts(resource)
    require(not roles and set(apps) == set(s.apps.values()), "missing role assignment or application")
    return assignments + [apps[s.apps[key]] for key in ("ferrule", "app", "worker", "orders")]


def definition(guid):
    return f"/subscriptions/{SUB}/providers/Microsoft.Authorization/roleDefinitions/{guid}"


def url(rid, version):
    return rid + "?api-version=" + version


def read_resource(client, rid, version):
    doc = client.get(url(rid, version))
    same_id(doc["id"], rid)
    return doc


def verify_template(template, s, ferrule_url):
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
                    BRAID_FERRULE_SERVICE_CERTIFICATE_SHA256="a" * 64, BRAID_FERRULE_SERVICE_URL=ferrule_url)
    for key, value in expected.items():
        require(env.get(key) == value, "revision setting differs: " + key)
    build = hashlib.sha256(("braid.compiler-identity.v1\nnative=" + env["BRAID_FERRULE_WORKER_IMAGE"]
                            + "\ntoolchain=" + env["BRAID_FERRULE_COMPILE_TOOLCHAIN"] + "\n").encode()).hexdigest()
    require("sha256:" + build == pins["build"], "compiler identity differs")
    return {"settings": {key: env[key] for key in expected}, "image": container["image"], "compiler": "sha256:" + build}


def provider_values(s, foundation, docs):
    fields = {s.identity: ("principalId", "clientId"), s.worker_identity: ("principalId", "clientId"),
              s.environment: ("defaultDomain",), s.ids[REGISTRY]: ("loginServer",), s.ids[VAULT]: ("vaultUri",),
              s.ids[ACCOUNT]: ("primaryEndpoints",)}
    values = {}
    for rid, version, _ in foundation:
        if rid in fields:
            props = docs[rid]["properties"]
            values[rid, version] = {key: props[key] for key in fields[rid]}
            if rid == s.ids[ACCOUNT]:
                values[rid, version]["primaryEndpoints"] = {"blob": props["primaryEndpoints"]["blob"]}
    return values


def topology(s, docs, templates):
    domain = docs[s.environment]["properties"]["defaultDomain"]
    require(re.fullmatch(r"[a-z0-9.-]+", domain), "unexpected environment domain")
    ferrule_url = f"https://{s.prefix}-ferrule.internal.{domain}:8443"
    images = {}
    runtime = s.release["ferrule"]
    for key, expected in APP_CONTAINERS.items():
        containers = templates[key]["containers"]
        require(len(containers) == len(expected) and {c["name"] for c in containers} == set(expected),
                "application container inventory differs: " + key)
        for c in containers:
            name = c["name"]
            image = c["image"]
            require(image == s.registry_server + "/" + s.images[expected[name]], "immutable image differs: " + name)
            images[expected[name]] = image
            env = {e["name"]: e.get("value") for e in c["env"]}
            if name == "ferrule":
                require(env["BRAID_FERRULE_SERVICE_EXECUTION_ENABLED"] == env["BRAID_FERRULE_SERVICE_COMPILE_ENABLED"] == "true"
                        and env["BRAID_FERRULE_SERVICE_CLIENT_CERTIFICATE_SHA256"] == ",".join(c * 64 for c in "bcd"),
                        "Ferrule profiles or admitted client pins differ")
            if name in ("server", "worker", "endpoint"):
                require(env["BRAID_FERRULE_SERVICE_URL"] == ferrule_url and env["BRAID_FERRULE_RUNNER"] == "service"
                        and env["BRAID_FERRULE_SERVICE_CERTIFICATE_SHA256"] == "a" * 64
                        and env["BRAID_FERRULE_WORKER_IMAGE"] == runtime["native"]
                        and env["BRAID_FERRULE_COMPILE_TOOLCHAIN"] == runtime["toolchain"], "Ferrule client differs: " + name)
            if name in ("server", "worker"):
                identity = s.identity if name == "server" else s.worker_identity
                require(env["BRAID_PRIVATE_STORAGE_BLOB_CLIENT_ID"] == docs[identity]["properties"]["clientId"]
                        and env["BRAID_PRIVATE_STORAGE_BLOB_CONTAINER"] == s.container
                        and env["BRAID_PRIVATE_STORAGE_BLOB_ENDPOINT"] == docs[s.ids[ACCOUNT]]["properties"]["primaryEndpoints"]["blob"],
                        "private object store binding differs: " + name)
    return images, verify_template(templates["orders"], s, ferrule_url)


def observe_infrastructure(s, docs, resources):
    """Retain stable provider facts, not generated ETags, credentials or a claimed routing result."""
    observed = {}
    for rid, _, body in resources:
        doc = docs[rid]
        kind, actual = doc["type"], doc["properties"]
        if kind == VNET:
            observed[rid] = {}
            wanted = body["properties"]
            require(actual["addressSpace"] == wanted["addressSpace"] and len(actual["subnets"]) == len(wanted["subnets"]),
                    "VNet address space or subnet inventory differs")
            for subnet, expected in zip(actual["subnets"], wanted["subnets"]):
                same_id(subnet["id"], s.network + "/subnets/" + expected["name"])
                props = subnet["properties"]
                services = [d["properties"]["serviceName"] for d in props.get("delegations", [])]
                require(props["addressPrefix"] == expected["properties"]["addressPrefix"] and
                        services == [d["properties"]["serviceName"] for d in expected["properties"].get("delegations", [])],
                        "subnet prefix or delegation differs")
                observed[rid][subnet["id"]] = {"prefix": props["addressPrefix"], "delegations": services}
        elif kind == ZONE:
            require(doc["location"] == "global", "DNS zone location differs")
            observed[rid] = doc["location"]
        elif kind == LINK:
            same_id(actual["virtualNetwork"]["id"], s.network)
            require(actual["registrationEnabled"] is False, "DNS link registration differs")
            observed[rid] = actual["virtualNetwork"]["id"]
        elif kind == PRIVATE_ENDPOINT:
            connection, = actual["privateLinkServiceConnections"]
            wanted, = body["properties"]["privateLinkServiceConnections"]
            same_id(actual["subnet"]["id"], s.network + "/subnets/endpoints")
            for key in ("privateLinkServiceId", "groupIds"):
                require(connection["properties"][key] == wanted["properties"][key], "private endpoint binding differs")
            nic, = actual["networkInterfaces"]
            require(nic["id"].startswith(s.provider + "Microsoft.Network/networkInterfaces/"), "unexpected endpoint NIC")
            observed[rid] = {"target": connection["properties"]["privateLinkServiceId"], "nic": nic["id"]}
        elif kind == ZONE_GROUP:
            config, = actual["privateDnsZoneConfigs"]
            wanted, = body["properties"]["privateDnsZoneConfigs"]
            same_id(config["properties"]["privateDnsZoneId"], wanted["properties"]["privateDnsZoneId"])
            observed[rid] = config["properties"]["privateDnsZoneId"]
        elif kind == ENVIRONMENT:
            require(actual["vnetConfiguration"] == body["properties"]["vnetConfiguration"], "environment subnet differs")
            observed[rid] = actual["vnetConfiguration"]
        elif kind == POSTGRES:
            wanted = body["properties"]
            require((actual["version"], actual["administratorLogin"], actual["storage"]["storageSizeGB"], doc["sku"]) ==
                    (wanted["version"], wanted["administratorLogin"], wanted["storage"]["storageSizeGB"], body["sku"]),
                    "mocked PostgreSQL server version, login, storage or SKU differs")
            # 0.17.0 reports Enabled even when main.bicep requests Disabled. Keep that difference visible.
            observed[rid] = {"version": actual["version"], "sku": doc["sku"], "storageGB": actual["storage"]["storageSizeGB"],
                             "requestedNetwork": wanted["network"], "returnedNetwork": actual["network"]}
        elif rid == s.keyring_account:
            require(actual["allowSharedKeyAccess"] is True and actual["publicNetworkAccess"] == "Disabled",
                    "key-ring storage account configuration differs")
            observed[rid] = {"allowSharedKeyAccess": True, "publicNetworkAccess": "Disabled"}
    return observed


def observe(client, s, principals, resources):
    docs = {rid: read_resource(client, rid, version) for rid, version, _ in resources}
    templates = {}
    revisions = {}
    for key, rid in s.apps.items():
        app = docs[rid]
        props = app["properties"]
        identities = {s.identity, s.worker_identity} if key == "worker" else {s.identity}
        require(set(app["identity"]["userAssignedIdentities"]) == identities and props["environmentId"] == s.environment
                and app["tags"] == s.tags, "application identity, environment or provenance differs: " + key)
        name = props["latestReadyRevisionName"]
        require(re.fullmatch(re.escape(s.prefix + "-" + key + "--") + r"[a-z0-9-]+", name)
                and name == props["latestRevisionName"], "unexpected latest revision: " + key)
        revision_id = rid + "/revisions/" + name
        version, body = next((v, b) for r, v, b in resources if r == rid)
        revision = read_resource(client, revision_id, version)["properties"]
        listed = client.get(url(rid + "/revisions", version))["value"]
        require([r["id"] for r in listed] == [revision_id] and revision["active"] is True
                and revision["trafficWeight"] == 100, "expected one configured active revision: " + key)
        require(revision["template"] == props["template"] == body["properties"]["template"],
                "revision template differs from the deployment: " + key)
        config = copy.deepcopy(props["configuration"])
        if "ingress" in config:
            config["ingress"].pop("fqdn", None)
        require(config == body["properties"]["configuration"], "application configuration differs: " + key)
        revisions[key] = revision_id
        templates[key] = revision["template"]
    images, provenance = topology(s, docs, templates)
    app = docs[s.ids[APP]]
    props = app["properties"]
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
    account = docs[s.ids[ACCOUNT]]["properties"]
    require(account["allowSharedKeyAccess"] is False and account["publicNetworkAccess"] == "Disabled" and
            account["allowBlobPublicAccess"] is False and docs[s.ids[CONTAINER]]["properties"]["publicAccess"] == "None",
            "private object settings differ")
    assignments = client.get(url(s.root + "/providers/" + ROLE, "2022-04-01"))["value"]
    role_ids = {rid for rid in docs if "/providers/" + ROLE + "/" in rid}
    require({r["id"].lower() for r in assignments} == {rid.lower() for rid in role_ids}, "unexpected role inventory")
    roles = []
    expected_roles = role_inventory(s, principals)
    for rid in sorted(role_ids):
        role = docs[rid]["properties"]
        scope = rid.rpartition("/providers/" + ROLE + "/")[0]
        same_id(role["scope"], scope)
        key = (scope, role["principalId"])
        require(key in expected_roles and role["principalType"] == "ServicePrincipal", "role principal differs")
        same_id(role["roleDefinitionId"], expected_roles.pop(key))
        roles.append({k: role[k] for k in ("scope", "roleDefinitionId", "principalId", "principalType")})
    require(not expected_roles, "missing scoped role assignment")
    return dict(revisionIds=revisions, revisionId=revisions["orders"], sourceCommitTag=app["tags"]["source-commit"],
                infrastructure=observe_infrastructure(s, docs, resources),
                roles=roles, images=images, resourceIds=sorted(docs), **provenance)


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
    foundation, infrastructure, pending, receipt["excludedResources"] = selected(s, projection.render(AZURE, s))
    resources = foundation.copy()
    # Only this newly created group ever enters cleanup; check the owner again before deletion.
    client.request("PUT", group, {"location": REGION, "tags": s.tags}, statuses=(201,))
    try:
        for rid, version, body in foundation:
            client.request("PUT", url(rid, version), body, statuses=(200, 201))
        docs = {rid: read_resource(client, rid, version) for rid, version, _ in foundation}
        services = infrastructure_requests(s, infrastructure, foundation, docs)
        resources.extend(services)
        for rid, version, body in services:
            client.request("PUT", url(rid, version), body, statuses=(200, 201, 202))
            docs[rid] = read_resource(client, rid, version)
        principals = [str(uuid.UUID(docs[rid]["properties"]["principalId"])) for rid in (s.identity, s.worker_identity)]
        require(principals[0] != principals[1], "worker and application identities coincide")
        client_id = str(uuid.UUID(docs[s.identity]["properties"]["clientId"]))
        workloads = projection.bind(pending, provider_values(s, resources, docs), s)
        resources.extend(workload_requests(s, principals, workloads))
        receipt["requestsSha256"] = hashlib.sha256(json.dumps(resources, sort_keys=True).encode()).hexdigest()
        observations = receipt["readbacks"] = []
        # Foundation readbacks bound the first deployment. Reapply the whole set on the second pass.
        for batch in (resources[len(foundation) + len(services):], resources):
            for rid, version, body in batch:
                client.request("PUT", url(rid, version), body, statuses=(200, 201, 202))
            observations.append(observe(client, s, principals, resources))
        require(observations[0] == observations[1], "reapplication did not converge")
        rid, version, body = resources[-1]
        bad = copy.deepcopy(body)
        bad["properties"]["template"]["scale"]["maxReplicas"] = 0
        _, error = client.request("PUT", url(rid, version), bad, statuses=(400,))
        require(json.loads(error)["error"]["code"] == "InvalidScaleRule", "wrong invalid deployment refusal")
        require(observe(client, s, principals, resources) == observations[0], "refusal changed the previously deployed state")
        client.request("PUT", url(rid, version), body)
        require(observe(client, s, principals, resources) == observations[0], "redeployment after refusal differs")
        receipt["recovery"] = "InvalidScaleRule; unchanged revision before and after reapply"
        receipt["blob"] = probe_blob(client, s, client_id)
    finally:
        owner = read_resource(client, s.root, ARM)
        require(owner["tags"].get("qualification") == s.run, "group ownership changed; teardown refused")
        # The storage child shares its store with the data plane. Explicitly delete it before its account.
        try:
            client.request("DELETE", url(s.ids[CONTAINER], "2023-05-01"), statuses=(200, 204, 404))
        finally:
            client.request("DELETE", group, statuses=(200, 202, 204))
        for _ in range(60):
            if client.request("GET", group, statuses=(200, 404))[0] == 404:
                break
            time.sleep(0.25)
        else:
            raise Failure("group deletion timed out")
        for rid, version, _ in resources:
            client.request("GET", url(rid, version), statuses=(404,))
        latest = (receipt.get("readbacks") or [{}])[-1]
        for key, revision_id in latest.get("revisionIds", {}).items():
            version = next(v for r, v, _ in resources if r == s.apps[key])
            client.request("GET", url(revision_id, version), statuses=(404,))
        for rid, facts in latest.get("infrastructure", {}).items():
            if isinstance(facts, dict) and "nic" in facts:
                version = next(v for r, v, _ in resources if r == rid)
                client.request("GET", url(facts["nic"], version), statuses=(404,))
        receipt["teardown"] = "group and selected resource GETs returned 404"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--subscription", required=True, choices=[SUB])
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--receipt", required=True, type=Path)
    args = parser.parse_args()
    run = uuid.uuid4().hex
    s = Scenario(manifest.read_json(args.manifest), run)
    if s.release == manifest.read_json(AZURE.parent / "release" / "release-manifest.example.json"):
        parser.error("the public example is an offline fixture; use measured local or released image inputs")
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
