import {
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
} from "@angular/core";
import { takeUntilDestroyed } from "@angular/core/rxjs-interop";
import { ActivatedRoute, Router, RouterLink } from "@angular/router";
import {
  catchError,
  from,
  map,
  mergeMap,
  of,
  scan,
  startWith,
  switchMap,
  throwError,
} from "rxjs";
import { CatalogApi, catalogFailure } from "../catalog-api";
import { createCatalogRead } from "../catalog-state";
import { CatalogStatusComponent } from "../catalog-shell.component";
import type { CatalogRevisionScope } from "../catalog-types";
import {
  isSearchCursor,
  isSearchUnicode,
  searchResultLink,
  searchTextParts,
  type CatalogSearchHit,
  type CatalogSearchPage,
} from "./catalog-search";

type Kind = CatalogSearchHit["kind"];
type SearchView = CatalogSearchPage & {
  versions: ReadonlyMap<string, string | null>;
};
const kinds: Kind[] = ["mapping", "revision", "project", "field", "rule"];

@Component({
  selector: "braid-search-page",
  imports: [RouterLink, CatalogStatusComponent],
  templateUrl: "./search-page.component.html",
  styleUrl: "./search-page.component.css",
})
export class SearchPageComponent {
  private readonly api = inject(CatalogApi);
  private readonly router = inject(ActivatedRoute);
  private readonly navigation = inject(Router);
  readonly query = signal("");
  readonly cursor = signal<string | null>(null);
  readonly read = createCatalogRead<SearchView>({
    cursorValidator: isSearchCursor,
  });
  readonly page = computed(() => {
    const state = this.read.state();
    return state.kind === "ready" ? state.data : null;
  });
  readonly organization = computed(() => {
    const state = this.read.state();
    return state.kind === "ready" ? state.context.organizationName : null;
  });
  private readonly hits = computed(() => this.page()?.hits ?? []);
  readonly selected = linkedSignal<Kind | null>(() => {
    this.hits();
    return null;
  });
  readonly filters = computed(() =>
    kinds
      .map((kind) => ({
        kind,
        count: this.hits().filter((hit) => hit.kind === kind).length,
      }))
      .filter(({ count }) => count > 0),
  );
  readonly visible = computed(() =>
    this.hits().filter(
      (hit) => !this.selected() || hit.kind === this.selected(),
    ),
  );
  readonly resultLink = searchResultLink;
  readonly parts = searchTextParts;

  constructor() {
    this.router.queryParamMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      const query = params.get("q") ?? "",
        cursor = params.get("cursor");
      this.query.set(query);
      this.cursor.set(cursor);
      if (
        params.keys.some((key) => key !== "q" && key !== "cursor") ||
        params.getAll("q").length > 1 ||
        params.getAll("cursor").length > 1 ||
        (cursor !== null && !isSearchCursor(cursor)) ||
        new TextEncoder().encode(query.trim()).length > 256 ||
        !isSearchUnicode(query) ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(query)
      ) {
        this.read.invalidLink();
        return;
      }
      if (!query.trim()) {
        this.read.clear();
        return;
      }
      this.read.select(
        null,
        (context) =>
          this.api
            .search(context.allowedOrganizationId, query, cursor)
            .pipe(switchMap((page) => this.withVersions(page))),
        cursor,
      );
    });
  }

  // Hits carry revision IDs, not sequence numbers. Share exact reads across
  // report hits, within the page's cancellation and ownership boundary.
  private withVersions(page: CatalogSearchPage) {
    const scopes = new Map<string, CatalogRevisionScope>();
    for (const hit of page.hits) {
      const { organizationId, projectId, mappingId, revisionId } = hit;
      if (mappingId && revisionId)
        scopes.set(searchResultLink(hit), {
          organizationId,
          projectId,
          mappingId,
          revisionId,
        });
    }
    const initial: SearchView = { ...page, versions: new Map() };
    return from(scopes).pipe(
      mergeMap(
        ([key, scope]) =>
          this.api.revision(scope).pipe(
            map(({ sequence }) => ({ key, sequence })),
            catchError((error: unknown) =>
              catalogFailure(error).kind === "rejected"
                ? throwError(() => error)
                : of({ key, sequence: null }),
            ),
          ),
        4,
      ),
      scan(
        (view, { key, sequence }): SearchView => ({
          ...page,
          versions: new Map(view.versions).set(key, sequence),
        }),
        initial,
      ),
      startWith(initial),
    );
  }

  search(query: string): void {
    if (query.trim() === this.query().trim() && this.cursor() === null) {
      this.read.retry();
      return;
    }
    void this.navigation.navigate([], {
      relativeTo: this.router,
      queryParams: { q: query.trim() },
    });
  }
}
