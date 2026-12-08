"""Evaluate product ARM expressions with Bicep, including provider values read from Floci."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def snapshot(root, template, params, scenario):
    path = root / "qualification.bicepparam"
    (root / "inputs.json").write_text(json.dumps(params), encoding="utf-8")
    lines = [f"using './{template}'"]
    if params:
        lines.append("var inputs = loadJsonContent('./inputs.json')")
        lines.extend(f"param {name} = inputs.{name}" for name in params)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    subprocess.run([os.environ.get("BICEP_CLI", "bicep"), "snapshot", str(path), "--mode", "overwrite",
                    "--resource-group", scenario.group, "--location", scenario.location,
                    "--subscription-id", scenario.subscription, "--tenant-id", scenario.tenant], check=True)
    result = json.loads(path.with_suffix(".snapshot.json").read_bytes())
    if result["diagnostics"]:
        raise ValueError("Bicep could not evaluate the qualification snapshot")
    return result


def render(azure, scenario):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        shutil.copytree(azure / "modules", root / "modules")
        for filename in ("main.bicep", "provision-database.sh"):
            shutil.copyfile(azure / filename, root / filename)
        return snapshot(root, "main.bicep", scenario.parameters(), scenario)["predictedResources"]


def bind(resources, references, scenario, storage_suffix=None):
    # A snapshot of main.bicep contains reference(...).principalId, nested
    # format(), guid(), etc. Substitute only the exact provider reads observed
    # in our group, then let Bicep's ARM evaluator resolve those expressions.
    encoded = json.dumps(resources)
    variables = {}
    if storage_suffix is not None:
        variables.update(storageSuffix=storage_suffix, databasePassword=scenario.database_password)
        encoded = encoded.replace("environment().suffixes.storage", "variables('storageSuffix')")
        encoded = encoded.replace("parameters('postgresAdministratorPassword')", "variables('databasePassword')")
    for index, ((rid, version), properties) in enumerate(references.items()):
        name = f"provider{index}"
        variables[name] = properties
        encoded = encoded.replace(f"reference('{rid}', '{version}')", f"variables('{name}')")
    if "reference(" in encoded:
        raise ValueError("unobserved provider reference in the application topology")
    template = {
        "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
        "contentVersion": "1.0.0.0", "variables": variables, "resources": [],
        "outputs": {"requests": {"type": "array", "value": json.loads(encoded)}},
    }
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "requests.json").write_text(json.dumps(template), encoding="utf-8")
        result = snapshot(root, "requests.json", {}, scenario)["outputs"]["requests"]
    if not isinstance(result, list) or len(result) != len(resources) or '"[' in json.dumps(result):
        raise ValueError("unresolved expression in the projected requests")
    return result
