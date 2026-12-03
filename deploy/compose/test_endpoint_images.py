"""Offline controls for the same image measurement functions the hosted stages use."""

import copy
import importlib.util
import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("endpoint_images", Path(__file__).with_name("endpoint-images.py"))
images = importlib.util.module_from_spec(spec)
spec.loader.exec_module(images)


class ImagesTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.release = images.manifest.read_json(Path(images.manifest.__file__).with_name("release-manifest.example.json"))
        self.roles = list(self.release["images"])
        self.docs = {}
        for i, role in enumerate(self.roles):
            self.docs[role] = {"Id": "sha256:" + f"{i + 1:064x}", "Os": "linux", "Architecture": "amd64",
                               "Config": {"Labels": {"org.opencontainers.image.revision": self.release["sourceCommit"]}},
                               "Descriptor": {"mediaType": "application/vnd.oci.image.manifest.v1+json",
                                              "digest": self.release["images"][role].split("@")[1]}}

    def prepare(self, local=False):
        refs = {role: role + ":mutable" if local else self.release["images"][role] for role in self.roles}
        by_ref = {ref: self.docs[role] for role, ref in refs.items()}
        with patch.object(images.subprocess, "check_output", side_effect=lambda cmd: json.dumps([by_ref[cmd[-1]]])):
            return images.prepare([f"{k}={v}" for k, v in refs.items()], self.work, None if local else self.release)

    def test_published_and_local_inputs_keep_distinct_config_and_oci_identities(self):
        for local in (True, False):
            inputs = self.prepare(local)
            for role, value in inputs["images"].items():
                self.assertEqual(value["reference"].split("@")[1], self.docs[role]["Descriptor"]["digest"])
                self.assertEqual(value["config"], self.docs[role]["Id"])
                self.assertEqual(value["imageId"], self.docs[role]["Id"])
                self.assertEqual(value["runAs"], value["config"] if local else self.release["images"][role])
        self.assertEqual(list(self.work.iterdir()), [])

    def test_containerd_store_uses_the_descriptor_as_its_image_id_not_its_config(self):
        for doc in self.docs.values():
            descriptor = doc["Descriptor"]
            descriptor["annotations"] = {"config.digest": doc["Id"]}
            doc["Id"] = descriptor["digest"]
        for local in (True, False):
            inputs = self.prepare(local)
            for role, value in inputs["images"].items():
                self.assertEqual(value["imageId"], self.docs[role]["Descriptor"]["digest"])
                self.assertEqual(value["config"], self.docs[role]["Descriptor"]["annotations"]["config.digest"])
                self.assertEqual(value["runAs"], value["imageId"] if local else self.release["images"][role])
        doc = self.docs["server"]
        metadata = {"containerimage.digest": doc["Id"],
                    "containerimage.config.digest": doc["Descriptor"]["annotations"]["config.digest"]}
        self.assertEqual(doc["Id"], images.local_digest(doc, metadata))
        with self.assertRaisesRegex(ValueError, "differs from this build"):
            images.local_digest(doc, metadata | {"containerimage.config.digest": doc["Id"]})
        doc["Descriptor"]["annotations"]["config.digest"] = doc["Id"]
        with self.assertRaisesRegex(ValueError, "invalid image config"):
            self.prepare(True)

    def test_registry_descriptors_bind_oci_identity_without_a_buildkit_config_annotation(self):
        for doc in self.docs.values():
            doc["Id"] = doc["Descriptor"]["digest"]
        for local in (True, False):
            inputs = self.prepare(local)
            for role, value in inputs["images"].items():
                self.assertIsNone(value["config"])
                self.assertEqual(value["imageId"], self.docs[role]["Id"])
                self.assertEqual(value["runAs"], value["imageId"] if local else self.release["images"][role])

        doc = self.docs["server"]
        digest = doc["Id"]
        self.assertEqual(images.local_digest(doc, {"containerimage.digest": digest}), digest)
        wrong_digest = "sha256:" + "e" * 64
        with self.assertRaisesRegex(ValueError, "OCI digest differs from this build"):
            images.local_digest(doc, {"containerimage.digest": wrong_digest})
        with self.assertRaisesRegex(ValueError, "requested digest differs"):
            images.local_digest(doc, None, wrong_digest)

    def test_each_role_requires_its_source_label_including_for_manifest_backed_inputs(self):
        for role in self.roles:
            for bad in (None, "", "a" * 40):
                labels = self.docs[role]["Config"]["Labels"]
                if bad is None:
                    labels.clear()
                else:
                    labels["org.opencontainers.image.revision"] = bad
                for local in (False, True):
                    with self.subTest(role=role, label=bad, local=local), self.assertRaisesRegex(ValueError, "source revision"):
                        self.prepare(local)
                labels["org.opencontainers.image.revision"] = self.release["sourceCommit"]

    def test_platform_mismatch_is_refused(self):
        self.docs["edge"]["Architecture"] = "arm64"
        with self.assertRaisesRegex(ValueError, "linux/amd64"):
            self.prepare(True)

    def test_digest_reference_needs_its_manifest_descriptor_or_pulled_index(self):
        doc = self.docs["ferruleService"]
        doc["Descriptor"]["digest"] = "sha256:" + "f" * 64
        with self.assertRaisesRegex(ValueError, "requested digest differs"):
            self.prepare()
        ref = self.release["images"]["ferruleService"]
        doc["RepoDigests"] = [ref]
        self.assertEqual(ref, self.prepare()["images"]["ferruleService"]["runAs"])

    def test_only_matching_buildkit_metadata_or_unambiguous_repo_digests_identify_classic_images(self):
        doc = copy.deepcopy(self.docs["server"])
        digest = doc.pop("Descriptor")["digest"]
        metadata = {"containerimage.config.digest": doc["Id"], "containerimage.digest": digest}
        self.assertEqual(digest, images.local_digest(doc, metadata))
        doc["RepoDigests"] = ["first@" + digest, "second@" + digest]
        self.assertEqual(digest, images.local_digest(doc, None))
        with self.assertRaisesRegex(ValueError, "differs"):
            images.local_digest(doc, metadata | {"containerimage.config.digest": "sha256:" + "f" * 64})
        doc["RepoDigests"].append("third@sha256:" + "f" * 64)
        with self.assertRaisesRegex(ValueError, "no unambiguous OCI digest"):
            images.local_digest(doc, None)
        with self.assertRaisesRegex(ValueError, "not a config ID"):
            images.local_digest(doc, metadata | {"containerimage.digest": doc["Id"]})

    def test_each_stage_checks_each_running_image_id_including_every_ferrule_replica(self):
        for doc in self.docs.values():
            doc["Descriptor"]["annotations"] = {"config.digest": doc["Id"]}
            doc["Id"] = doc["Descriptor"]["digest"]
        inputs = self.prepare(True)
        ferrule = inputs["images"]["ferruleService"]["imageId"]
        for phase in ("browser-start", "browser-finish", "endpoint-start", "endpoint-replacement"):
            bindings, containers = [], {}
            for role in self.roles + ["ferruleService"]:
                if role == "mappingEndpoint" and phase.startswith("browser"):
                    continue
                cid = f"{len(bindings):064x}"
                value = inputs["images"][role]
                bindings.append(role + "=" + cid)
                containers[cid] = [value["runAs"], value["imageId"], "true"]
            def inspect(cmd, **kwargs):
                return " ".join(containers[cmd[-1]])
            with patch.object(images.subprocess, "check_output", side_effect=inspect), redirect_stdout(io.StringIO()):
                images.check_running(inputs, bindings, phase, ferrule)
                for cid, fields in containers.items():
                    original = fields[1]
                    fields[1] = "sha256:" + "f" * 64
                    with self.subTest(phase=phase, cid=cid), self.assertRaisesRegex(ValueError, "original image"):
                        images.check_running(inputs, bindings, phase, ferrule)
                    fields[1] = original
                with self.assertRaisesRegex(ValueError, "probes used a different image"):
                    images.check_running(inputs, bindings, phase, inputs["images"]["ferruleService"]["config"])
                with self.assertRaisesRegex(ValueError, "missing running role"):
                    images.check_running(inputs, bindings[1:], phase, ferrule)

    def test_identity_mismatches_never_create_a_measurement(self):
        pins = self.release["ferrule"]
        compiler = {"schema": "braid.compiler-image-identity.v1", **{k: pins[k] for k in ("native", "toolchain", "build")}}
        runtime = {"schema": "braid.compiled-runtime-image-identity.v1", "native": pins["native"], "runtime": pins["runtime"]}
        (self.work / "compiler-identity.json").write_text(json.dumps(compiler))
        report = self.work / "runtime.json"
        candidate = self.work / "pending.json"
        inputs = self.prepare()
        for changed in ({"native": "sha256:" + "e" * 64}, {"runtime": "sha256:" + "e" * 64}):
            report.write_text(json.dumps(runtime | changed))
            with self.assertRaises(ValueError):
                images.record_measurement(inputs, self.work, report, candidate)
            self.assertFalse(candidate.exists())
        report.write_text(json.dumps(runtime))
        with redirect_stdout(io.StringIO()):
            images.record_measurement(self.prepare(True), self.work, report, candidate)
        self.assertEqual(images.manifest.read_json(candidate)["ferrule"], pins)
        with self.assertRaises(FileExistsError):
            images.record_measurement(self.prepare(True), self.work, report, candidate)


if __name__ == "__main__":
    unittest.main()
