"""Offline contract: render product Bicep with the public example; no emulator or registry."""
import copy
import unittest

import qualify


class ProjectionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        release = qualify.manifest.read_json(qualify.AZURE.parent / "release" / "release-manifest.example.json")
        cls.scenario = qualify.Scenario(release, "1234567890abcdef1234567890abcdef")
        cls.principal = "00000000-0000-4000-8000-000000000017"
        cls.resources = qualify.render(cls.scenario, cls.principal)

    def test_product_modules_render_expected_roles_and_pinned_endpoint(self):
        resources, excluded = qualify.selected(self.scenario, self.principal, self.resources)
        self.assertEqual(len(resources), 8)
        self.assertIn(self.scenario.provider + "Microsoft.App/jobs/" + self.scenario.prefix + "-endpoint-release", excluded)
        template = resources[-1][2]["properties"]["template"]
        facts = qualify.verify_template(template, self.scenario)
        self.assertEqual(facts["compiler"], self.scenario.release["ferrule"]["build"])

    def test_wrong_principal_is_refused(self):
        resources = copy.deepcopy(self.resources)
        role = next(item for item in resources if item["type"] == qualify.ROLE)
        role["properties"]["principalId"] = qualify.DEFAULT_SUB
        with self.assertRaisesRegex(qualify.Failure, "unexpected role assignment"):
            qualify.selected(self.scenario, self.principal, resources)


if __name__ == "__main__":
    unittest.main()
