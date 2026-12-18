# Azure migration gap assessment

**18 December 2026 · [awgeorge PR #1](https://github.com/awgeorge/sample-collaborative-ai-dlc/pull/1) · code at `19199f3a`, including `main` at `2416aad7`**

**Decision — keep hosted starts disabled.** The repository has a locally tested
path for gated Copilot work with GitHub. The deployment still needs a way to
connect that path to the dashboard and shared editing. A production cutover
also requires live evidence of isolation, recovery and rollback.

This assessment uses the [approved plan](AZURE_PLATFORM_PLAN.md), including
the M0–M7 exit conditions and acceptance matrix. The first target is one
workforce Entra tenant, per-user Copilot consent, GitHub and the existing React
dashboard. The [implementation guide](docs/development/azure-platform.md)
describes the individual components. The [API](lambda/azure-api/http.js)
reports `cloudQualified: false`, derives execution availability from the
configured controller and returns `501` for unported routes.

## What blocks the first pilot

### 1. Connect the dashboard to the active release

The [intent lifecycle](scripts/intent-lifecycle.mjs) controls private hosts and
database admission. The [API launch profile](lambda/azure-api/config.js)
defaults to off. [Application settings](infra/azure/quorum-applications.tf)
and [GitHub bindings](infra/azure/intent-release.tf) supply repository
metadata, but the release workflow leaves the API's hub, storage account,
model and `INTENT_RELEASE_SHA256` to the operator. A stale digest fails the
[admission check](lambda/shared/platform/postgres/intent-drain.js). Issue
import also needs a [separate reader App and signing key](lambda/shared/platform/azure/intent-github.js).

**Next code change.** Add a preflight that compares the stopped dashboard
API's non-secret configuration with the approved release manifest and the
controller route before activation and after rollback. Check the OAuth client,
model, repository bindings, optional reader identity and admission digest.
Keep admission writes with the verifier. The API needs no pool or task hub
credentials. Cover a mismatched digest, stale hub, missing reader key and
interrupted rollback. Verify a fresh intent starts on the selected release
and an existing intent keeps its original binding.

### 2. Deliver the dashboard and shared editing together

The [Entra client](frontend/src/services/auth-entra.ts),
[Azure Yjs host](lambda/yjs-server/server-azure.js) and
[Web PubSub adapter](lambda/shared/platform/azure/realtime.js) exist.
The [Azure root](infra/azure/) has private Functions and storage resources.
It lacks a complete frontend and Yjs rollout, browser-facing routes and
Web PubSub provisioning or binding to an existing service.
[Host configuration](lambda/shared/platform/azure/configuration.js) enables
collaboration and event delivery separately. Configuring one leaves the other
unavailable.

Wire the frontend origin, Entra redirects, API and consent routes, Yjs
WebSocket routing, the shared versioned document secret, and intent-scoped
PubSub permissions. Verify two signed-in users can edit, reconnect after an
owner restart and recover exactly one draft. Revoke one user's membership and
verify both edits and event access stop. Preserve the viewer's read-only role.

### 3. Prove what the worker can deliver

The [governed tool list](lambda/shared/platform/intent-session.js) and
[gateway](lambda/shared/platform/intent-mcp-http.js) cover questions,
artifacts, approvals, issue inputs and bounded workspace edits. The plan also
requires build and test evidence on a representative repository. A general
project toolchain and managed-environment qualification remain open. Keep
direct shell and credential access disabled. Define the supported toolchain,
run checks in isolation against the exact revision and block delivery on
missing or failed required checks.

### 4. Run the Azure checks on pull requests

The [unit workflow](.github/workflows/test.yml) invokes `npm test` and
`npm run test:release`. The [default Vitest configuration](vitest.config.js)
collects workspace-level tests. The nested platform tests have a
[separate configuration](vitest.platform.config.js). No PR workflow invokes
`npm run test:platform` or `npm run test:azure-infra`. Add credential-free
jobs for both, with local service containers and Terraform mock providers.
A green AWS job alone cannot establish that the hosted controller works.

## Remaining scope against the plan

| Milestone                     | Evidence in the branch                                                                                                                                                                                                                         | Remaining exit condition                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M0–M1 · Compatibility         | [Provider contracts](lambda/shared/platform/contracts.js), [stage rules](lambda/shared/stage-access.js) and shared gate DTOs. Local checks exercised both providers.                                                                           | Finish the call-site and graph-query inventory. Check older AWS replay histories and upgrade fixtures against the supported release versions.                                                                                                                                                                                                                            |
| M2 · Persistence and identity | [PostgreSQL repositories](lambda/shared/platform/postgres/), [Entra and Blob integration](lambda/shared/platform/azure/) and a separate Terraform root.                                                                                        | Bootstrap least-privilege database roles and schema, qualify Entra guest and role mappings, and account for remaining REST and graph operations.                                                                                                                                                                                                                         |
| M3 · Hosted execution         | [Controller](lambda/azure-api/intent-controller-host.js), [release-pinned starts](lambda/shared/platform/postgres/intent-workflow.js), checkpoints, gates, cancellation and rewind.                                                            | Close the API binding gap above. Prove a real run survives host loss, credential rotation and duplicate callbacks.                                                                                                                                                                                                                                                       |
| M4 · Collaboration            | Persistent shared answers and feedback, scoped files, discussions and managed intent events.                                                                                                                                                   | Complete dashboard delivery and the two-user revocation and recovery checks above.                                                                                                                                                                                                                                                                                       |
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

The merge checks used disposable PostgreSQL, Azurite, DynamoDB Local and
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
