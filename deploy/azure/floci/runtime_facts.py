"""Read back the running Floci container. Input is the resolved Compose JSON on stdin."""

import argparse
from decimal import Decimal
import json
from mmap import PAGESIZE
from pathlib import PurePosixPath
import re
import subprocess
import sys

from qualify import PORT, SUB


# linux/amd64 leaf sha256:a076d3522181f14d9d8a44e1d9c1af66be5c0ddd6682f45076380adf374419bc
# in the pinned 0.17.0 index. Its config, not the index itself, is the running Image ID.
AMD64_CONFIG = "sha256:d80ab051a2fc4524f14932d00b6f4a6af0eb5c35dd517e12d96e7c12014a5c79"


def cgroup_files(membership, mounts, controller):
    """Locate PID 1's cgroup, including v1 daemons with a host cgroup namespace."""
    groups = {}
    for line in membership.splitlines():
        _, controllers, path = line.split(":", 2)
        for name in controllers.split(","):
            groups[name] = PurePosixPath(path)
    legacy = controller in groups
    group = groups.get(controller if legacy else "")
    if group is None or ".." in group.parts:
        return None
    for line in mounts.splitlines():
        mount, fs = line.split(" - ", 1)
        kind, _, options = fs.split()[:3]
        if legacy:
            if kind != "cgroup" or controller not in options.split(","):
                continue
        elif kind != "cgroup2":
            continue
        root, where = map(PurePosixPath, mount.split()[3:5])
        if group.is_relative_to(root):
            base = where / group.relative_to(root)
            if controller == "memory":
                names = ["memory.limit_in_bytes" if legacy else "memory.max"]
            else:
                names = ["cpu.cfs_quota_us", "cpu.cfs_period_us"] if legacy else ["cpu.max"]
            return legacy, [str(base / name) for name in names]
    return None


def read_controls(read):
    try:
        membership, mounts = read("/proc/1/cgroup"), read("/proc/1/mountinfo")
    except subprocess.CalledProcessError:
        return {}
    controls = {}
    for controller in ("cpu", "memory"):
        files = cgroup_files(membership, mounts, controller)
        if not files:
            continue
        legacy, paths = files
        try:
            values = read(*paths).split()
        except subprocess.CalledProcessError:
            continue  # Controller absent or not readable. Never report it as unlimited.
        if controller == "cpu":
            quota, period = values
            controls["cpu"] = {"version": 1 if legacy else 2, "periodUs": int(period),
                               "quotaUs": None if quota in ("max", "-1") else int(quota)}
        else:
            value, = values
            # v1's unlimited sentinel is LONG_MAX rounded down to a kernel page.
            unlimited = value == "max" or (legacy and int(value) == (2**63 - 1) // PAGESIZE * PAGESIZE)
            controls["memory"] = {"version": 1 if legacy else 2, "raw": value, "bytes": None if unlimited else int(value)}
    return controls


def compare_limits(service, host, cgroup):
    limits = service.get("deploy", {}).get("resources", {}).get("limits", {})
    cpus = Decimal(str(limits.get("cpus") or service.get("cpus") or 0))
    memory = int(limits.get("memory") or service.get("mem_limit") or 0)
    issues = []
    nano, quota, period = host["NanoCpus"], host["CpuQuota"], host["CpuPeriod"]
    if cpus and nano != int(cpus * 10**9):
        issues.append("Compose CPU limit differs from Docker")
    for field, actual in (("cpu_quota", quota), ("cpu_period", period)):
        if service.get(field) and int(service[field]) != actual:
            issues.append(f"Compose {field} differs from Docker")
    if memory and host["Memory"] != memory:
        issues.append("Compose memory limit differs from Docker")
    if nano or quota > 0:
        period = period or 100000  # Docker's CFS period when --cpus is used
        quota = (nano * period) // 10**9 if nano else quota
        cpu = cgroup.get("cpu", {})
        if (cpu.get("quotaUs"), cpu.get("periodUs")) != (quota, period):
            issues.append("Docker CPU quota and period were not confirmed by the cgroup")
    if host["Memory"] and cgroup.get("memory", {}).get("bytes") != host["Memory"] // PAGESIZE * PAGESIZE:
        issues.append("Docker memory limit was not confirmed by the cgroup")
    return issues


def observe(config, container):
    def docker(*args):
        return subprocess.check_output(["docker", *args], text=True, timeout=20)

    service = config["services"]["floci"]
    doc, = json.loads(docker("container", "inspect", container))
    labels = doc["Config"]["Labels"]
    image, = json.loads(docker("image", "inspect", doc["Image"]))
    if (labels["com.docker.compose.project"] != config["name"] or labels["com.docker.compose.service"] != "floci"
            or not doc["State"]["Running"] or image["Id"] != doc["Image"] or image["Id"] != AMD64_CONFIG
            or doc["Config"]["Image"].split("@")[-1] != service["image"].split("@")[-1]
            or service["platform"] != "linux/amd64" or (image["Os"], image["Architecture"]) != ("linux", "amd64")):
        raise ValueError("running Floci container, image or platform differs from the pinned service")

    ports = {name: bindings for name, bindings in doc["NetworkSettings"]["Ports"].items() if bindings}
    if ports != {"4577/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(PORT)}]}:
        raise ValueError("the run-owned container does not own exactly the harness loopback listener")
    required = {"FLOCI_AZ_SUBSCRIPTIONS_0__ID": SUB, "FLOCI_AZ_STORAGE_MODE": "memory",
                "FLOCI_AZ_PARITY_OVERRIDES_STRICT_SUBSCRIPTIONS": "true"}
    for name in ("ACR", "CONTAINER_APPS", "POSTGRES"):
        required[f"FLOCI_AZ_SERVICES_{name}_MOCKED"] = "true"
    env = dict(v.split("=", 1) for v in doc["Config"]["Env"] if "=" in v)
    if any(env.get(key) != value for key, value in required.items()):
        raise ValueError("running Floci subscription, storage mode or mocks differ")
    if any("docker.sock" in m[key] for m in doc["Mounts"] for key in ("Source", "Destination")):
        raise ValueError("Floci has a Docker socket mount")

    def read(*paths):
        return docker("exec", container, "cat", *paths)

    host = {k: doc["HostConfig"][k] for k in ("NanoCpus", "CpuQuota", "CpuPeriod", "CpusetCpus", "Memory")}
    controls = read_controls(read)
    return {"container": doc["Id"], "image": service["image"], "imageConfig": image["Id"], "platform": "linux/amd64",
            "publishedPorts": ports, "settings": required, "docker": host, "cgroup": controls,
            "differences": compare_limits(service, host, controls)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--container", required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{12,64}", args.container):
        parser.error("expected exactly one container ID from this Compose project")
    facts = observe(json.load(sys.stdin), args.container)
    print(json.dumps(facts, indent=2))
    sys.exit(bool(facts["differences"]))
