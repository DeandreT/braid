"""Bind the five running packaged images to immutable inputs for the Floci projection."""

import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "release"))
import manifest


def local_digest(image, metadata, requested=None):
    """Docker config IDs identify containers, but only a manifest or index names OCI contents."""
    descriptor = image.get("Descriptor") or {}
    if metadata and metadata.get("containerimage.config.digest", image["Id"]) != image["Id"]:
        raise ValueError("image config differs from this build's export")
    digests = {ref.rpartition("@")[2] for ref in image.get("RepoDigests") or []}
    has_descriptor = descriptor.get("mediaType") in (
        "application/vnd.oci.image.manifest.v1+json", "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json", "application/vnd.docker.distribution.manifest.list.v2+json",
    )
    if requested is not None:
        # A client can pin a multi-platform index while Docker inspects its
        # platform manifest. Either the descriptor or a Docker RepoDigest must
        # independently corroborate the digest in the input reference.
        if requested not in digests and not (has_descriptor and descriptor["digest"] == requested):
            raise ValueError("requested digest differs from the inspected image's OCI identities")
        digest = requested
    elif has_descriptor:
        digest = descriptor["digest"]
    elif metadata is not None and metadata.get("containerimage.config.digest") == image["Id"]:
        digest = metadata["containerimage.digest"]
    else:
        # A classic image store can still have the original manifest digest of a pulled image.
        if len(digests) != 1:
            raise ValueError("no unambiguous OCI digest bound to this running image; supply a measured digest reference")
        digest, = digests
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest) or digest == image["Id"]:
        raise ValueError("expected an OCI manifest or index digest, not a config ID")
    return digest


def prepare(bindings, work, expected):
    images, commits = {}, set()
    if expected is not None:
        manifest.validate(expected)
        if "ferrule" not in expected:
            raise ValueError("missing Ferrule measurements in the input manifest")
    for binding in bindings:
        role, _, selected = binding.partition("=")
        if role not in manifest.IMAGE_FLAGS or role in images or not selected:
            raise ValueError("expected one image input for each role")
        image, = json.loads(subprocess.check_output(["docker", "image", "inspect", "--", selected]))
        config = image["Id"]
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", config) or (image["Os"], image["Architecture"]) != ("linux", "amd64"):
            raise ValueError(f"{role}: expected a linux/amd64 image config")
        revision = (image["Config"].get("Labels") or {}).get("org.opencontainers.image.revision")
        if not revision or not re.fullmatch(r"[0-9a-f]{40}", revision):
            raise ValueError(f"{role}: missing product source revision")
        commits.add(revision)
        metadata = work / (hashlib.sha256(selected.encode()).hexdigest() + ".build.json")
        digest = local_digest(image, manifest.read_json(metadata) if metadata.is_file() else None,
                              selected.rpartition("@")[2] if "@" in selected else None)
        if expected is not None:
            ref = expected["images"][role]
            if selected != ref or revision != expected["sourceCommit"]:
                raise ValueError(f"{role}: reference or source revision differs from manifest")
        else:
            ref = f"qualification.invalid/braid/{manifest.IMAGE_FLAGS[role]}@{digest}"
        images[role] = {"config": config, "runAs": ref if expected is not None else config, "reference": ref}
    if images.keys() != manifest.IMAGE_FLAGS.keys() or len(commits) != 1:
        raise ValueError("expected all five application roles from one source revision")
    return {"sourceCommit": commits.pop(), "images": images, "ferrule": expected["ferrule"] if expected else None}


def check_running(inputs, bindings, phase, ferrule_config):
    if inputs["images"]["ferruleService"]["config"] != ferrule_config:
        raise ValueError("Ferrule identity probes used a different image config")
    roles = set(manifest.IMAGE_FLAGS)
    if phase.startswith("browser-"):
        roles.remove("mappingEndpoint")
    seen = set()
    for binding in bindings:
        role, _, container = binding.partition("=")
        if role not in roles or not re.fullmatch(r"[0-9a-f]{12,64}", container):
            raise ValueError("invalid running container binding")
        value = inputs["images"][role]
        selected, config, running = subprocess.check_output([
            "docker", "container", "inspect", "--format", "{{.Config.Image}} {{.Image}} {{.State.Running}}", container,
        ], text=True).split()
        if (selected, config, running) != (value["runAs"], value["config"], "true"):
            raise ValueError(f"{phase}: {role} differs from its original image or is not running")
        seen.add(role)
        print(f"ok - {phase} {role} container={container} config={config} manifest={value['reference']}")
    if seen != roles:
        raise ValueError(f"{phase}: missing running role")


def record_measurement(inputs, work, runtime_identity, candidate):
    pins = manifest.collect_pins(work / "compiler-identity.json", runtime_identity)
    if inputs["ferrule"] is not None and inputs["ferrule"] != pins:
        raise ValueError("compiler or runtime measurements differ from the input manifest")
    measured = dict(schemaVersion=1, version="v0.0.0", sourceCommit=inputs["sourceCommit"], platform="linux/amd64",
                    images={role: image["reference"] for role, image in inputs["images"].items()}, ferrule=pins)
    manifest.validate(measured)
    if candidate:
        write_new(candidate, measured)
    print(f"ok - measured source={inputs['sourceCommit']} ferrule={json.dumps(pins, sort_keys=True)}")


def write_new(path, value):
    with path.open("x", encoding="utf-8") as output:
        json.dump(value, output, indent=2)
        output.write("\n")


def publish(staged, destination):
    """Atomically consume the completed private file; never overwrite a racing destination."""
    if os.name == "nt":  # Windows rename refuses an existing destination.
        os.rename(staged, destination)
        return
    # os.rename replaces an existing destination on Linux. Use the kernel's
    # NOREPLACE operation; a filesystem that cannot provide it must refuse.
    libc = ctypes.CDLL(None, use_errno=True)
    at_fdcwd, rename_noreplace = -100, 1
    if libc.renameat2(at_fdcwd, os.fsencode(staged), at_fdcwd, os.fsencode(destination), rename_noreplace) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), destination)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    start = commands.add_parser("prepare")
    start.add_argument("--manifest", type=Path)
    start.add_argument("--image", action="append", required=True)
    finish = commands.add_parser("publish")
    finish.add_argument("staged", type=Path)
    finish.add_argument("destination", type=Path)
    verify = commands.add_parser("check")
    verify.add_argument("--phase", required=True, choices=["browser-start", "browser-finish", "endpoint-start", "endpoint-replacement"])
    verify.add_argument("--container", action="append", required=True)
    verify.add_argument("--runtime-identity", type=Path)
    verify.add_argument("--local-manifest", type=Path)
    for command in (start, verify):
        command.add_argument("--work", required=True, type=Path)
    args = parser.parse_args()
    if args.action == "publish":
        publish(args.staged, args.destination)
        return
    path = args.work / "endpoint-image-inputs.json"
    if args.action == "prepare":
        write_new(path, prepare(args.image, args.work, manifest.read_json(args.manifest) if args.manifest else None))
    else:
        inputs = manifest.read_json(path)
        check_running(inputs, args.container, args.phase, os.environ["BRAID_ACCEPTANCE_FERRULE_CONFIG"])
        if args.phase == "endpoint-start":
            if not args.runtime_identity or (inputs["ferrule"] is None) != bool(args.local_manifest):
                raise ValueError("expected matching Ferrule reports and manifest mode for the endpoint measurement")
            record_measurement(inputs, args.work, args.runtime_identity, args.local_manifest)


if __name__ == "__main__":
    main()
