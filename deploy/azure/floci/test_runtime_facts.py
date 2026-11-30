"""Synthetic cgroup controls for a live readback on the eventual Linux runner."""

import json
import subprocess
import unittest
from unittest.mock import patch

import runtime_facts as runtime


class RuntimeFactsTests(unittest.TestCase):
    def test_v2_reads_the_process_group_instead_of_the_mount_root(self):
        files = {"/proc/1/cgroup": "0::/runner/floci\n",
                 "/proc/1/mountinfo": "1 2 0:3 /runner /sys/fs/cgroup ro - cgroup2 cgroup rw",
                 "/sys/fs/cgroup/floci/cpu.max": "50000 100000", "/sys/fs/cgroup/floci/memory.max": "67108864"}
        controls = runtime.read_controls(lambda *paths: "\n".join(files[p] for p in paths))
        host = {"NanoCpus": 500000000, "CpuQuota": 0, "CpuPeriod": 0, "Memory": 67108864}
        spec = {"deploy": {"resources": {"limits": {"cpus": "0.5", "memory": "67108864"}}}}
        self.assertEqual([], runtime.compare_limits(spec, host, controls))
        self.assertEqual(2, len(runtime.compare_limits(spec, host | {"NanoCpus": 0, "Memory": 0}, controls)))
        self.assertEqual(2, len(runtime.compare_limits(spec, host, {})))
        self.assertEqual(2, len(runtime.compare_limits(spec, host, {"cpu": {"quotaUs": None}, "memory": {"bytes": None}})))

    def test_v1_distinguishes_no_cap_from_unavailable(self):
        unlimited = str((2**63 - 1) // runtime.PAGESIZE * runtime.PAGESIZE)
        files = {"/proc/1/cgroup": "2:cpu,cpuacct:/owned\n3:memory:/owned\n",
                 "/proc/1/mountinfo": "1 0 0:2 /owned /cpu ro - cgroup cgroup rw,cpu,cpuacct\n"
                                      "2 0 0:3 /owned /memory ro - cgroup cgroup rw,memory",
                 "/cpu/cpu.cfs_quota_us": "-1", "/cpu/cpu.cfs_period_us": "100000",
                 "/memory/memory.limit_in_bytes": unlimited}
        def read(*paths):
            if paths[0] not in files:
                raise subprocess.CalledProcessError(1, "cat")
            return "\n".join(files[p] for p in paths)
        observed = runtime.read_controls(read)
        self.assertIsNone(observed["cpu"]["quotaUs"])
        self.assertIsNone(observed["memory"]["bytes"])
        del files["/memory/memory.limit_in_bytes"]
        self.assertNotIn("memory", runtime.read_controls(read))

    def test_wrong_running_platform_or_config_is_refused_before_reporting_limits(self):
        doc = {"Image": runtime.AMD64_CONFIG, "State": {"Running": True},
               "Config": {"Image": "floci@sha256:abc", "Labels": {"com.docker.compose.project": "test",
                                                                  "com.docker.compose.service": "floci"}}}
        config = {"name": "test", "services": {"floci": {"platform": "linux/amd64", "image": doc["Config"]["Image"]}}}
        for image in ({"Id": runtime.AMD64_CONFIG, "Os": "linux", "Architecture": "arm64"},
                      {"Id": "another", "Os": "linux", "Architecture": "amd64"}):
            with patch.object(runtime.subprocess, "check_output", side_effect=[json.dumps([doc]), json.dumps([image])]):
                with self.assertRaisesRegex(ValueError, "running Floci"):
                    runtime.observe(config, "ab" * 32)

    def test_receipt_belongs_to_the_loopback_container_and_uses_its_cgroup(self):
        ref, cid = "floci@sha256:" + "a" * 64, "bc" * 32
        host = {"NanoCpus": 0, "CpuQuota": 0, "CpuPeriod": 0, "CpusetCpus": "", "Memory": 0}
        doc = {"Id": cid, "Image": runtime.AMD64_CONFIG, "State": {"Running": True}, "Mounts": [],
               "Config": {"Image": ref, "Labels": {"com.docker.compose.project": "owned", "com.docker.compose.service": "floci"},
                          "Env": ["FLOCI_AZ_SERVICES_ACR_MOCKED=true", "FLOCI_AZ_SERVICES_CONTAINER_APPS_MOCKED=true",
                                  "FLOCI_AZ_SERVICES_POSTGRES_MOCKED=true", "FLOCI_AZ_STORAGE_MODE=memory",
                                  "FLOCI_AZ_SUBSCRIPTIONS_0__ID=" + runtime.SUB, "FLOCI_AZ_PARITY_OVERRIDES_STRICT_SUBSCRIPTIONS=true"]},
               "HostConfig": host, "NetworkSettings": {"Ports": {"4577/tcp": [{"HostIp": "127.0.0.1", "HostPort": "14577"}]}}}
        config = {"name": "owned", "services": {"floci": {"platform": "linux/amd64", "image": ref}}}
        image = {"Id": runtime.AMD64_CONFIG, "Os": "linux", "Architecture": "amd64"}
        files = {"/proc/1/cgroup": "0::/\n", "/proc/1/mountinfo": "1 0 0:1 / /cg ro - cgroup2 cgroup rw",
                 "/cg/cpu.max": "max 100000", "/cg/memory.max": "max"}

        def inspect(cmd, **kwargs):
            if cmd[1] == "container":
                return json.dumps([doc])
            if cmd[1] == "image":
                return json.dumps([image])
            self.assertEqual(cmd[:4], ["docker", "exec", cid, "cat"])
            return files[cmd[4]]

        with patch.object(runtime.subprocess, "check_output", side_effect=inspect):
            facts = runtime.observe(config, cid)
            self.assertEqual(facts["container"], cid)
            self.assertEqual(facts["differences"], [])
            self.assertIsNone(facts["cgroup"]["cpu"]["quotaUs"])
            self.assertIsNone(facts["cgroup"]["memory"]["bytes"])
            doc["NetworkSettings"]["Ports"]["4577/tcp"][0]["HostPort"] = "14578"
            with self.assertRaisesRegex(ValueError, "loopback listener"):
                runtime.observe(config, cid)


if __name__ == "__main__":
    unittest.main()
