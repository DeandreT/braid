"""Check PostgreSQL bootstrap order and the allowlist update offline with the Bicep CLI."""
import json
import os
from pathlib import Path
import subprocess
import tempfile


AZURE = Path(__file__).resolve().parents[1]
BICEP = os.environ.get("BICEP_CLI", "bicep")
SUBSCRIPTION = "00000000-0000-4000-8000-000000000001"
SERVER = "Microsoft.DBforPostgreSQL/flexibleServers"
CONFIGURATION = f"{SERVER}/configurations"


def check_order():
    template = json.loads(subprocess.check_output(
        [BICEP, "build", str(AZURE / "main.bicep"), "--no-restore", "--stdout"]))
    deployments = {resource["name"]: resource for resource in template["resources"]
                   if resource["type"] == "Microsoft.Resources/deployments"}
    assert template["parameters"]["deployApplication"]["defaultValue"] is False
    assert "[resourceId('Microsoft.Resources/deployments', 'postgres')]" in deployments["application"]["dependsOn"]

    postgres_resources = deployments["postgres"]["properties"]["template"]["resources"]
    assert {resource["type"] for resource in postgres_resources} == {SERVER, "Microsoft.Resources/deployments"}
    update, = (resource for resource in postgres_resources if resource["type"] == "Microsoft.Resources/deployments")
    assert update["dependsOn"] == [f"[resourceId('{SERVER}', parameters('name'))]"]
    properties = update["properties"]
    assert properties["mode"] == "Incremental"
    read = properties["parameters"]["currentExtensions"]["value"]
    assert f"reference(resourceId('{CONFIGURATION}', parameters('name'), 'azure.extensions'), '2024-08-01')" in read
    assert "fail(" in read
    configuration, = properties["template"]["resources"]
    assert configuration["type"] == CONFIGURATION


def snapshot_update(root, current):
    # Snapshot cannot read real server state. Supply the value ARM would have read
    # to the same nested module that determines whether and what to write.
    module = os.path.relpath(AZURE / "modules" / "postgres-search-extension.bicep", root)
    file = root / "postgres-search-extension.bicepparam"
    file.write_text(f"using '{module}'\nparam serverName = 'demo-pg'\n"
                    f"param currentExtensions = '{current}'\n", encoding="utf-8")
    subprocess.run([BICEP, "snapshot", str(file), "--mode", "overwrite", "--location", "eastus2",
                    "--resource-group", "demo", "--subscription-id", SUBSCRIPTION], check=True)
    return json.loads(file.with_suffix(".snapshot.json").read_text())["predictedResources"]


def check_update(root, current, expected):
    resources = snapshot_update(root, current)
    if expected is None:
        assert resources == [], resources
        return

    configuration, = resources
    assert configuration["type"] == CONFIGURATION
    assert configuration["id"].endswith(f"/{SERVER}/demo-pg/configurations/azure.extensions")
    assert configuration["properties"] == {"source": "user-override", "value": expected}


if __name__ == "__main__":
    check_order()
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        check_update(root, "", "pg_trgm")
        check_update(root, "PGCRYPTO, uuid-ossp", "PGCRYPTO, uuid-ossp,pg_trgm")
        check_update(root, "pg_trgm", None)
        check_update(root, "PGCRYPTO, uuid-ossp,pg_trgm", None)
        check_update(root, "PGCRYPTO, PG_TRGM", None)
    print("PostgreSQL bootstrap order, existing extension preservation and repeat deployment verified offline.")
