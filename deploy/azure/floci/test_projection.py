"""Offline Bicep contract with synthetic provider outputs, without an emulator or registry."""
import copy
import unittest

import qualify


class ProjectionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        release = qualify.manifest.read_json(qualify.AZURE.parent / "release" / "release-manifest.example.json")
        s = cls.scenario = qualify.Scenario(release, "1234567890abcdef1234567890abcdef")
        cls.principals = ["00000000-0000-4000-8000-000000000017", "00000000-0000-4000-8000-000000000018"]
        foundation, infrastructure, pending, cls.excluded = qualify.selected(s, qualify.projection.render(qualify.AZURE, s))
        values = {s.identity: dict(principalId=cls.principals[0], clientId=s.target["organizationId"]),
                  s.worker_identity: dict(principalId=cls.principals[1], clientId=s.target["projectId"]),
                  s.environment: dict(defaultDomain="fixture.invalid"), s.ids[qualify.REGISTRY]: dict(loginServer=s.registry_server),
                  s.ids[qualify.VAULT]: dict(vaultUri="https://fixture.invalid/"),
                  s.network: dict(subnets=[dict(name=n, id=s.network + "/subnets/" + n) for n in ("apps", "database", "endpoints")]),
                  s.ids[qualify.ACCOUNT]: dict(primaryEndpoints={"blob": f"http://{s.account}.blob.core.windows.net/"})}
        cls.docs = {rid: {"properties": props} for rid, props in values.items()}
        cls.foundation = foundation + qualify.infrastructure_requests(s, infrastructure, foundation, cls.docs)
        cls.resources = qualify.projection.bind(pending, qualify.provider_values(s, cls.foundation, cls.docs), s)
        cls.templates = {key: next(r["properties"]["template"] for r in cls.resources if r["id"] == rid)
                         for key, rid in s.apps.items()}

    def test_main_renders_scoped_assignments_and_five_pinned_images(self):
        s = self.scenario
        resources = qualify.workload_requests(s, self.principals, self.resources)
        self.assertEqual(len(resources) + len(self.foundation), 32)
        self.assertIn(s.provider + "Microsoft.App/jobs/" + s.prefix + "-endpoint-release", self.excluded)
        images, facts = qualify.topology(s, self.docs, self.templates)
        self.assertEqual(images, {k: s.registry_server + "/" + v for k, v in s.images.items()})
        self.assertEqual(facts["compiler"], s.release["ferrule"]["build"])
        for rid, _, _ in resources + self.foundation:
            self.assertTrue(rid.startswith(s.provider))

    def test_wrong_principal_is_refused(self):
        resources = copy.deepcopy(self.resources)
        role = next(item for item in resources if item["type"] == qualify.ROLE)
        role["properties"]["principalId"] = qualify.DEFAULT_SUB
        with self.assertRaisesRegex(qualify.Failure, "unexpected role assignment"):
            qualify.workload_requests(self.scenario, self.principals, resources)

    def test_an_unpinned_worker_or_disconnected_service_is_refused(self):
        templates = copy.deepcopy(self.templates)
        worker = templates["worker"]["containers"][0]
        worker["image"] = "worker:latest"
        with self.assertRaisesRegex(qualify.Failure, "immutable image differs"):
            qualify.topology(self.scenario, self.docs, templates)
        templates = copy.deepcopy(self.templates)
        env = templates["orders"]["containers"][0]["env"]
        next(e for e in env if e["name"] == "BRAID_FERRULE_SERVICE_URL")["value"] = "https://absent.invalid:8443"
        with self.assertRaisesRegex(qualify.Failure, "Ferrule client differs"):
            qualify.topology(self.scenario, self.docs, templates)


if __name__ == "__main__":
    unittest.main()
