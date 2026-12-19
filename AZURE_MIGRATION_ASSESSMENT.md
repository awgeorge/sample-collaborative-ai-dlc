# Azure migration gap assessment

**18 December 2026 · [awgeorge PR #1](https://github.com/awgeorge/sample-collaborative-ai-dlc/pull/1) · local follow-up through `bd1eb073`, including `main` at `2416aad7`**

**Decision — keep hosted starts disabled.** The repository has a locally tested
path for gated Copilot work with GitHub, a release-bound dashboard and
private shared editing. A pilot still needs tenant and network setup, an
approved toolchain and evidence of isolation, recovery and rollback.

This assessment uses the [approved plan](AZURE_PLATFORM_PLAN.md), including
the M0–M7 exit conditions and acceptance matrix. The first target is one
workforce Entra tenant, per-user Copilot consent, GitHub and the existing React
dashboard. The [implementation guide](docs/development/azure-platform.md)
describes the individual components. The [API](lambda/azure-api/http.js)
reports `cloudQualified: false`, derives execution availability from the
configured controller and returns `501` for unported routes.

The [hosted bootstrap](docs/development/azure-platform.md#hosted-database-bootstrap-and-methodology-seeding)
now supports reviewed schema migration, Entra login mapping, drain guards
and publication of an existing methodology bundle. PostgreSQL and Azurite
tests used simulated Entra mapping functions. Verify live federation, Blob
path restrictions and role-specific application grants before starting hosts.
Registration and release selection remain separate administrator decisions.

## What blocks the first pilot

### 1. Qualify the dashboard against an approved release

The [Terraform binding](infra/azure/intent-release.tf) supplies the stopped
API with the pinned model, approved manifest digest, hub, repository map
and optional GitHub issue reader. [Release checks](scripts/intent-lifecycle.mjs)
verify the live profile against the controller before opening admission.
A mismatched API blocks activation and rollback. The verifier can still drain.

Exercise this with real private hosts. Verify a fresh intent starts on the
selected release, an existing intent keeps its binding and a failed rollback
can resume after the target API settings are restored. Verify the dashboard
has no access to intent queues, the worker pool or the publisher signing key.

### 2. Qualify private shared editing

[Terraform](infra/azure/collaboration.tf) stages the identity, private
document vault, Web PubSub service and network before deploying a digest-pinned
Yjs host. The [dashboard packager](frontend/package-azure.mjs) builds the SPA
and private API and consent routes. The [setup guide](docs/development/azure-platform.md#private-shared-editing-deployment)
covers the external HTTPS origin, certificates, Entra and OAuth registrations,
private DNS, database grants, image publication and secret bootstrap.

Run the [tenant qualification checks](docs/development/azure-platform.md#tenant-qualification-and-deployment-checks)
against approved private routes. Local tests cover deployment receipt binding,
owner edits, viewer write denial, nonmember isolation and event delivery with
a simulated Web PubSub service. Live evidence remains outstanding. Restart
the document owner and recover exactly one draft. Revoke membership during
a session and verify both edits and event access stop. The first deployment
uses one document replica and requires capacity and failover measurements.

### 3. Prove what the worker can deliver

The [governed runner](lambda/agentcore/checks/intent-check-runner.js) supports
dependency-free TypeScript and a [pinned npm package set](lambda/shared/platform/intent-npm-approval.json)
with synchronous tests. The author can preview checks through the
[gateway](lambda/shared/platform/intent-mcp-http.js).
The [controller](lambda/shared/platform/postgres/intent-github.js) verifies
sealed unit and integrated trees independently before publication. Local
fixtures cover a failing combined tree, protected tests, lost replies,
lockfile drift, undeclared imports and multi-repository recovery.
The [catalog review command](scripts/intent-npm.mjs) records an offline
proposal. The [release workflow](.github/workflows/intent-release.yml)
automatically prepares candidates for catalog changes on the default branch.
Both publication stages require separate release and catalog approvals.
The [Intent Release variables reference](docs/development/intent-release-variables.md)
lists the GitHub settings and Terraform outputs for each stage.

Run the [worker isolation checks](docs/development/azure-platform.md#worker-isolation-and-restricted-egress-qualification)
on each stopped restricted pool before activation. Include the receipts
in tenant qualification with `--require-isolation`. Live firewall evidence
and concurrent tenant isolation still need verification.

Qualify the selected profile on a representative project in the managed pool.
Verify the evidence against published Git trees, package locks, resource bounds
and network isolation. Projects needing package installation, custom build scripts or
other toolchains still require a separately governed profile. Keep shell
and credential access disabled.

### 4. Confirm the Azure checks on the PR

The [Azure workflow](.github/workflows/azure-validation.yml) runs platform
tests, an isolated Yjs image build, browser checks and Terraform validation.
It builds the dashboard from a mock deployment plan. Confirm both jobs on
GitHub before relying on them as merge checks. They need no cloud credentials.

## Remaining scope against the plan

| Milestone                     | Evidence in the branch                                                                                                                                                                                                                         | Remaining exit condition                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M0–M1 · Compatibility         | [Provider contracts](lambda/shared/platform/contracts.js), [stage rules](lambda/shared/stage-access.js) and shared gate DTOs. Local checks exercised both providers.                                                                           | Finish the call-site and graph-query inventory. Check older AWS replay histories and upgrade fixtures against the supported release versions.                                                                                                                                                                                                                            |
| M2 · Persistence and identity | [PostgreSQL repositories](lambda/shared/platform/postgres/), [Entra and Blob integration](lambda/shared/platform/azure/) and a separate Terraform root.                                                                                        | Apply and verify database bootstrap and application grants, qualify Entra guest and role mappings, and account for remaining REST and graph operations.                                                                                                                                                                                                                  |
| M3 · Hosted execution         | [Controller](lambda/azure-api/intent-controller-host.js), [release-pinned starts](lambda/shared/platform/postgres/intent-workflow.js), checkpoints, gates, cancellation and rewind.                                                            | Qualify the release binding above. Prove a real run survives host loss, credential rotation and duplicate callbacks.                                                                                                                                                                                                                                                     |
| M4 · Collaboration            | Persistent shared answers and feedback, scoped files, discussions and managed intent events.                                                                                                                                                   | Qualify private dashboard delivery and the two-user revocation and recovery checks above.                                                                                                                                                                                                                                                                                |
| M5 · Product coverage         | Parallel lanes, Quorum, [GitHub delivery](lambda/shared/platform/intent-github-delivery.js) and [issue sync](lambda/shared/platform/postgres/intent-tracker.js).                                                                               | [Plan loading](lambda/shared/platform/intent-workflow.js) rejects native execution and per-unit PRs for parallel plans. [Draft setup](lambda/shared/platform/postgres/intent-drafts.js) requires gated autonomy. Qualify multi-repository partial failure and finish or explicitly scope native methodology, managed tools, customer MCP, notifications and maintenance. |
| M6 · Migration and resilience | [Offline history transfer](lambda/shared/platform/postgres/history-transfer.js) checks target emptiness and identity mappings.                                                                                                                 | For a fresh pilot, preserve existing AWS executions on AWS. Moving historical data would also require a DynamoDB and Neptune exporter, reconciliation and a restore rehearsal. Never import live durable histories as runnable jobs.                                                                                                                                     |
| M7 · Release and operations   | [Intent](.github/workflows/intent-release.yml) and [Quorum](.github/workflows/quorum-release.yml) release controls, [OpenTelemetry](lambda/shared/platform/azure/telemetry.js), [collector, dashboard and alerts](infra/azure/observability/). | Verify private OTLP delivery, trace continuity and alert routing. Exercise backup restoration, drain, rollback and reactivation. Establish capacity, retention, cost and recovery limits before widening access.                                                                                                                                                         |

## Go-live evidence still required

Run a controlled pilot only after cloud approval. Use the normal dashboard
with AWS credentials absent and AWS service endpoints denied. Import a GitHub
issue with attachments, start a pinned intent, park it at a mandatory gate
and destroy its worker. Restart the controller and restore the workspace and
conversation into a fresh session. Verify a stale callback and a revoked user
cannot advance the run. Confirm the worker cannot obtain pool management
credentials, use a managed identity or reach unapproved destinations.

Exercise a blocking sensor, a request for changes and parallel lane recovery.
Interrupt one repository merge and verify dependent units remain blocked.
Retry without creating duplicate PRs or prematurely closing the issue. Follow
the trace into Grafana, confirm no credential or document content appears in
telemetry, then rehearse rollback and database and Blob restoration.

## Local verification boundary

The dashboard follow-up passed 629 platform tests, 58 Azure mock cases,
38 release checks, 82 focused frontend tests and 12 workflow checks. The
React bundle built from the mock plan. The isolated Yjs package loaded
through its missing-identity guard. Live identity, private routing, the
container build and GitHub Actions remain unverified locally.

The earlier merge checks used disposable PostgreSQL, Azurite, DynamoDB Local and
Gremlin on loopback. They covered hosted intents, GitHub fixtures, Quorum,
collaboration, telemetry, AWS handlers and frontend regressions. Both frontend
provider builds and seven Azure service bundles built locally. Terraform
validation and mock plans covered the Azure root and AWS Yjs module. These
checks used local substitutes for external services. No infrastructure was
applied, no hosted model was invoked and no production data was transferred.

| Check                        | Result                                                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Azure, shared and Yjs suites | 599 tests passed, plus 47 adapter, credential, release and drain checks.                                                                                                                                                                    |
| AWS regressions              | 55 gate and stage-permission checks passed. The final handler run passed 979 tests, with some gate coverage repeated.                                                                                                                       |
| React                        | 535 intent-focused tests and 435 shell and notification tests passed. The selections overlap.                                                                                                                                               |
| Terraform                    | 53 Azure mock cases and 18 AWS Yjs cases passed. AWS validation reported deprecation warnings.                                                                                                                                              |
| Release tooling              | 845 tests passed on the integrated image fix at `164360a8` in a temporary checkout without spaces and with a color-capable terminal. Two SSO tests assume an unescaped path and one terminal-color test assumes `TERM` differs from `dumb`. |
| Documentation                | Strict build and link checks passed, along with 31 Python tests.                                                                                                                                                                            |

After the issue lookup change, 42 packaging, deployment simulation,
telemetry and image-input checks passed on `19199f3a`. Lint and dependency
checks completed with warnings. Formatting, SDK alignment and secret checks
passed.

The local runs used temporary service processes because Docker was unavailable.
The full backend and frontend suites, container builds and live-cloud
acceptance remain outside this focused assessment.
