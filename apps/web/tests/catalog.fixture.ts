import { test as base, expect, type Page, type Route } from "@playwright/test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
  nativeProject,
  diagnosticProject,
  preflightProject,
} from "../../../tools/catalog-browser/qualify-native-csp.mjs";
import {
  preparePackagedBrowser,
  reconcileCatalogOwners,
  type CatalogContextFactory,
  type PackagedBrowser,
} from "../../../tools/catalog-browser/packaged-runner.mjs";
import type { components } from "../src/api/generated";
import {
  organizationContext,
  organizationContextPath,
} from "./organization-context.fixture";

export type ProjectScope = components["schemas"]["CatalogProjectScopeV1"];
export type MappingScope = components["schemas"]["CatalogMappingScopeV1"];
export type Revision = components["schemas"]["CatalogRevisionV1"];
type Role = components["schemas"]["CatalogRoleV1"];
export type ReadProfile =
  | "administrator"
  | "viewer"
  | "runner"
  | "publisher"
  | "noProjects"
  | "readerUnavailable";
export interface CatalogBrowserManifest {
  readonly schemaVersion: "braid.catalog-browser-fixture.v1";
  readonly fixtureId: string;
  readonly source: { readonly commit: string; readonly tree: string };
  readonly readOrigin: string;
  readonly initialReadProfile: "viewer";
  readonly organizationId: string;
  readonly profiles: Readonly<
    Record<
      ReadProfile,
      {
        readonly actorPrincipalId: string;
        readonly allowedOrganizationId: string;
        readonly expectedContextStatus: 200 | 500;
        readonly primaryRole: Role | null;
      }
    >
  >;
  readonly projects: {
    readonly primary: ProjectScope;
    readonly empty: ProjectScope;
    readonly deniedToViewer: ProjectScope;
    readonly foreign: ProjectScope;
    readonly viewerVisibleUuidOrder: readonly ProjectScope[];
  };
  readonly mappings: {
    readonly primary: MappingScope;
    readonly uuidOrder: readonly MappingScope[];
  };
  readonly history: {
    readonly original: Revision;
    readonly initialHead: Revision;
    readonly sequenceDescending: readonly Revision[];
  };
}
type Action =
  | "api-start"
  | "restart-profile"
  | "api-stop"
  | "revoke-project"
  | "revoke-org"
  | "append-primary-revision"
  | "pg-normal-restart"
  | "shutdown";
type Ack = {
  schemaVersion: "braid.catalog-browser-control.v1";
  requestNonce: string;
  fixtureId: string;
  action: Action;
} & (
  | { action: "api-stop"; outcome: "stopped" | "alreadyStopped" }
  | {
      action: "api-start" | "restart-profile";
      outcome: "ready";
      profile: ReadProfile;
      contextStatus: 200 | 404 | 500;
    }
  | { action: "revoke-project" | "revoke-org"; outcome: "revoked" }
  | {
      action: "append-primary-revision";
      outcome: "appended";
      appendedRevision: Revision;
    }
  | { action: "pg-normal-restart"; outcome: "restarted" }
  | { action: "shutdown"; outcome: "closed" }
  | {
      outcome: "refused" | "failed";
      failure:
        | "invalidControl"
        | "ownershipChanged"
        | "deadline"
        | "productFailure"
        | "stateMismatch"
        | "cleanupFailure";
    }
);

function requireFixture(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new Error(`Catalog owner fixture: ${message}`);
}
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
    value,
  ) &&
  value !== "00000000-0000-0000-0000-000000000000";
function object(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  requireFixture(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "incompatible public envelope",
  );
  const record = value as Record<string, unknown>;
  requireFixture(
    Object.keys(record).sort().join("|") === [...keys].sort().join("|"),
    "unexpected public envelope properties",
  );
  return record;
}
function scope(value: unknown, kind: "project" | "mapping" | "revision"): void {
  const keys = [
    "organizationId",
    "projectId",
    ...(kind !== "project" ? ["mappingId"] : []),
    ...(kind === "revision" ? ["revisionId"] : []),
  ];
  const row = object(value, keys);
  requireFixture(
    keys.every((key) => uuid(row[key])),
    "noncanonical public scope",
  );
}
function revision(value: unknown): asserts value is Revision {
  const row = object(value, [
    "admission",
    "backendId",
    "committedAtUtc",
    "creatorPrincipalId",
    "logicalDocument",
    "nativeByteCount",
    "nativeDigest",
    "originalFilename",
    "scope",
    "sequence",
  ]);
  scope(row.scope, "revision");
  const digest = object(row.nativeDigest, ["algorithm", "value"]);
  requireFixture(
    digest.algorithm === "sha256" &&
      typeof digest.value === "string" &&
      /^[a-f0-9]{64}$/.test(digest.value),
    "invalid public digest",
  );
  requireFixture(
    row.admission === "valid" || row.admission === "decodedInvalid",
    "invalid public admission",
  );
  requireFixture(
    typeof row.sequence === "string" &&
      /^[1-9][0-9]*$/.test(row.sequence) &&
      BigInt(row.sequence) <= 9223372036854775807n,
    "invalid public sequence",
  );
  requireFixture(
    uuid(row.creatorPrincipalId) &&
      Number.isSafeInteger(row.nativeByteCount) &&
      Number(row.nativeByteCount) > 0,
    "invalid revision metadata",
  );
  for (const key of [
    "backendId",
    "committedAtUtc",
    "logicalDocument",
    "originalFilename",
  ])
    requireFixture(typeof row[key] === "string", "invalid revision text");
}
function manifest(
  value: unknown,
  expectedOrigin: string,
): CatalogBrowserManifest {
  const row = object(value, [
    "schemaVersion",
    "fixtureId",
    "source",
    "readOrigin",
    "initialReadProfile",
    "organizationId",
    "profiles",
    "projects",
    "mappings",
    "history",
  ]);
  requireFixture(
    row.schemaVersion === "braid.catalog-browser-fixture.v1" &&
      uuid(row.fixtureId) &&
      uuid(row.organizationId) &&
      row.initialReadProfile === "viewer" &&
      row.readOrigin === expectedOrigin,
    "manifest identity/origin differs",
  );
  const source = object(row.source, ["commit", "tree"]);
  requireFixture(
    [source.commit, source.tree].every(
      (v) => typeof v === "string" && /^[a-f0-9]{40}$/.test(v),
    ),
    "invalid source identity",
  );
  const profiles = object(row.profiles, [
    "administrator",
    "viewer",
    "runner",
    "publisher",
    "noProjects",
    "readerUnavailable",
  ]);
  for (const value of Object.values(profiles)) {
    const profile = object(value, [
      "actorPrincipalId",
      "allowedOrganizationId",
      "expectedContextStatus",
      "primaryRole",
    ]);
    requireFixture(
      uuid(profile.actorPrincipalId) &&
        profile.allowedOrganizationId === row.organizationId &&
        [200, 500].includes(Number(profile.expectedContextStatus)) &&
        [null, "viewer", "runner", "publisher", "administrator"].includes(
          profile.primaryRole as Role | null,
        ),
      "invalid public profile",
    );
  }
  const projects = object(row.projects, [
    "primary",
    "empty",
    "deniedToViewer",
    "foreign",
    "viewerVisibleUuidOrder",
  ]);
  for (const key of ["primary", "empty", "deniedToViewer", "foreign"])
    scope(projects[key], "project");
  requireFixture(
    Array.isArray(projects.viewerVisibleUuidOrder) &&
      projects.viewerVisibleUuidOrder.length === 11,
    "expected eleven real visible projects",
  );
  projects.viewerVisibleUuidOrder.forEach((p) => scope(p, "project"));
  const mappings = object(row.mappings, ["primary", "uuidOrder"]);
  scope(mappings.primary, "mapping");
  requireFixture(
    Array.isArray(mappings.uuidOrder) && mappings.uuidOrder.length === 11,
    "expected eleven real mappings",
  );
  mappings.uuidOrder.forEach((m) => scope(m, "mapping"));
  const history = object(row.history, [
    "original",
    "initialHead",
    "sequenceDescending",
  ]);
  revision(history.original);
  revision(history.initialHead);
  requireFixture(
    Array.isArray(history.sequenceDescending) &&
      history.sequenceDescending.length === 11,
    "expected eleven real revisions",
  );
  history.sequenceDescending.forEach(revision);
  return value as CatalogBrowserManifest;
}
async function privateFile(path: string): Promise<void> {
  requireFixture(isAbsolute(path), "private paths must be absolute");
  const [file, parent] = await Promise.all([lstat(path), lstat(dirname(path))]);
  requireFixture(
    file.isFile() &&
      !file.isSymbolicLink() &&
      (file.mode & 0o777) === 0o600 &&
      parent.isDirectory() &&
      !parent.isSymbolicLink() &&
      (parent.mode & 0o777) === 0o700 &&
      file.uid === process.getuid?.() &&
      parent.uid === file.uid,
    "private file must be owned0600 in owned0700 directory",
  );
}

export class CatalogOwner {
  manifest!: CatalogBrowserManifest;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>;
  private pending?: {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  private lines: unknown[] = [];
  private buffer = Buffer.alloc(0);
  private failure?: Error;
  private commands = 0;
  private busy = false;
  private closing?: Promise<void>;

  constructor(operator: string, config: string) {
    this.child = spawn(process.execPath, [operator, "--config", config], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = new Promise((resolve) =>
      this.child.once("close", (code, signal) => resolve({ code, signal })),
    );
    this.child.once("error", () =>
      this.fail("operator process could not start"),
    );
    this.child.once("close", () =>
      this.fail("operator closed before its acknowledgement"),
    );
    // Drain private operator diagnostics without persisting provider text or credentials.
    this.child.stderr.on("data", () => {});
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      while (this.buffer.includes(10)) {
        const end = this.buffer.indexOf(10);
        const line = this.buffer.subarray(0, end);
        this.buffer = this.buffer.subarray(end + 1);
        if (line.length > 4096) {
          this.fail("operator line exceeds4096 bytes");
          return;
        }
        try {
          const value: unknown = JSON.parse(line.toString("utf8"));
          if (this.pending) {
            clearTimeout(this.pending.timer);
            this.pending.resolve(value);
            this.pending = undefined;
          } else if (this.lines.length === 0) this.lines.push(value);
          else this.fail("unsolicited operator response");
        } catch {
          this.fail("operator returned invalid JSON");
        }
      }
      if (this.buffer.length > 4096)
        this.fail("unterminated operator line exceeds4096 bytes");
    });
    this.child.stdin.on("error", () =>
      this.fail("operator control pipe closed"),
    );
  }
  private fail(message: string): void {
    this.failure ??= new Error(`Catalog owner fixture: ${message}`);
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(this.failure);
      this.pending = undefined;
    }
  }
  private line(timeout: number): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    requireFixture(!this.pending, "overlapping control reads");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        this.fail("operator acknowledgement deadline exceeded");
        reject(this.failure);
      }, timeout);
      this.pending = { resolve, reject, timer };
    });
  }
  async initialize(path: string, origin: string): Promise<void> {
    const ready = object(await this.line(300_000), [
      "schemaVersion",
      "fixtureId",
      "manifestSha256",
      "profile",
    ]);
    requireFixture(
      ready.schemaVersion === "braid.catalog-browser-ready.v1" &&
        ready.profile === "viewer",
      "incompatible ready response",
    );
    await privateFile(path);
    const metadata = await lstat(path);
    requireFixture(metadata.size <= 65536, "manifest exceeds65536 bytes");
    const bytes = await readFile(path);
    requireFixture(bytes.length <= 65536, "manifest exceeds65536 bytes");
    requireFixture(
      createHash("sha256").update(bytes).digest("hex") === ready.manifestSha256,
      "manifest hash differs from ready response",
    );
    const validated = manifest(JSON.parse(bytes.toString("utf8")), origin);
    requireFixture(
      validated.fixtureId === ready.fixtureId && !this.closing && !this.failure,
      "manifest fixture identity differs",
    );
    this.manifest = validated;
  }
  async control(action: Action, profile?: ReadProfile): Promise<Ack> {
    requireFixture(!this.closing, "operator teardown has started");
    return this.sendControl(action, profile);
  }
  private async sendControl(
    action: Action,
    profile?: ReadProfile,
  ): Promise<Ack> {
    requireFixture(
      !this.busy && ++this.commands <= 64,
      "controls must be serialized and bounded to64",
    );
    requireFixture(
      (action === "api-start" || action === "restart-profile") ===
        (profile !== undefined),
      "profile is required only for API start/restart",
    );
    this.busy = true;
    try {
      const command = {
        requestNonce: randomUUID(),
        fixtureId: this.manifest.fixtureId,
        action,
        ...(profile ? { profile } : {}),
      };
      const wire = JSON.stringify(command) + "\n";
      requireFixture(
        Buffer.byteLength(wire) <= 1024,
        "control exceeds1024 bytes",
      );
      const timeouts: Record<Action, number> = {
        "api-stop": 20_000,
        "api-start": 50_000,
        "restart-profile": 65_000,
        "revoke-project": 15_000,
        "revoke-org": 15_000,
        "append-primary-revision": 95_000,
        "pg-normal-restart": 95_000,
        shutdown: 120_000,
      };
      const answer = this.line(timeouts[action]);
      this.child.stdin.write(wire);
      const value = await answer;
      requireFixture(
        value !== null && typeof value === "object",
        "invalid acknowledgement",
      );
      const ack = value as Ack;
      requireFixture(
        ack.schemaVersion === "braid.catalog-browser-control.v1" &&
          ack.fixtureId === command.fixtureId &&
          ack.requestNonce === command.requestNonce &&
          ack.action === action,
        "acknowledgement identity differs",
      );
      requireFixture(
        ack.outcome !== "refused" && ack.outcome !== "failed",
        `operator ${action} did not complete`,
      );
      object(value, [
        "schemaVersion",
        "requestNonce",
        "fixtureId",
        "action",
        "outcome",
        ...(action === "append-primary-revision" ? ["appendedRevision"] : []),
        ...(action === "api-start" || action === "restart-profile"
          ? ["profile", "contextStatus"]
          : []),
      ]);
      const expected = {
        "api-stop": ["stopped", "alreadyStopped"],
        "api-start": ["ready"],
        "restart-profile": ["ready"],
        "revoke-project": ["revoked"],
        "revoke-org": ["revoked"],
        "append-primary-revision": ["appended"],
        "pg-normal-restart": ["restarted"],
        shutdown: ["closed"],
      };
      requireFixture(
        expected[action].includes(ack.outcome),
        "unexpected acknowledgement outcome",
      );
      if (
        ack.action === "append-primary-revision" &&
        ack.outcome === "appended"
      )
        revision(ack.appendedRevision);
      if (
        (ack.action === "api-start" || ack.action === "restart-profile") &&
        ack.outcome === "ready"
      )
        requireFixture(
          ack.profile === profile &&
            [200, 404, 500].includes(ack.contextStatus),
          "API profile acknowledgement differs",
        );
      return ack;
    } finally {
      this.busy = false;
    }
  }
  close(): Promise<void> {
    return (this.closing ??= this.finish());
  }
  private async finish(): Promise<void> {
    let failure: unknown = this.failure;
    try {
      if (this.busy || this.pending) {
        // A lost setup/control cannot authorize queuing a second request.
        // Unblock the caller, then give the original operator EOF to reconcile.
        this.fail("operator setup or control interrupted by teardown");
        failure ??= this.failure;
      } else if (!this.failure && this.manifest)
        await this.sendControl("shutdown");
    } catch (error) {
      failure = error;
    }
    this.child.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const exit = await Promise.race([
        this.exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  "Catalog owner fixture: operator did not settle after EOF; retain root lifecycle evidence",
                ),
              ),
            120_000,
          );
        }),
      ]);
      requireFixture(
        exit.code === 0 && exit.signal === null,
        "operator cleanup exit was not successful",
      );
    } catch (error) {
      if (failure)
        throw new AggregateError(
          [failure, error],
          "catalog operator control and cleanup failed",
        );
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (failure) throw failure;
  }
}

const requested = nativeProject();
const catalogTest = base.extend<
  { _contextFactory: CatalogContextFactory },
  {
    catalogBrowser: PackagedBrowser | undefined;
    catalogOwner: CatalogOwner;
    _reuseContext: boolean;
  }
>({
  catalogBrowser: [
    async (
      {
        playwright,
        browserName,
        headless,
        channel,
        connectOptions,
        _reuseContext,
        launchOptions,
      },
      use,
      workerInfo,
    ) => {
      requireFixture(
        requested ===
          ([diagnosticProject, preflightProject].includes(
            workerInfo.project.name,
          )
            ? workerInfo.project.name
            : undefined),
        "native inputs and packaged preflight project differ",
      );
      if (requested)
        requireFixture(
          workerInfo.config.configFile ===
            fileURLToPath(
              new URL("../playwright.catalog.config.ts", import.meta.url),
            ) &&
            workerInfo.workerIndex === 0 &&
            workerInfo.parallelIndex === 0,
          "original packaged catalog config and single-use worker required",
        );
      await use(
        requested
          ? preparePackagedBrowser(playwright, {
              browserName,
              headless,
              channel,
              connectOptions,
              reuseContext: _reuseContext,
              launchOptions,
              retries: workerInfo.project.retries,
              repeatEach: workerInfo.project.repeatEach,
              workers: workerInfo.config.workers,
            })
          : undefined,
      );
    },
    { scope: "worker" },
  ],
  catalogOwner: [
    async ({ catalogBrowser }, use) => {
      const operator = process.env.BRAID_CATALOG_BROWSER_OPERATOR;
      const config = process.env.BRAID_CATALOG_BROWSER_OPERATOR_CONFIG;
      const path = process.env.BRAID_CATALOG_BROWSER_MANIFEST;
      const origin = process.env.BRAID_CATALOG_BASE_URL;
      requireFixture(
        operator && config && path && origin && isAbsolute(operator),
        "explicit packaged origin/operator/private config/manifest are required",
      );
      catalogBrowser?.checkProduct(operator, config, path, origin);
      await privateFile(config);
      const owner = new CatalogOwner(operator, config);
      let failure: unknown;
      try {
        await owner.initialize(path, origin);
        await use(owner);
      } catch (error) {
        failure = error;
      } finally {
        try {
          await reconcileCatalogOwners(owner, catalogBrowser);
        } catch (error) {
          if (failure)
            throw new AggregateError(
              [failure, error],
              "catalog setup and owner reconciliation failed",
            );
          throw error;
        }
      }
      if (failure) throw failure;
    },
    { scope: "worker", auto: true, timeout: 480_000 },
  ],
});
export const test = requested
  ? catalogTest.extend({
      // Native mode owns exactly one browser. Depending on the product owner
      // puts the two independent finalizers in its enclosing worker fixture.
      browser: [
        async ({ catalogBrowser, catalogOwner }, use) => {
          requireFixture(
            catalogBrowser && catalogOwner.manifest,
            "missing catalog browser or released product",
          );
          await use(await catalogBrowser.open(catalogOwner.manifest.fixtureId));
        },
        { scope: "worker", timeout: 60_000 },
      ],
      context: async ({ browser, catalogBrowser, _contextFactory }, use) => {
        requireFixture(catalogBrowser, "missing original catalog browser");
        await catalogBrowser.withContext(browser, _contextFactory, use);
      },
      page: async ({ page, context, catalogBrowser }, use) => {
        requireFixture(catalogBrowser, "missing original catalog browser");
        await catalogBrowser.assertPage(context, page);
        await use(page);
      },
    })
  : catalogTest.extend({
      browser: [
        async ({ catalogOwner, browser }, use) => {
          try {
            await use(browser);
          } finally {
            // The built-in browser owner starts its ordinary close after this
            // wrapper unwinds. The enclosing catalogOwner fixture joins and
            // reports this same reconciliation, even if browser close stalls.
            void catalogOwner.close().catch(() => {});
          }
        },
        { scope: "worker" },
      ],
    });
export { expect };

export const projectPath = (s: ProjectScope) =>
  `/catalog/organizations/${s.organizationId}/projects/${s.projectId}`;
export const projectsPath = (organizationId: string) =>
  `/catalog/organizations/${organizationId}/projects`;
export const mappingPath = (s: MappingScope) =>
  `${projectPath(s)}/mappings/${s.mappingId}`;
export const revisionPath = (s: Revision["scope"]) =>
  `${mappingPath(s)}/revisions/${s.revisionId}`;
export const catalogApi = (path: string) =>
  `/api/v1${path.slice("/catalog".length)}`;
export const metadataValue = (page: Page, label: string) =>
  page
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd[1]");
export const catalogWriteAction =
  /^(Create project|Create mapping|Upload mapping|Upload revision|Edit mapping(?: metadata)?|Manage membership|Run preview|Try sample|Start chat|Derive report)$/i;
export async function expectRevision(
  page: Page,
  value: Revision,
  mappingName: string,
  versionPage: 1 | 2 = 1,
): Promise<void> {
  await expect(page).toHaveURL(new RegExp(revisionPath(value.scope) + "$"));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(mappingName);
  await expect(
    page.getByRole("navigation", { name: "Mapping location", exact: true }),
  ).toContainText(new RegExp(`Version ${value.sequence}$`));
  const tab = page.getByRole("tab", { name: "Versions", exact: true });
  if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
  const history = page.getByRole("region", { name: "Version history" });
  const row = history.getByRole("row").filter({
    has: page.locator(`a[href="${revisionPath(value.scope)}"]`),
  });
  if (versionPage === 2) {
    // Reload the first page regardless of the workbench's prior selection.
    const refresh = history.getByRole("button", {
      name: "Refresh version history",
    });
    await refresh.click();
    await history.getByRole("button", { name: "Next versions" }).click();
  }
  await expect(row.getByRole("cell").nth(0)).toHaveText(
    `${value.sequence} · viewing`,
  );
  await expect(row.getByRole("cell").nth(1)).toHaveText(
    value.admission === "valid"
      ? "File accepted"
      : "Saved with validation issues",
  );
  await expect(row.getByRole("cell").nth(2)).toHaveText(value.originalFilename);
  const committed = row.getByRole("cell").nth(3);
  await committed.locator("summary").click();
  await expect(committed.locator("code")).toHaveText(value.committedAtUtc);
  await committed.locator("summary").click();
  const technical = history.getByText("Technical details for this version", {
    exact: true,
  });
  if ((await technical.locator("..").getAttribute("open")) === null)
    await technical.click();
  for (const [label, text] of [
    ["Revision ID", value.scope.revisionId],
    ["Native digest", value.nativeDigest.value],
    ["Native bytes", String(value.nativeByteCount)],
    ["Backend", value.backendId],
    ["Logical document", value.logicalDocument],
    ["Creator", value.creatorPrincipalId],
  ])
    await expect(metadataValue(page, label)).toHaveText(text);
}

// Deliberately synthetic DTOs. These qualify UI boundaries, never persistence or authority.
export const synthetic = (() => {
  const org = "10000000-0000-4000-8000-000000000001";
  const actor = "10000000-0000-4000-8000-000000000002";
  const scope: MappingScope = {
    organizationId: org,
    projectId: "20000000-0000-4000-8000-000000000001",
    mappingId: "30000000-0000-4000-8000-000000000001",
  };
  const actions: components["schemas"]["CatalogActionsV1"] = {
    view: true,
    chat: false,
    createMappings: false,
    createProjects: false,
    deriveReports: false,
    editMetadata: false,
    edit: false,
    manageMembership: false,
    preview: false,
    readReports: false,
    uploadRevisions: false,
  };
  const { view: _view, ...featureActions } = actions;
  const context: components["schemas"]["CatalogContextV1"] = {
    actorPrincipalId: actor,
    allowedOrganizationId: org,
    features: { ...featureActions, readCatalog: true, xmlPreview: false },
    mode: "development",
    organizationActions: { createProjects: false },
    organizationName: "Synthetic UI boundary organization",
    requestToken: "synthetic-ui-only-not-a-credential",
  };
  const project: components["schemas"]["CatalogProjectV1"] = {
    scope: { organizationId: org, projectId: scope.projectId },
    access: { role: "viewer", actions },
    name: "Synthetic project",
    description: "Synthetic read-only rendering",
    createdAtUtc: "2026-01-01T00:00:00Z",
    updatedAtUtc: "2026-01-01T00:00:00Z",
    creatorPrincipalId: actor,
    version: "1",
  };
  const revision: Revision = {
    scope: { ...scope, revisionId: "40000000-0000-4000-8000-000000000001" },
    backendId: "ferrule",
    sequence: "1",
    admission: "valid",
    committedAtUtc: "2026-01-01T00:00:00Z",
    creatorPrincipalId: actor,
    logicalDocument: "entry.native.json",
    nativeByteCount: 2191,
    nativeDigest: { algorithm: "sha256", value: "a".repeat(64) },
    originalFilename: "mapping.json",
  };
  const mapping: components["schemas"]["CatalogMappingV1"] = {
    scope,
    access: { role: "viewer", actions },
    name: "Synthetic mapping",
    description: "Synthetic current metadata",
    backendId: "ferrule",
    head: {
      scope: revision.scope,
      sequence: revision.sequence,
      admission: revision.admission,
    },
    version: "1",
    createdAtUtc: project.createdAtUtc,
    updatedAtUtc: project.updatedAtUtc,
    creatorPrincipalId: actor,
    ownerPrincipalId: actor,
  };
  return { org, actor, context, project, mapping, revision };
})();
export async function syntheticCatalog(
  page: Page,
  overrides: Readonly<Record<string, unknown>> = {},
): Promise<void> {
  const replies: Record<string, unknown> = {
    "/api/v1/catalog/context": synthetic.context,
    "/api/v1/organizations": {
      schemaVersion: "braid.organizations.v1",
      organizations: [
        {
          organizationId: synthetic.org,
          name: synthetic.context.organizationName,
        },
      ],
      nextCursor: null,
    },
    [catalogApi(projectsPath(synthetic.org))]: {
      projects: [synthetic.project],
      nextCursor: null,
    },
    [catalogApi(projectPath(synthetic.project.scope))]: synthetic.project,
    [catalogApi(projectPath(synthetic.project.scope)) + "/mappings"]: {
      mappings: [synthetic.mapping],
      nextCursor: null,
    },
    [catalogApi(mappingPath(synthetic.mapping.scope))]: synthetic.mapping,
    [catalogApi(revisionPath(synthetic.revision.scope))]: synthetic.revision,
    ...overrides,
  };
  // Explicit Development bootstrap only; catalog route replies below are unchanged.
  const root = replies["/api/v1/catalog/context"] as typeof synthetic.context;
  const path = organizationContextPath(synthetic.org);
  if (!(path in overrides)) replies[path] = organizationContext(root);
  const revisionsPath =
    catalogApi(mappingPath(synthetic.mapping.scope)) + "/revisions";
  const revisionPathname = catalogApi(revisionPath(synthetic.revision.scope));
  if (!(revisionsPath in overrides))
    replies[revisionsPath] = {
      revisions: [replies[revisionPathname]],
      nextCursor: null,
    };
  await page.route("**/api/auth/session*", async (route: Route) => {
    const request = route.request(),
      url = new URL(request.url());
    const headers = request.headers();
    const admitted =
      url.origin === new URL(page.url()).origin &&
      request.method() === "GET" &&
      url.pathname === "/api/auth/session" &&
      !url.search &&
      (request.postDataBuffer()?.length ?? 0) === 0 &&
      headers["x-braid-session"] === "1" &&
      ![
        "content-type",
        "authorization",
        "x-xsrf-token",
        "x-braid-auth-token",
        "idempotency-key",
        "if-match",
        "if-none-match",
        "identitycontext",
        "identity-context",
        "x-braid-identity-context",
        "x-braid-actor",
        "x-braid-role",
        "x-braid-login",
        "x-braid-logout",
        "x-braid-forget-local",
      ].some((name) => name in headers);
    await route.fulfill(
      admitted
        ? { json: { version: 1, mode: "development" } }
        : { status: 404, json: { code: "notFound" } },
    );
  });
  await page.route("**/api/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET" || !(path in replies)) {
      await route.fulfill({ status: 404, json: { code: "notFound" } });
      return;
    }
    await route.fulfill({ json: replies[path] });
  });
}
