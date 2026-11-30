import { test, expect } from "./catalog.fixture";

// Ordered deliberately: strict native enrollment is terminally refused at
// the first document birth. Both tests use the released product worker and
// Playwright's ordinary per-test context factory on its one admitted browser.
test.describe.configure({ mode: "serial" });

test("paired owner diagnostic: retire one fresh empty catalog context", async ({
  context,
  catalogOwner,
  baseURL,
}) => {
  expect(catalogOwner.manifest.readOrigin).toBe(baseURL);
  expect(context.pages()).toHaveLength(0);
});

test("paired owner diagnostic: the ordinary page's original document is refused", async ({
  page,
  context,
  catalogOwner,
}) => {
  // The fixture requires a signed refusal for this exact target and frame
  // before handing out the page. Do not navigate or execute an actor.
  expect(catalogOwner.manifest.initialReadProfile).toBe("viewer");
  expect(page.context() === context).toBe(true);
  expect(context.pages()).toHaveLength(1);
  expect(page.url()).toBe("about:blank");
});
