# Azure adapter migration handoff

**2026-12-18 update.** The owner resumed code-only work on trusted controller
activities with focused local tests. The controller changes are local to
`codex/azure-controller-activities` and are absent from the published checkpoint.
Hosted execution and deployment stay disabled.

**Published code checkpoint:** [awgeorge/sample-collaborative-ai-dlc, branch georwi01-risk-local-collaborative-ai-dlc](https://github.com/awgeorge/sample-collaborative-ai-dlc/tree/georwi01-risk-local-collaborative-ai-dlc), commit [`ce430b916c5b5aa0570095dfc8e2f329cf460974`](https://github.com/awgeorge/sample-collaborative-ai-dlc/commit/ce430b916c5b5aa0570095dfc8e2f329cf460974).

The migration is substantial but unfinished. This is a preserved work-in-progress
checkpoint, not a production-ready Azure deployment. No cloud provisioning or
deployment was performed as part of this migration; hosted execution remains
disabled. Publishing the checkpoint and these documents does not resume development.

Read the [approved target plan](AZURE_PLATFORM_PLAN.md) alongside the
[implementation guide](docs/development/azure-platform.md). The plan describes
the destination; the implementation guide describes what actually exists.

## What to give the next person

Give them the fork branch linked above and these two repository-root documents:
[HANDOFF.md](HANDOFF.md) and [AZURE_PLATFORM_PLAN.md](AZURE_PLATFORM_PLAN.md).
The branch contains the complete saved source checkpoint, including earlier
approved local Copilot/UI work as well as the Azure migration. It is not a
minimal Azure-only change.

The code checkpoint records 143 changed tracked files and 228 new source, test
and infrastructure files against baseline
`ce3749d42e444f812ddf6dd10670e773d1fbee42`. Subsequent documentation-only commits
may follow that code checkpoint on the same branch.

Private login homes, access launchers/keys, run logs, task histories, retained
task repositories/worktrees, database volumes, Terraform state/variable files,
installed dependencies, browser captures and generated builds are excluded.
Those remain on the original machine. A successor must use their own approved
accounts and authorization; no credential transfer is needed.

## Clone on another machine

Use a fresh checkout and your own authorized SSH setup:

```bash
git clone --single-branch --branch georwi01-risk-local-collaborative-ai-dlc git@github.com:awgeorge/sample-collaborative-ai-dlc.git collaborative-ai-dlc-handoff
cd collaborative-ai-dlc-handoff
git rev-parse HEAD
git merge-base --is-ancestor ce430b916c5b5aa0570095dfc8e2f329cf460974 HEAD
git status --short
```

The branch includes the code checkpoint and documentation followups, so its
current HEAD need not equal the code checkpoint SHA. The ancestor check must
succeed. No patch application or copying from private handoff bundles is needed.

Do not overwrite another person's edits or substitute a different upstream
revision. The published checkout contains migrations through
`019-user-retirement.sql`. The local controller branch adds
`020-quorum-dispatch.sql` and `021-intent-jobs.sql`. Coordinate the schema
upgrade across all PostgreSQL hosts. Cloning applies neither migration.

## Start reading here

1. [Implementation guide](docs/development/azure-platform.md): implementation
   inventory, known limits, configuration and local-check guidance.
2. [Approved plan](AZURE_PLATFORM_PLAN.md): target architecture and M0-M7
   milestones, not a statement that all milestones are complete.
3. [Platform adapters](lambda/shared/platform/): composition, API contracts, AWS
   adapters, Azure adapters, PostgreSQL repositories, migrations and focused tests.
4. [Shared engine data](lambda/shared/engine-data/),
   [worker HTTP transport](lambda/agentcore/engine-data-http.js),
   [Azure API](lambda/azure-api/) and [Azure broker](lambda/azure-broker/):
   shared authorization, worker-data HTTP and Azure entry points.
5. [Azure Yjs entry point](lambda/yjs-server/server-azure.js), its platform
   service/store, and the existing frontend auth/realtime/settings paths:
   collaboration and dashboard integration.
6. [Azure infrastructure](infra/azure/): a private foundation, **not** a full
   deployed application. `scripts/platform-*.mjs` provide bounded local
   migration/history/release tools.

## Implemented and locally exercised

- [Hosted telemetry and Grafana](docs/development/azure-platform.md#hosted-telemetry-and-grafana)
  provide opt-in OTLP export for trusted Azure services, trace correlation
  across delayed work and recovery, a dashboard and Prometheus alert rules.
  The collector, data sources and notification routing still need deployed
  qualification. Telemetry remains disabled by default.

- Provider composition/capabilities and immutable execution-provider binding,
  retaining legacy AWS interpretation and avoiding fallback to AWS.
- PostgreSQL execution ownership/attempt fences, human-answer persistence,
  outbox/receipt/usage/conversation records, membership/audits and scoped data.
- Trusted PostgreSQL activities for opening engine gates, resuming saved answers,
  enforcing pinned sensors on sequential and lane validations, issuing approval
  and override receipts, checking batch integration and recording approved learnings.
- Opt-in Durable Functions orchestration for pinned sequential and parallel plans.
  The controller schedules ready units, keeps lane questions independent,
  checks approvals and joins sealed workspaces before downstream dispatch.
  Local tests exercise signed single-use workers, cancellation, grant
  retirement and workspace recovery from immutable Blob checkpoints.
- Opt-in GitHub.com integration for hosted intents. The controller pins source
  commits, publishes approved work to run-specific branches and verifies
  every repository before releasing dependent units. A partial update
  resumes from its saved progress. New GitHub plans schedule draft pull
  requests on success, track merges and conditionally clean up generated
  branches after all repositories have delivered. Optional GitHub Issues
  integration imports an open issue, its discussion and supported files,
  posts delivery links and closes the issue after verifying all merges.
- [Hosted question drafts](docs/development/azure-platform.md#hosted-question-drafts-and-answer-recovery)
  support concurrent editing and recovery of unfinished answers. Stage
  contributors can edit without gaining submission rights. A completed or
  superseded gate closes its room and discards the draft.
- [Shared review feedback](docs/development/azure-platform.md#hosted-review-feedback)
  supports hosted stage, lane, walking skeleton and batch reviews offering
  **Request changes**. The dashboard recovers the latest checkpoint or
  seeds a new document from a saved backup. Only submitted feedback can
  reach the worker.
- [Hosted intent and gate attachments](docs/development/azure-platform.md#hosted-intent-and-gate-attachments)
  support manual uploads to drafts, individual questions and reviews.
  Each dispatch restores pinned files as read-only workspace references.
  Copilot authors can inspect text and small raster images by ID and request
  MarkItDown extraction for PDF, DOCX and XLSX through the same governed tool.
- Opt-in governed Copilot stages with a separate private Functions broker,
  single-use redemption, scoped question/output/artifact tools and recovery
  into a fresh CLI home. New GitHub code-generation stages give the author
  bounded file tools and enforce required plan approval before edits.
  Optional Terraform defines a private intent pool,
  restricted worker egress, stopped Functions sites, private endpoints and
  dedicated task hub storage. The manual release workflow
  binds the worker and three ZIPs to one candidate, checks the stopped sites
  and journals uploads. Optional managed stages fence admission, check
  PostgreSQL, Durable queues, instances and worker sessions, and activate
  or restore the last verified release. Hosted execution stays disabled.
- Walking-skeleton reviews and explicit parallel execution mode decisions.
  Batch review checks current document revisions and repository integration.
- Authenticated review and Quorum edit routes with an injected workflow listener.
  Quorum now prepares scoped prompts, retries unsafe rewrites once and applies
  approved documents together. The opt-in Durable Functions listener checks
  its task hub, schedules all three phase deadlines and retries signals. The
  private model endpoint checks per-user Copilot consent and stores temporary
  dispatch receipts. The opt-in Copilot runner signs one turn for a
  disposable worker and attempts session cleanup on every exit. Local
  tests simulate the pool and model. Optional Terraform defines restricted
  egress, three stopped private Function Apps, a token-only vault, identities
  and task hub. Local checks cover the packaged hosts, approved ZIP digests
  and simulated OneDeploy success and failure paths. The manual Quorum
  workflow binds an OCI worker and three ZIPs to one release manifest,
  with separate image publisher and application deployment identities.
  The application deployer checkpoints OneDeploy IDs in a private versioned
  blob with linked checkpoint hashes and optional independently retained
  receipt anchors. ZIP-only recovery and rollback verify both workers and drain
  evidence before uploads and final receipts. A partial rollback keeps
  the displaced pool identity for retry. For older rollbacks, `history`
  verifies the retained checkpoints and selects the last forward attempt.
  A separate `reconcile` stage can restore that worker identity after
  approval without deploying anything.
  The protected readiness stage checks a retained pool rollback against
  PostgreSQL, task hub instances and queues, both pools and a saved
  Terraform plan. Restore repeats those checks and can resume after an
  interrupted switch or ZIP deployment.
- Existing dashboard APIs for spaces, drafts, settings, discussions, files,
  artifacts/history/editing, stored execution detail/transcripts/audits, directory,
  access requests and supported member/account lifecycle.
- Artifact, code-file, question/steering, discussion and captured-delivery graph
  evidence with source/revision/lane identities; project knowledge and learning
  rules; bounded projections and inactive historical transfer.
- Catalog authoring, immutable pins, release registry/channels/custom-fork
  decisions and loopback-only reviewed-bundle publication tooling.
- Opt-in dashboard configuration and startup of Copilot intents.
  Configured drafts capture an immutable methodology release and project
  settings. Trusted controller activities handle admission, cancellation,
  listener recovery and multi-lane rewind.
- Single-tenant Entra verifier/MSAL facade; separate per-user Copilot consent,
  binding/revocation code; Key Vault signing and grant retirement adapters.
- Production Yjs protocol with PostgreSQL leases/Blob checkpoints and local
  two-identity persistence/restart/revocation exercises; application events
  remain separate from collaborative document sync.
- Shared signed engine-data store/catalog/graph contracts. The latest worker
  graph boundary supports bounded reads, discussion context and inspection,
  stage-owned file ingestion, consumed-steering evidence and same-lane/section
  archival with SQL fences.
- Separate Azure infrastructure foundation, package guards, additive migrations
  and explicit unsupported-operation behavior.

Implementation details and limits in the
[implementation guide](docs/development/azure-platform.md) take precedence over
this abbreviated inventory. For example, application-account retirement does
not delete an Entra identity. Imported PR history remains read-only.

## Unfinished code versus deferred cloud checks

**Missing or incomplete code:**

- Hosted Codex token integration and end-to-end agent execution with live providers.
- Remaining worker blob/realtime namespaces, runtime MCP/assist,
  derivation/enrichment and controller-wide graph mutations.
- Remaining gate kinds, other hosted trackers,
  other hosted Git providers and autonomous stage approvals.
- Upstream import/build orchestration and hosted release publication.
- Remaining lifecycle/API parity.
- Managed environments, native methodology, complete multi-lane/Git/tracker
  delivery/recovery and associated operational controls.
- AWS extraction, complete data/identity migration, operational backup/restore,
  resilience/capacity rehearsals and full deployment/release wiring.

**Implemented components still needing actual configuration/qualification:**

Entra browser/API identity, per-user OAuth/Copilot entitlement, Key Vault,
Blob/Web PubSub, Quorum container isolation and egress, the Linux worker
build and scan, private ACR and Functions publication, GitHub environment
protections, GitHub App permissions, PR delivery, branch deletion, infrastructure
and managed service integration. Local tests
and mocked Terraform plans do not establish this.

The runtime isolation proof is particularly important: pool-wide management
credentials must not reach agent workers, worker identity/egress must meet the
intended boundary, and checkpoint/resume must survive worker destruction.

## Controller write authority

The owner chose trusted workflow activities on 2026-12-17. The controller
passes the run ID it captured when scheduling the activity. Using the run
currently on the execution would let stale work act for its replacement.
Signed grant formats and AWS behavior are unchanged. The PostgreSQL store
restricts execution grants to reads. A worker can establish or repeat its own
stage claim. The controller must claim a replacement callback before
dispatching a new worker for a parked stage.

The [intent host](docs/development/azure-platform.md#durable-functions-intent-orchestration)
uses a separate task hub from Quorum. Its entry point is trusted controller
code with a dedicated dispatcher. The [dashboard startup profile](docs/development/azure-platform.md#creating-and-starting-hosted-intents)
defaults to disabled. It requires a registered methodology, matching
controller settings, read access to the admission hash and a separately
activated application release. Keep the API hash in sync after rollback.
The [hosted lifecycle controls](docs/development/azure-platform.md#hosted-cancellation-listener-recovery-and-rewind)
use the displayed run version. Recover an interrupted listener on its original
run. A stage rewind requires active admission and the new starter's connection.
The [hosted lane scheduler](docs/development/azure-platform.md#hosted-parallel-lanes-and-multi-lane-rewind)
supports dashboard starts with approved GitHub repositories. Artifact-only
workflows can also start without repositories.
The [GitHub integration guide](docs/development/azure-platform.md#hosted-github-integration-and-merge-recovery)
covers project bindings, the separate GitHub App signing key, workspace
limits and recovery after partial publication. The profile defaults off.
Before enabling [hosted PR delivery](docs/development/azure-platform.md#hosted-github-pull-requests-and-cleanup),
update GitHub App permissions and reapply the optional drain SQL to count
active delivery leases.
[Hosted GitHub Issues](docs/development/azure-platform.md#hosted-github-issues)
needs a separate reader App for the API, repository-level opt-in and
Issues write permission for the private controller. Qualify both Apps
and the visibility of cross-repository links before activation. Check the
API download host allowlist and whether imported files may be shared with
space readers and Copilot. History transfer rejects bundles containing
private intent file records or pinned references. Earlier hosted runs retain
text-only gates. Their pending structured questions still support drafts
while the original callback is current. Upgrade the Yjs host with the API,
controller, dashboard and gateway before enabling shared answers and review
feedback. Qualify upload limits and interruption recovery before activation.
Restarting a unit stage affects every lane and may reset the whole section.
Upgrade the API, dashboard, controller, broker, gateway and worker together.
The
[isolated dispatch guide](docs/development/azure-platform.md#isolated-intent-workers)
covers the job lease, signed pool protocol and recovery after worker loss.
Keep the original profile available until every running and parked intent
has finished and session cleanup has succeeded.

The [hosted packaging guide](docs/development/azure-platform.md#hosted-intent-packages-and-private-endpoints)
covers the image build context, three separate ZIPs and opt-in private
endpoints. Use the runtime version from the generated context and pin the
published image independently. The [private pool and release guide](docs/development/azure-platform.md#private-intent-pool-and-release)
covers the Terraform inputs, protected environments and stopped-site retries.
For new installations the [managed Functions and hub guide](docs/development/azure-platform.md#managed-intent-functions-and-task-hub)
covers the two provisioning passes. Bootstrap with `intent_host`, then pin
the returned site names and hub account alongside the approved worker.
Existing external sites keep their original binding when this option is
absent. For [managed maintenance](docs/development/azure-platform.md#hosted-intent-drain-activation-and-rollback)
review the separate admission SQL, identity grants, retained workers and
protected approvals. Drain before infrastructure changes. Rollback leaves
hosts stopped until a separate activation. Consent integration still needs
live configuration.
The controller has no HTTP start route.

The [governed Copilot guide](docs/development/azure-platform.md#governed-copilot-intent-stages)
covers the starter's pinned account, the separate redemption ZIP and the
private tool handler. Keep the broker off public routes and out of the
Quorum release. Do not reset a sent job or retry an ambiguous redemption.

The [activity contract](docs/development/azure-platform.md#trusted-controller-activities)
describes the gate lifecycle and recovery checks. For sequential human validation,
the trusted host supplies the captured dispatch and the pinned release inputs to
`openEngineGate`. It passes the captured attempt to `resumeHumanTask`. The
controller rechecks the evidence and commits consumption, the
approval, any sensor override and their audit events together. A revision writes
no receipt. Only an approved lesson can proceed to `recordGateLearning`.

The local integration test follows signed worker evidence through the workflow
relay to both receipts and the stored learning. Before enabling this path, the
host must pass the pinned inputs and the worker and gateway must both support
sensor plane and applicability. These fields are additive and need no SQL
migration. Older gates remain readable and resumable but cannot issue new
approvals through this activity.

[Parallel review](docs/development/azure-platform.md#parallel-review)
covers independent lane approvals, the solo review and the choice between
gated batches and autonomous lanes. Refresh the promoted plan after consuming
the choice. Batch decisions leave unit state to the scheduler.
The [HTTP contracts](docs/development/azure-platform.md#local-gate-and-quorum-http-contracts)
describe the opt-in listener, Quorum edit identity and phase-specific recovery.
The [Quorum guide](docs/development/azure-platform.md#quorum-dispatch-and-timeout-recovery)
describes the dispatcher, stable retry keys and deadline checks.
The [Durable Functions listener](docs/development/azure-platform.md#durable-functions-listener-for-quorum)
consumes only Quorum messages. The [dispatcher and task hub guide](docs/development/azure-platform.md#quorum-model-dispatch-and-task-hub)
covers migration 020, managed identity settings, consent, recovery and the
separate private host package. Dispatch defaults off. The
[isolated Copilot runner guide](docs/development/azure-platform.md#isolated-copilot-runner-for-quorum)
covers the signed session protocol, pinned pool and key, worker packaging
and offline CLI regression check. The
[Quorum pool and bootstrap guide](docs/development/azure-platform.md#quorum-pool-and-hosted-bootstrap)
covers the optional Terraform inputs and separate controller, consent and
database outputs. [Restricted egress](docs/development/azure-platform.md#restricted-quorum-egress)
defaults off. [Functions packaging and deployment](docs/development/azure-platform.md#quorum-functions-packages-and-deployment)
keeps publication separate from builds. All sites and hosted dispatch stay
disabled. Drain active edits before changing pools, egress or vaults.
Existing connections require fresh consent when switching to the token-only vault.
Preserve v1 activity order and keep the
original hub and route available until active edits drain. Worker grants are
unchanged. Hosted deployment, inference and recovery checks remain deferred.

The [worker publication and release guide](docs/development/azure-platform.md#quorum-worker-publication-and-release-automation)
covers the new optional publisher, candidate approval, private runner
and staged release. The worker digest must be pinned by a separately
approved infrastructure change before the applications stage. The
[recovery and rollback guide](docs/development/azure-platform.md#quorum-release-recovery-and-rollback)
covers the new `journal_url` binding, protected `QUORUM_RELEASE_FROM` value,
retained candidates and interrupted submissions. ZIP-only `recover`,
`rollback`, `history` and `reconcile` require the protected `quorum-zip-recovery`
environment, destination binding and drain verifier. The
[legacy reconciliation guide](docs/development/azure-platform.md#reconcile-a-legacy-quorum-zip-rollback)
covers the read-only `history` receipt. Review its `reconciliation` object
for `QUORUM_JOURNAL_RECONCILIATION` before repairing a missing `zip_source`.
Refresh older approvals to include `history_sha256`. The repair repeats
selection and verifies every intervening checkpoint. Keep `journal_anchor`
outside storage for the protected `QUORUM_JOURNAL_ANCHOR` check. Review
the narrower journal role and container destruction guard before rollout.
Unknown submission IDs still require investigation. The
[pool restoration guide](docs/development/azure-platform.md#quorum-worker-pool-restoration)
covers retained worker selection and the separate `quorum-pool-restore`
environment. The [drain and readiness guide](docs/development/azure-platform.md#quorum-drain-verification-and-rollback-readiness)
covers the optional verifier identity, reporting view and protected
`QUORUM_DRAIN_BINDING`. Existing verifier setups need queue service Reader
access and a refreshed binding with `partition_count`. Rollback requires
the exact queue inventory and zero messages before and after the instance
scan. Preview leaves the release journal and deployment untouched.
Pool creation, egress changes and cleanup remain independent.
Keep `QUORUM_RELEASES_ENABLED` and `QUORUM_POOL_RESTORE_ENABLED` unset.
The manual workflow has no deployment authority in this code-only scope.

## Confirmed decisions and constraints

- Full-platform Azure is the target; retain AWS and local support.
- Reuse the production dashboard and domain logic, not a parallel dashboard.
- PostgreSQL is the recommended Azure state/knowledge baseline; Cosmos is not
  assumed compatible with existing transaction/Gremlin contracts.
- First identity profile: one workforce Entra tenant, including invited guests.
- Each user explicitly authorizes their own Copilot account. Entra sign-in,
  Copilot entitlement and repository credentials are separate.
- **Code-only migration work.** No cloud provisioning, live qualification,
  paid inference, real credential changes or automatic migrations. The
  checkpoint and documentation pushes were separately authorized; they do not
  authorize further remote publication or deployment.
- Hosted execution stays disabled. Missing code must not be described as only
  an unrun cloud check.
- Preserve existing local data and old AWS durable replay behavior.
- Do not claim completion until the supported feature matrix and acceptance
  gates are actually satisfied.

## Validation evidence and economical restart

The [hosted metrics follow-up](docs/development/azure-platform.md#reading-the-hosted-dashboard)
through `00369f0f` passed 586 focused backend tests and 27 packaging,
release and observability checks on 2026-12-18. All seven host packages built
locally. Two synthetic batches through a loopback TLS Collector produced
positive readings for all 17 Prometheus queries in the 18-panel dashboard.
Promtool checked five rules and their fixtures. The dashboard replaces the
unsupported Copilot credits panel with worker, gate, intent and ready queue
measurements. The operational thresholds need tuning against production load.
No hosted settings or Grafana resources were changed.

Hosted observability through `a0ebe98f` passed 579 focused backend tests,
196 frontend service tests, 27 packaging, release and observability checks
and 52 mocked Terraform plans on 2026-12-18. The frontend build passed.
A loopback TLS Collector forwarded all three signals to a local test receiver.
Local Prometheus matched all 13 dashboard metric queries. Promtool exercised
alert firing and recovery. No Azure or hosted Grafana services were contacted
for this validation.

Hosted review feedback through `afa4ef38` passed 460 focused backend tests
using local PostgreSQL and Azurite, 220 dashboard tests and three packaging
checks on 2026-12-18. The dashboard build passed. Coverage includes concurrent
edits, cold Yjs restart, listener recovery, permission changes, isolated lanes,
rewind, late saves and retrying checkpoint deletion. Deployed collaboration
and live identity checks remain unverified.

Hosted question drafts through `ae2c02aa` passed 453 focused backend
tests with local PostgreSQL and Azurite, 79 dashboard tests and three
packaging checks on 2026-12-18. Two editors shared a question and a fresh
Yjs server restored a checkpoint newer than the saved API draft. Tests
also covered callback compatibility, stage permissions, lane isolation,
late writes and cleanup retries. No deployed services were exercised.

Hosted MarkItDown extraction through `7552c593` passed 376 focused backend
tests with local PostgreSQL and Azurite, 117 dashboard tests, 33 packaging
checks and two offline CLI checks on 2026-12-18. The dashboard build passed.
The bundled proxy extracted generated PDF, DOCX and XLSX files with the
real Python converters. Eight refusal cases passed. Linux AMD64 wheel
hashes were checked locally. Docker was unavailable, so the image build
and deployed behavior still need verification.

Hosted manual and gate uploads through `0c2da263` passed 425 focused
backend tests on fresh local PostgreSQL and Azurite, 262 dashboard tests,
32 packaging checks and two offline Copilot CLI checks on 2026-12-18.
The dashboard build passed. Coverage includes loss of access during a write,
lost acknowledgements, concurrent answers, private gateway reads on resume,
lane isolation and rewind. No live provider or cloud deployment was used.

Hosted issue attachments through `0c76e800` passed 363 focused backend
tests on fresh loopback PostgreSQL and Azurite, 226 dashboard tests,
32 packaging tests and two offline Copilot CLI checks on 2026-12-18.
The dashboard build passed. Tests used simulated GitHub responses and
a local model endpoint. Live downloads and deployed recovery remain untested.

Hosted GitHub Issues through `376bf968` passed 365 focused backend tests
on loopback PostgreSQL and Azurite, 653 dashboard tests and 25 packaging
and publication tests on 2026-12-18. The dashboard build passed. Tests used
local Git repositories and simulated provider responses for issue import,
lost comments and close requests, access denial and target drift between
merge confirmation and closure. No live issues or cloud resources changed.

Hosted GitHub delivery through `b0ba5416` passed 337 focused backend tests
on loopback PostgreSQL and Azurite, 462 dashboard tests and 25 packaging
and publication tests on 2026-12-18. The dashboard build passed. Disposable
Git repositories exercised merge and squash history, concurrent ref updates,
lost responses and conditional deletion. GitHub HTTP, signing and Durable
delivery were simulated. No remote branches, pull requests or cloud resources
were changed.

Hosted GitHub integration through `9c800b77` passed 305 focused platform
tests on loopback PostgreSQL and Azurite, 451 dashboard tests and 25
packaging and publication tests on 2026-12-18. The dashboard build passed.
Disposable local Git repositories exercised real tree and commit objects,
lost acknowledgements, branch drift, partial updates and repeated recovery.
The governed runner used an offline CLI stand-in. GitHub HTTP, Key Vault
and Durable delivery were simulated. No live GitHub or Azure setup was performed.

Hosted parallel scheduling and multi-lane rewind through `ac10fa36`
passed 291 focused platform tests on loopback PostgreSQL and Azurite,
448 dashboard tests and 25 packaging and publication tests on 2026-12-18.
The dashboard type check and build passed. Coverage includes independent
questions, wave revisions, lost replies, changed dependency plans, partial
repository evidence, parked siblings and retained workspace recovery.
Durable delivery and provider calls were simulated. Live deployment and
Git integration were outstanding at that checkpoint.

Hosted cancellation, listener recovery and rewind through `736199c1`
passed 234 focused platform tests on loopback PostgreSQL and Azurite,
446 dashboard tests and 25 packaging and publication tests on 2026-12-18.
The dashboard build passed. Tests covered concurrent requests, stale versions,
withdrawn access, admission drain, failed transactions, checkpoint selection
and fresh approvals on repeated rewind. Durable client and model calls were
simulated. Hosted delivery, credentials and session cleanup remain unqualified.

Hosted intent startup through `d454dcee` passed 143 focused platform tests
on local PostgreSQL and Azurite, 299 dashboard tests and 25 packaging and
publication tests on 2026-12-18. The dashboard type check and build passed.
The hosted startup test used a simulated Durable client and dispatcher.
Live identity, consent, listener delivery and worker execution remain
unqualified.

Managed intent maintenance through `95d00be9` passed 126 focused release
and packaging tests, 50 mocked Azure Terraform plans and 32 intent tests
using disposable loopback PostgreSQL 17.7 on 2026-12-18. Azure responses
were simulated. Live registration, permissions, queue and session visibility,
admission cutover and rollback still need deployment qualification.

Private intent hosting through `dca91b8b` passed 48 mocked Azure Terraform
plans, 100 focused packaging and release tests and four host tests on
2026-12-18. The host tests used disposable loopback PostgreSQL 17.7 with
the platform migrations and a focused Vitest configuration because Docker
was unavailable. Managed and external deployment settings passed startup
and publication checks. Live DNS, VNet routing, RBAC, deployment and
Durable storage initialization still need qualification.

Intent release automation through `95e0a760` passed 110 focused tooling
tests and 35 Terraform mock plans on 2026-12-18. Local checks loaded isolated
ZIPs and verified generated bindings with the startup and deployment parsers.
Registry, journal and OneDeploy calls used simulated transports. Docker was
unavailable, so the OCI build and scan used fixtures. No workflow ran against
GitHub, no Azure resources changed and no live network or provider was tested.

Hosted intent wiring through `d493f16e` passed 407 focused platform and
agent tests, 11 worker and Functions tooling tests, one native offline CLI
test and 26 Terraform mock plans on 2026-12-17. Disposable PostgreSQL,
Azurite and loopback HTTPS covered grant checks, redemption, park and
resume. A signed stage ran from the generated bundle with a substitute
executable. Docker was unavailable. The Linux image build, private network,
managed identities, hosted pool and live provider calls remain unverified.

Governed Copilot integration through `9f77ef53` passed 352 focused platform
tests, 229 agent tests, 84 gateway tests, eight Azure packaging tests and
one native CLI contract test on 2026-12-17. Local fixtures used disposable
PostgreSQL and Azurite. Docker was unavailable, so the two AWS ownership
tests used a loopback Moto DynamoDB emulator. One exercise ran a substitute
CLI through the actual stage runner, stdio proxy and private HTTPS tools.
Another ran the pinned native CLI against fixed loopback provider replies,
called a synthetic tool and resumed from a fresh home. No real credentials,
cloud resources or live model calls were used.

Sequential Durable Functions orchestration through `85aa31b6` passed 275
focused platform tests and eight Functions packaging and deployment tests
on 2026-12-17. With Docker unavailable, the focused suites used disposable
loopback PostgreSQL 17 and Azurite, SDK replay histories and an injected
dispatcher. A rerun needed a fresh database because the earlier API fixture
had removed its Blob container. Lint and dependency checks reported 93 and
37 warnings with zero errors. Hosted dispatch, live replay and worker
termination and recovery remain unqualified.

Quorum journal retention and integrity checks through `8603ea81` passed
210 focused release, workflow and packaging tests and 21 Terraform mock
plans on 2026-12-17. Simulated Blob responses covered missing versions,
removed retry pairs, stripped metadata and truncation behind an anchor.
Terraform validation, Actionlint, formatting and secret checks passed.
Lint and dependency checks reported 93 and 37 warnings with zero errors.
Live permissions, retention and the role transition remain unqualified.

Automated Quorum journal history verification through `b6db898d` passed
200 focused release, workflow and packaging tests on 2026-12-17. Local
fixtures exercised paginated listings, stale source selection, deleted
or rewritten checkpoints, retried submissions and races during drain.
That revision returned the original four fields from `history`.
Actionlint and formatting passed. Lint and dependency checks reported 93
and 37 warnings with zero errors. The protected repair still requires
independent approval. Permanently deleted writes can leave no evidence
in a listing. Live Azure access and recovery remain unqualified.

Quorum legacy journal reconciliation through `0b132a95` passed 191
focused release, workflow and packaging tests on 2026-12-17. Simulated
Blob and OneDeploy responses covered lost acknowledgements, stale versions,
reused operation IDs, missing history and resumed ZIPs. Tests also blocked
route drift and work arriving during the drain. Actionlint passed. Lint
and dependency checks reported 93 and 37 warnings with zero errors.
At this checkpoint the operator selected the source version manually.
Azure version reads, identity grants and deployment remained unqualified.

Quorum ZIP-only rollback and recovery through `0f94adb3` passed 169
local release and packaging tests on 2026-12-17. The simulated release
covered a busy displaced pool, queued work between uploads, stale
checkpoints, initial recovery and replay with no uploads remaining.
Actionlint and formatting passed. Lint and dependency checks reported 93
and 37 warnings with zero errors. The new protected environment, OIDC
trust, private connectivity and live deployments remain unqualified.

Quorum queue verification and rollback hardening through `2ef0ad98`
passed 174 focused runtime tests, 163 release and packaging tests and
21 Terraform mock plans on 2026-12-17. An in-memory Azurite queue
check covered two empty scans and blocked delayed control and visible
work-item messages. ARM inventory, federation, the Instances table and
sessions were simulated. Local tests reproduced work arriving after a
reservation, route drift between ZIPs and mismatched partial switches.
All four Azure builds, formatting and secret checks passed. Lint and
dependency checks had 93 and 37 warnings respectively with zero errors.
Live Azure grants and provider behavior remain unqualified.

Quorum drain verification through `019ff5b2` passed 166 focused runtime
tests, 152 release and packaging tests and 20 Terraform mock plans on
2026-12-17. Disposable PostgreSQL verified admission exclusion, lock
loss, aggregate-only access and denied reads. Release fixtures covered
busy work during planning, stale journal versions and retry after a switch.
The four Azure builds, Actionlint, formatting and secret checks passed.
Lint and dependency checks reported 93 and 37 warnings with zero errors.
No live infrastructure, identity, database or workflow changes were made.

Quorum pool restoration through `8837a5a7` passed 144 focused release and
packaging tests and 19 Terraform mock plans on 2026-12-17. The local
restore executor simulated plan inspection, an interrupted switch, route
readback and resumed ZIP rollback. Actionlint, formatting, secret checks
and the strict docs build passed. Lint and dependency checks reported 93
and 37 warnings respectively with zero errors. No live Terraform apply,
Azure operations, service activation or GitHub workflow ran.

Quorum recovery and rollback through `6ee4b5ab` passed 133 focused
release and packaging tests and 16 mocked Terraform plans on 2026-12-17.
In-memory registry and Blob transports covered competing publishers,
interrupted operations, partial and complete rollback and stale receipts.
The offline dependency install, Actionlint, formatting and secret checks
passed. Lint and dependency checks reported 93 and 37 warnings respectively
with zero errors. No live Azure operations or GitHub workflow runs occurred.

Quorum release changes through `01ccd082` passed 121 focused tooling tests,
114 runtime tests across eight files and 15 mocked Terraform plans on
2026-12-17. The runtime checks used disposable loopback PostgreSQL 17.7.
Actionlint, shell syntax, Azure builds, formatting and secret checks passed.
Lint and dependency checks had 93 and 37 warnings respectively, with zero
errors. Three real ZIPs and a fixture OCI layout verified together. The
registry SDK used a fake transport. Docker was unavailable, so the real
Linux build and Trivy scan remain unverified. No workflow, publication,
cloud provisioning or hosted execution ran.

Quorum egress and application wiring through `5d946322` passed 12
Terraform mock plans, 21 packaging and deployment tests, and 367 focused
tests across 24 files on 2026-12-17. The runtime checks used Node 22,
a temporary Vitest configuration and disposable loopback PostgreSQL 17.7.
Repeat offline builds produced matching ZIP digests. Lint and dependency
checks reported 93 and 37 warnings respectively with zero errors. No
image, application or infrastructure was published or deployed. Confirm
session routing and stopped-site publication in a separately approved
environment before relying on either.

Quorum pool and private bootstrap changes through `42aad3ba` passed 367
focused tests across 24 files on 2026-12-17 with Node 22, a temporary
Vitest configuration and disposable loopback PostgreSQL 17.7. Seven
Terraform mock plans, validation, formatting, the public-key check and
the JavaScript route comparison passed. The API, consent, private host,
worker context and Azure Yjs builds passed, along with 14 packaging tests.
A clean offline install checked entry points. The private package registered
only the model route against the disposable database and denied an
unauthenticated call. Lint and dependency checks had 93 and 37 warnings
respectively, with zero errors. No cloud resources, images or apps were
deployed. The ARM payload, private networking and managed service behavior
still require live qualification.

The Quorum runner through `6e834ab5` passed 364 focused tests across 24
files on 2026-12-17 with Node 22, a temporary Vitest configuration and
disposable loopback PostgreSQL 17.7. A signed loopback worker exercised
the private host and receipt replay. All 15 focused tooling tests passed,
including the standalone package and an offline native CLI against fixed
loopback replies. The pinned CLI offered 17 default tools for an empty
tool list. Limiting the list to the independently disabled `ask_user`
tool produced a single request with no tools. Keep that regression test
when upgrading the CLI.

The Azure API, broker, private model, worker context and Yjs builds passed.
A clean offline install checked the three Functions packages and their
route separation. The Linux x64 worker image was not built on this Mac
because Docker was unavailable. The worker package test used a fixture
executable. Azure session routing, credential isolation, controlled egress,
shutdown and real Copilot entitlement remain unverified.

Quorum model dispatch and task hub changes through `fc797e5c` passed 348
focused tests across 24 files twice on 2026-12-17. Both runs used Node 22,
a temporary Vitest configuration, a fresh loopback PostgreSQL 17.7 database
and disposable Azurite 3.35.0 containers. Reusing the first exploratory
database after the API suite removed its blob container caused one stale
catalog reference failure. Give each run a new database as well as new
containers. Tests covered simulated inference, signed service tokens,
distinct requester and reviewer consent, revocation, duplicate dispatch,
lost responses, timeouts, history transfer and existing AWS replay.
The API, consent, private model and Azure Yjs builds passed. A clean offline
install checked package imports, migration inclusion and route isolation.
All 13 Lambda packaging tests passed. Lint reported 93 warnings and the
dependency check reported 37 warnings, both with zero errors. The extra
warning flags the eleventh production caller of the shared HTTP helper.

The Quorum listener changes through `1994b129` passed 273 focused tests
across 17 files twice on 2026-12-17 with Node 22, a temporary Vitest
configuration and disposable loopback PostgreSQL 17.7. The pinned Durable
Functions SDK replayed local histories and sent requests to a loopback
test server. Tests covered lost acknowledgements, early and duplicate events,
termination during delivery, task retries, timer races, sweep recovery and
existing AWS replay. The 13 Lambda packaging tests, strict docs build,
link checks and 31 docs tooling tests passed. The Azure API, broker and Yjs
packages built locally. The isolated API install loaded its imports and
rejected missing configuration. Lint reported 93 warnings and the
dependency check reported 36 warnings, both with zero errors. No Azure
Functions host, cloud service or live model was used.

The parallel review and Quorum changes through `a3a47ea0` passed 635 focused
tests across 26 files twice on 2026-12-17. Both runs used Node 22, a temporary
Vitest configuration and the same disposable loopback PostgreSQL 17.7 and
Azurite Blob 3.35.0 services. Coverage included signed worker access, solo and
batch reviews, mode selection, document changes, role enforcement, simulated
Quorum dispatch, concurrent retries, missed timers and local AWS durable replay.
The Azure API, broker and Yjs builds, formatting, secret scan, strict docs
checks and 31 docs tooling tests passed. Lint reported 93 warnings and the
dependency check reported 36 warnings, both with zero errors. No frontend,
full backend, DynamoDB, Gremlin or hosted runs were part of this iteration.

On 2026-12-17 the local controller work through `b6b3e0df` passed 1,478 focused
tests across 38 files twice against the same disposable PostgreSQL 17.7
database. Coverage included lane isolation, sensor enforcement, multi-repository
batch integration, gate and Quorum authorization, concurrent decisions, stale
evidence, rollback, signal retries and local AWS durable replay. The Azure API,
broker and Yjs packages built locally. Formatting, secret scanning, strict
documentation checks and 31 documentation tooling tests passed. Lint reported
93 warnings and dependency checks reported 36 warnings, with no errors.

Docker was unavailable. The passing runs used Node 24, a temporary Vitest
configuration and a loopback Moto DynamoDB emulator. In an earlier attempt
without a configured endpoint, AWS rejected a test table request signed with
dummy credentials. No resources changed. The test helper now requires an
explicit endpoint. The full backend and frontend suites, DynamoDB Local,
Gremlin, Azurite and hosted workflows were outside these checks.

Latest reports before the stop:

| Scope                                                | Last reported result                   |
| ---------------------------------------------------- | -------------------------------------- |
| Platform contract suite                              | 188 passed                             |
| Focused AWS/runtime/question regression suite        | 264 passed                             |
| Earlier complete backend run                         | 12,187 passed; 5 skipped; 2 todo       |
| Release/tooling run                                  | 418 passed                             |
| Azure API/Yjs/worker packages and static/docs checks | Passed in the latest checkpoint report |

These are previously observed/reported checkpoints, not freshly rerun while
publishing this handoff and not cumulative test totals. The complete frontend
run last reported 3,950 passing tests at an earlier checkpoint; later frontend
changes received focused checks/builds. Do not claim a new full final-tree run
from these counts.

The final stop report confirmed no known half-finished edits or failing/pending
checks, and no known test/build processes still running. It also confirmed that
the full backend run preceded the final discussion-context changes. Older
intermediate checkpoint notes predate the latest code and must not be used as
the current completion inventory.

The broad backend investigation found and fixed an actual AWS catalog-repair
extraction regression. It also exposed app-bundled Git helper/template problems;
use a complete system Git installation for validation. A prior logging failure
was fixed in the local test configuration, and tooling was run serially after a
load-sensitive subprocess timing failure. Known dependency advisories remain.

Before a further milestone, inspect the published checkpoint and
any subsequent changes, then choose one bounded milestone with a spending limit
and stop condition. Do not immediately rerun every suite or start an open-ended
agent continuation.

Node 22.22+ or 24 and Docker are the documented local prerequisites. Install
declared dependencies only as needed; avoid changing shared Git hooks:

```bash
HUSKY=0 npm ci
HUSKY=0 npm --prefix frontend ci
```

The [implementation guide](docs/development/azure-platform.md) lists targeted
commands, including `npm run test:platform`, Azure package builds and
`npm run test:azure-infra`. Those use local tests or mocked foundation plans,
not proof of a functioning Azure deployment. Do not run `terraform apply`,
paid agent E2E, or migrations against retained user stores.

## Retained local state

The source checkpoint is committed and published on the fork branch above.
Publishing it did not transfer local authentication, task histories, retained
worktrees or databases, and did not restart local services.

Docker and retained local stores are shared-machine resources: do not stop
Docker Desktop, prune volumes or kill processes by name. The last confirmed
local-UI report said port 5197 was offline; it was not restarted for the handoff
and this is not a fresh service-status check. Cloning the repository does not
restore that UI's authentication or historical data.

The current authorization covers local code and focused tests only. A handoff
does not authorize spending another person's credits or switching accounts.
