import type {
  Browser,
  BrowserContext,
  Page,
  PlaywrightWorkerArgs,
  PlaywrightWorkerOptions,
} from "@playwright/test";

export type CatalogContextFactory = () => Promise<{
  context: BrowserContext;
  close: () => Promise<void>;
}>;

export interface PackagedBrowser {
  checkProduct(
    operator: string,
    config: string,
    manifest: string,
    origin: string,
  ): void;
  open(fixtureId: string): Promise<Browser>;
  withContext(
    browser: Browser,
    createContext: CatalogContextFactory,
    use: (context: BrowserContext) => Promise<void>,
  ): Promise<void>;
  assertPage(context: BrowserContext, page: Page): Promise<void>;
  close(): Promise<void>;
}
export function vetoLaunchRetry(
  playwright: PlaywrightWorkerArgs["playwright"],
  controller: AbortController,
  profiles: string,
): () => void;
export function preparePackagedBrowser(
  playwright: PlaywrightWorkerArgs["playwright"],
  options: Pick<
    PlaywrightWorkerOptions,
    | "browserName"
    | "headless"
    | "channel"
    | "connectOptions"
    | "reuseContext"
    | "launchOptions"
  > & { retries: number; repeatEach: number; workers: number },
): PackagedBrowser;
export function reconcileCatalogOwners(
  product: { close(): Promise<void> },
  browser?: Pick<PackagedBrowser, "close">,
): Promise<void>;
