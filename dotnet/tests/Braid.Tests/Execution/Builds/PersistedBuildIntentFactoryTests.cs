using System.Net;
using System.Text;
using System.Text.Json;
using Braid.Api.Catalog;
using Braid.Application;
using Braid.Application.Regression;
using Braid.Contracts.Operations;
using Braid.Contracts.Projections;
using Braid.Deployment;
using Braid.Domain;
using Braid.MappingBackends;
using Braid.Persistence.Postgres;

namespace Braid.Tests;

/// <summary>Actual scoped source/environment/evidence reads with explicitly synthetic verified projection facts.</summary>
[Collection(PostgresCollection.Name)]
public sealed class PersistedBuildIntentFactoryTests(PostgresFixture fixture)
{
    [RegressionPostgresTheory]
    [InlineData("complete", true)]
    [InlineData("missing", false)]
    [InlineData("unknown-format", false)]
    [InlineData("document-set", false)]
    [InlineData("wrong-profile", false)]
    public async Task New_intent_requires_stored_exact_verified_physical_boundary_facts(string condition, bool admitted)
    {
        await using var test = await BuildPersistenceTests.Context.CreateAsync(fixture);
        await using var metadata = new PostgresBuildMetadataReader(test.Runs.Cases.Case.RegressionConnectionString("braid_build_metadata_reader"));
        await using var database = new PostgresRevisionReportDatabase(test.Runs.Cases.Case.ReportConnectionString);
        var sources = new PostgresRevisionReportMetadataReader(database);
        var source = await sources.GetSourceAsync(test.Actor, test.Intent.Revision);
        Assert.NotNull(source);
        var reports = Projection(test.Intent, source, condition);
        var factory = new PersistedBuildIntentFactory(metadata, sources, reports, new RegressionRunReadService(test.Runs.Reader, test.Runs.Cases.Reader),
            test.Intent.Backend, test.Intent.Profile);
        var selection = new BuildApprovalSelection(test.Intent.BuildId, test.Intent.Revision.RevisionId,
            test.Intent.Environment.EnvironmentId, test.Intent.Environment.Version, test.Intent.RegressionEvidenceId);
        var result = await factory.CreateAsync(test.Actor, test.Runs.Cases.Mapping, test.Intent.ApprovalId, selection);
        Assert.Equal(admitted, result is not null);
        Assert.Equal(1, reports.Reads);
        if (result is not null)
        {
            Assert.Equal(test.Intent.NativeDigest, result.NativeDigest);
            Assert.Equal(test.Intent.Backend, result.Backend); Assert.Equal(test.Intent.Environment, result.Environment);
            Assert.True(selection.Matches(result));
            Assert.Equal(new[] { new BuildBoundary(BuildBoundaryKind.PrimaryInput, null, "json"), new BuildBoundary(BuildBoundaryKind.PrimaryOutput, null, "json") }, result.Boundaries);
        }
        Assert.Equal(0L, await test.Runs.Cases.Case.ScalarAsync<long>("SELECT count(*) FROM braid.build_approvals"));
        Assert.Equal(0L, await test.Runs.Cases.Case.ScalarAsync<long>("SELECT count(*) FROM braid.revision_derivations"));
    }

    [RegressionPostgresTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Json_approval_creates_and_replays_with_no_matching_native_adapter(bool anotherAdapterEnabled)
    {
        await using var test = await BuildPersistenceTests.Context.CreateAsync(fixture);
        var database = test.Runs.Cases.Case;
        var profile = FerruleBuildCompiler.Profile;
        var environment = new BuildEnvironmentReference(test.Intent.Environment.Project, Guid.NewGuid(), 1);
        Assert.Equal(BuildControlOutcome.Created, await test.Store.SaveEnvironmentAsync(test.Actor, new(environment, profile, true)));
        var intent = new BuildIntent(test.Intent.BuildId, test.Intent.Revision, test.Intent.NativeDigest, test.Intent.Backend, profile,
            [new(BuildBoundaryKind.PrimaryInput, null, "json"), new(BuildBoundaryKind.PrimaryOutput, null, "json")],
            environment, test.Intent.ApprovalId, test.Intent.RegressionEvidenceId);
        await using var reportsDatabase = new PostgresRevisionReportDatabase(database.ReportConnectionString);
        var source = await new PostgresRevisionReportMetadataReader(reportsDatabase).GetSourceAsync(test.Actor, intent.Revision);
        var reports = Projection(intent, Assert.IsType<AuthorizedRevisionReportSource>(source), "complete");
        var adapters = new Dictionary<BuildRuntimeProfile, (BuildBackendIdentity, ICsvBuildBoundaryReader)>();
        if (anotherAdapterEnabled)
            adapters.Add(FerruleBuildCompiler.NativeProfile(BuildWorkerProtocol.ProtoProfile), (intent.Backend, new UnrelatedBoundaryReader()));
        await using var host = await BuildHttpTests.Host.StartAsync(test, selectedProfile: profile,
            activeIntents: (metadata, sources, evidence) => new PersistedBuildIntentFactory(metadata, sources, reports, evidence,
                intent.Backend, profile, byteAdapters: adapters));
        var token = await host.TokenAsync();
        var path = $"{host.MappingPath}/build-approvals/{intent.ApprovalId:D}";
        var body = BuildHttpTests.ApprovalBody(intent);
        using var created = await host.PutAsync(path, body, CatalogBuildRequest.ApprovalMediaType, token);
        var createdBody = await created.Content.ReadAsStringAsync();
        Assert.True(created.StatusCode == HttpStatusCode.Created, $"Expected 201, got {(int)created.StatusCode}: {createdBody}");
        using var replayed = await host.PutAsync(path, body, CatalogBuildRequest.ApprovalMediaType, token);
        Assert.Equal(HttpStatusCode.OK, replayed.StatusCode);
        Assert.Equal(1, reports.Reads);
        Assert.Equal(1L, await database.ScalarAsync<long>("SELECT count(*) FROM braid.build_approvals"));
    }

    private static StoredReportReader Projection(BuildIntent intent, AuthorizedRevisionReportSource source, string condition)
    {
        var profile = new RevisionReportBackendProfile(intent.Backend.BackendId, intent.Backend.EngineRevision,
            condition == "wrong-profile" ? "different-report-image" : intent.Backend.EngineBuild, "synthetic-report-adapter");
        var key = new ProjectionCacheKey(source.Source, profile, "braid.mapping-projection.v1", "braid.test-projection.v1", "braid.revision-report-codec.v1", new());
        ProjectionBoundary[] boundaries =
        [
            new("source", "Source", BoundaryRole.PrimaryInput, condition == "unknown-format" ? "unknown" : "json",
                condition == "document-set" ? BoundaryShape.DocumentSet : BoundaryShape.Object, null, new JsonPointerNativeLocator(source.Source.LogicalDocument, "/source")),
            new("target", "Target", BoundaryRole.PrimaryOutput, "json", BoundaryShape.Object, null, new JsonPointerNativeLocator(source.Source.LogicalDocument, "/target"))
        ];
        var body = RevisionReportCodecTestSupport.ProjectionJson(key,
            boundaries: JsonSerializer.Serialize(boundaries, ProjectionJson.CreateOptions()));
        var report = JsonSerializer.Deserialize<ProjectionReportV1>(body, ProjectionJson.CreateOptions())!;
        var stored = RevisionReportCodecTestSupport.Metadata(RevisionReportCodecTestSupport.Claim(key), Encoding.UTF8.GetBytes(body),
            RevisionReportCodecTestSupport.ProjectionObservation(key, 2));
        var read = condition == "missing" ? RevisionReportReadResult.WithoutData(RevisionReportReadOutcome.ProfileUnavailable) :
            RevisionReportReadResult.ForAvailable(source, VerifiedProjectionReport.Create(stored, report, new()));
        return new StoredReportReader(read);
    }

    private sealed class UnrelatedBoundaryReader : ICsvBuildBoundaryReader
    {
        public Task<CsvBuildBoundaryObservation?> ReadAsync(ActorContext actor, RevisionReportSource source, CancellationToken token = default) =>
            throw new InvalidOperationException("An unrelated native adapter must not inspect the JSON mapping.");
    }

    private sealed class StoredReportReader(RevisionReportReadResult result) : IRevisionReportReader
    {
        internal int Reads;
        public Task<RevisionReportReadResult> GetCurrentAsync(ActorContext actor, RevisionScope scope, RevisionReportOperation operation,
            Guid? projectionDerivationId = null, CancellationToken cancellationToken = default)
        { Reads++; return Task.FromResult(result); }
        public Task<RevisionReportReadResult> GetRetainedAsync(ActorContext actor, RevisionScope scope, RevisionReportOperation operation,
            Guid derivationId, Guid? projectionDerivationId = null, CancellationToken cancellationToken = default) => throw new NotSupportedException();
    }
}
