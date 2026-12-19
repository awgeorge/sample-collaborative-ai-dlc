# Azure platform adapters

!!! warning "Implementation in progress: not a full Azure deployment"

    The repository contains working, locally tested adapter foundations.
    The complete application has **not** been ported or cloud-qualified.
    Azure workflow execution defaults to disabled. Missing routes and operations
    return explicit errors; they do not call AWS or return synthetic success.

AWS remains the default deployment. The existing local Copilot workflow and
collaboration preview retain their own private configuration, histories and
DynamoDB/Gremlin stores. They are not replaced by the PostgreSQL test profile.

## Independent provider choices

The platform provider (`aws`, `azure`, or the PostgreSQL `local` contract-test
profile) is separate from the coding agent and Git provider. Azure Repos and
Azure Boards are integrations, not Azure hosting adapters.

`lambda/shared/platform/index.js` loads only the selected provider. Callers
declare required capabilities; an unavailable capability fails rather than
selecting another cloud or credential. The Azure HTTP host reports
`release: foundation` and `cloudQualified: false`. Execution defaults to disabled.
Only the [hosted intent profile](#creating-and-starting-hosted-intents) enables startup.

New execution records capture a versioned `platform` binding. Older records
without it retain the legacy AWS interpretation. Existing AWS runtime-target
resolution refuses Azure/local bindings and unknown workflow-host versions;
it cannot turn a missing Azure target into an AWS runtime invocation.
The existing AWS durable host and its step names/order remain in place.

## Implemented boundaries

| Boundary                | Implemented code                                                                                                                                                                            | Current limit                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Composition and binding | Lazy provider loading, capability checks, immutable creation-time bindings, legacy AWS interpretation                                                                                       | Capabilities describe implemented contracts, not full feature parity                                                  |
| Execution persistence   | PostgreSQL execution/stage rows, ownership fences, human answers with outbox signals, outputs, metrics, receipts, conversation-state resume and unit scheduling records                     | Not every existing process-store operation has been ported                                                            |
| Intent orchestration    | Opt-in Durable Functions host, isolated sequential and parallel dispatch and recovery from scoped Blob checkpoints                                                                          | Requires a dedicated hub, pool, private hosts and explicit API opt-in                                                 |
| Worker data access      | Shared signed store/graph/catalog contracts, AWS compatibility exports, bounded HTTP transport, scoped knowledge/library reads and fenced stage/file/influence writes                       | Remaining graph operations, blob/realtime namespaces and live worker routing need integration                         |
| Membership              | Signed-in directory, audited member/role/removal APIs, discoverable spaces, owner-decided access requests, last-owner/deletion fences and persisted stage-role policy                       | Live tenant directory and outbound notifications remain unported                                                      |
| User administration     | Existing administrator directory/membership-preview routes, resumable application-access retirement, consent/claim fences and historical tombstones                                         | Entra identity creation/deletion and app-role assignment remain externally managed; managed disconnect is unqualified |
| Knowledge               | Canonical artifact history/edits, deterministic projections/coverage, project corpus, stored discussions/decisions/delivery, revision-pinned file traceability and recorded input influence | Hosted Quorum planning and rewriting, remaining graph mutations and runtime enrichment remain unported                |
| Stored history          | Existing detail, transcript, audit and composer-history contracts; shared DTO allowlists, captured completion/delivery evidence and session-scoped UI caches                                | Native workspace export and live Git/tracker status refresh remain unported; execution controls stay disabled         |
| Catalog                 | Shared validators/DTOs/resolver; administrator-only block/workflow and release-backed rule authoring, immutable publication and pins, versioned reads and release-aware previews            | Hosted startup requires a registered, selectable release                                                              |
| Release registry        | Local and hosted bundle publication, release registration, shared fidelity gates, versioned support/channel decisions, closure upgrades and immutable contents                              | Upstream import orchestration and live qualification remain open                                                      |
| Blobs                   | Immutable scoped references, checksum/ETag checks, bounded authenticated discussion and hosted intent transfers, message claims and abandoned-file cleanup                                  | Intent/gate uploads, event processing and full object retention lifecycle remain unported                             |
| Identity                | Explicit single-tenant Entra API access-token validation and production-dashboard MSAL facade                                                                                               | No real Entra tenant or browser sign-in has been exercised                                                            |
| Copilot authorization   | Per-user OAuth consent/state/PKCE, pinned secret references, revisioned bindings, revocation, consent HTTP routes, opt-in account settings and invocation-local credential sessions         | Governed Copilot stages are opt-in. Live OAuth and entitlement validation remain unfinished                           |
| Signing and retirement  | Version-pinned Key Vault ES256 signing adapter and PostgreSQL grant/conditional execution retirement                                                                                        | Cloud Key Vault behavior and complete broker integration remain unqualified                                           |
| Collaboration storage   | Production Yjs protocol with PostgreSQL leases, Blob checkpoints, application-user tokens, shared editing of drafts, discussions, artifacts, answers and review feedback                    | Review feedback requires an evaluated gate offering request-changes                                                   |
| Realtime                | Receive-only Web PubSub negotiation, opt-in browser transport, persisted application-event refresh hints and leased retry delivery                                                          | Managed service delivery, deployed reconnect/revocation and routing are not cloud-qualified                           |
| Infrastructure          | Separate private PostgreSQL/Blob/Key Vault/ACR foundation, service identities, telemetry resources and Terraform lockfile                                                                   | No Functions, Yjs, dynamic-session, gateway or full web-delivery rollout is enabled                                   |

The production dashboard is still the only full application UI. The existing
local control panel and collaboration demonstration stay development-only.
No preview participants or mocked authentication contexts are installed into
the production application.

## Application and collaboration paths

The Azure API now serves the existing space list/create/read/settings,
business-draft create/read/edit, intent-list pagination, artifact read/history, and discussion
contracts. Draft edits compare the current revision atomically. A stale edit
returns HTTP 409 with `edit_conflict` so the dashboard can reread the revision,
flush the shared document and retry with its latest contents. Configuration
captures the execution settings and keeps the same Yjs room writable for
editors. Starting the intent closes draft writes. Discussions retain scoped anchors, append
idempotency, per-user unread cursors, owner-only redaction and changed-message
pagination. Membership and deletion checks run inside mutation transactions.
Platform administration does not bypass space membership.
Space creation and its initial Owner/audit now commit together. A retirement
racing a new space either observes that Owner and refuses retirement, or prevents
the entire creation; it cannot leave a committed ownerless project.

Repository list/add/remove routes configure metadata only: they do not connect
to a Git provider, detect a stack or start work. Primary-repository changes and
concurrent additions are reconciled in the project transaction. Existing run
repository snapshots are not rewritten when a project's configuration changes.

The catalog API serves actual stored block bodies/scripts, immutable workflow
versions and the existing deterministic compiled/plan/grid previews. A valid
preview describes workflow semantics, **not** enabled hosted execution.
Existing-intent previews authorize their space and use captured workflow,
library and release pins; contradictory selectors fail rather than retarget
the intent. Explicit registered-release selectors are supported for read-only
previews; they do not configure or start an execution.
Ordinary block and workflow reads advertise `authoringSupported: true`; writes
require the normalized platform-administrator role, not space ownership.
SYSTEM definitions remain read-only. Missing capability fields retain the
existing AWS behavior.

Bulk catalog reads refuse more than 5,000 records or 20 MiB of record data per
ownership namespace before transferring the record bodies out of PostgreSQL.
Stored content references are checksum-verified; a missing or changed body
does not become an empty successful response.

The existing member picker can list identities that have already signed into
this application under the configured Entra issuer. This is **not** a live
tenant directory or an Entra invitation/account-status API. `enabled` describes
application availability, and `SIGNED_IN` describes the observed application
profile. Display names and email claims refresh only from validated, newer
tokens; they never select or link an account. A member-add request cannot
replace those claims with a caller-supplied email.

Space Owners can add an existing application user, change space/business
roles and exclude currently inherited SSO roles. The original member DTO and
role-combination rules are shared with AWS. Membership/audit changes retain
their transactional last-owner, deletion and revision fences. Audit reads use
bounded, scope/filter-bound continuation tokens. Owner-authorized member removal
now uses the existing DELETE route. It retains last-owner, actor/deletion and
revision fences; membership removal, stale access-request cleanup and audit
commit together. Repeating a completed removal does not create another audit.

When managed realtime is configured, removal first closes only the target
admission's project connections. A failed close leaves membership intact for
retry; a concurrent removal/re-admission cannot cause the old request to delete
the new membership. Personal Copilot consent is not a space grant and remains
available in other spaces. This provider still does not issue delegated
repository/tracker bindings; adding those bindings must extend the removal
contract rather than silently treating them as metadata.

The existing Browse spaces and access-request components now use their original
routes against PostgreSQL. Only explicitly discoverable spaces with an active
Owner are listed, exposing their name, description and Owner email contacts, not
repository/settings data. A request does not grant membership. The server obtains
the requester's email from the verified application profile; it never accepts a
caller-supplied identity or email.

Requests allow 500 characters of trimmed text and have one pending row per
person/space. Only that person can withdraw; only a current, non-deleting Owner
can list, approve or decline. Approval reuses the ordinary membership transaction:
membership, request removal and audit either all commit or all roll back.
Decline history omits the private message/email. Direct member addition settles
the request, and hiding a space clears its requests in the same transaction as
the visibility update. Concurrent request creation, withdrawal, decisions and
Owner demotion cannot bypass these fences.

Owner request lists use 50-item, space-bound pages. Complete directory reads
refuse more than 5,000 spaces, 10,000 Owner contacts or 4 MiB rather than silently
truncating. This is an application directory, not Entra tenant invitations.
Outbound chat/email notification delivery is not implemented on Azure; requests
and decisions are visible through the existing directory, Members settings and
history views. Schema migration 14 adds the persisted request records; historical
transfer preserves pending requests without turning them into memberships.

The stage-role settings route stores and audits an Owner's explicit override.
Azure's current platform default is enforced; clearing the override restores
that default. The authorization adapter uses the saved setting without
relaxing viewer, foreign-execution or historical-import fences. The existing
stage-responsibility preview and actor-access routes use the same deterministic
projection as AWS, including selected lanes, recorded/reshaped instances and
section gates. Saved intents use their pinned workflow rather than the latest
publication; imported history never advertises writable controls. These reads do not implement gate-answer mutations. Stored execution history
is available through the detail, transcript, audit and composer-history routes.

Canonical human artifact saves now use the existing content/verification and
`?editState=` autosave contracts. Revision and collaboration-epoch conflicts
are refused. Current space membership, stage policy and the role claims that
determine fallback permissions stay fenced through the database transaction.
Content history, downstream stale markers, event hints and parked-run steering
commit together; a failed outbox write rolls them all back. Verification is
metadata-only and remains possible during an active run. While an answered
gate awaits consumption, evidence-changing edits and verification return
HTTP 409 (`gate_resume_pending`). Retry after refreshing the execution.

Artifact Yjs rooms use the same current stage decision rules. The PostgreSQL
host checks permissions on incoming and outgoing document/presence frames,
without the AWS host's 30-second
Lambda-call cache; the AWS default is unchanged. Local tests exercise two
signed identities editing the actual `content` field, a canonical save,
server-restart recovery, active-run write refusal, replacement-epoch
rejection and passive-reader revocation. A removed reader cannot keep receiving
updates merely by staying connected without sending a frame. Permission
lookups and output queues preserve wire order and close explicitly on lookup
failure or backpressure. The AWS host's existing behavior is unchanged.
[Structured question rooms](#hosted-question-drafts-and-answer-recovery)
and [review rooms](#hosted-review-feedback) allow stage contributors to
edit while the corresponding gate is open.

These saves return `derived: false`: they never dispatch runtime derivation
or inference. An explicit offline operator command can rebuild deterministic
projections. Quorum replacements rebuild deterministic projections in the edit transaction. Impact responses explicitly report unavailable declared-plan
evidence; the existing edit dialog then avoids claiming the document has no
dependencies and honors fresh server-side read-only fences.

Discussion attachments use authenticated application API requests, not public
Blob links or credentials in query strings. The existing attachment UI chooses
that transport only when the server advertises it; AWS presigned POST uploads
remain unchanged. Upload reservations bind the file ID, author, MIME type,
size and checksum. Commit reconciles a lost upload acknowledgment without
overwriting bytes, and message publication atomically claims immutable file or
artifact versions. Same-named artifacts in different lanes retain their
logical identities.

The existing 5 MiB per-file, 10 MiB per-discussion/message-draft and 20-file
limits are enforced at reservation and publication. Viewers may read a file
only through a currently visible message. Redaction removes that claim;
remaining visible messages retain access to shared files. A Functions timer
retires removed and abandoned reservations with zero-byte storage fences,
so a late upload cannot recreate an orphan. This retires the current object;
prior Blob versions still follow the configured retention policy.
PNG/JPEG/WebP previews use short-lived browser object URLs, cleaned up when
closed or abandoned. SVG and other active-content types are download-only
on this application transport. Local tests exercise the Functions SDK HTTP
request/response boundary at the exact file-size limit; managed gateway and
Functions-host behavior still need deployment qualification.

These are real storage-backed operations, not an alternative dashboard or
synthetic data. They are still a subset: execution configuration/actions,
other knowledge domains, runtime artifact derivation,
full tenant administration, provider delivery and managed environments are not
advertised as implemented. Unsupported operations fail explicitly.

### Private shared editing deployment

The optional `collaboration` input in `infra/azure/collaboration.tf` targets the
existing stopped `quorum_applications` API and consent sites. It requires a
routed Quorum environment, a distinct Entra SPA registration and a dedicated
private /23 outside the platform and hosted intent address ranges. Omitting
the input leaves the existing deployment unchanged.

1. Set `collaboration.browser_client_id` and `collaboration.integration_address_space`
   with `release` omitted. Review `collaboration_bootstrap`. This stage prepares
   a private Container Apps environment and DNS, an empty document vault,
   a separate Yjs identity, and Web PubSub with public and key access disabled.
   The dashboard and document host have read access to the dedicated vault.
   The control identity alone gets the
   [Web PubSub service role](https://learn.microsoft.com/en-us/azure/azure-web-pubsub/howto-authorize-from-application).
2. Map the returned Yjs principal in PostgreSQL and verify the database schema
   and grants. It needs identity resolution, access checks on canonical records,
   member registration, scope locks and conditional document lease writes.
   Keep execution, deployment and admission privileges separate. Store a
   randomly generated document signing secret of at least 256 bits as
   `yjs-signing` in the returned vault using the approved secret bootstrap
   process. Do not supply its value to Terraform.
3. Run `npm run package:azure-yjs` from a clean checkout with backend and Yjs
   dependencies installed. Build with `docker build --network=none lambda/dist/yjs-azure`.
   Use a fresh destination for each package. After review and private registry
   publication, set `collaboration.release.image_digest` to the `sha256:…`
   digest in the returned `azure-yjs` repository and `secret_version` to the
   32-character Key Vault version. This stage creates the document host and
   configures both services with `AZURE_KEY_VAULT_URL`, `YJS_TOKEN_SECRET_NAME`
   and `YJS_TOKEN_SECRET_VERSION`. Drain old connections and restart both
   services together when rotating. Keep the API stopped pending verification.
4. Use only the named `terraform output -json collaboration_deployment`
   result as input to `npm run package:azure-dashboard -- <file.json>` at
   repository root with frontend dependencies installed. The fresh
   `lambda/dist/azure-dashboard` directory contains `site/` and a separate
   `routes.conf` include for an existing private NGINX HTTPS server. Retain
   `smoke.json` separately for [deployment checks](#live-deployment-smoke-checks). Serve
   only `site/`. Check upstream CA trust, private DNS and TLS, disable logging
   of query strings and authorization headers throughout the path, and
   validate the configuration with the actual server before use. The API
   keeps `/api/`. The more specific `/api/agent-auth/copilot/` route goes to
   consent. Register the output's `entra_redirect` with the SPA and
   `consent_redirect` with the GitHub OAuth application. Configure the API
   scope under `api://<API client ID>`. Browsers must reach the private Yjs
   and Web PubSub hosts over WSS. The package does not provision the browser
   origin, certificates, DNS forwarding or application registrations.

`lambda/yjs-server/server-azure.js` requires `AZURE_YJS_CLIENT_ID`,
`YJS_BIND_HOST` and `YJS_CLUSTER_ENABLED=true` alongside the platform settings.
The managed host sets `YJS_SINGLE_REPLICA=true`. It chooses a fresh identity
per process, stores leases in PostgreSQL and snapshots in the artifacts
container, and returns 503 during a conflicting live lease so clients retry.
It cannot forward credentials or host multiple active peers. Independently
managed multi-owner hosts still require `YJS_INSTANCE_ID` and a trusted
private IPv4 WebSocket `YJS_ADVERTISE_ADDRESS`.

Entra subjects map to stable application users before tokens or document
permissions are evaluated. A scope token cannot authorize another principal.
The local integration exercise uses independently signed test identities,
PostgreSQL and Azurite; it is **not** a real Entra browser sign-in test.

Application events remain separate from document synchronization. Set
`VITE_REALTIME_PROVIDER=azure-web-pubsub` to opt into the managed application
transport; AWS remains the default. Configure `AZURE_WEB_PUBSUB_ENDPOINT` and
`AZURE_WEB_PUBSUB_HUB` on the API. Only intent-scoped managed channels are
implemented. Browsers negotiate through the authenticated application API and
receive no client publish/join permissions; writes remain REST operations.
Connections join opaque per-intent/per-admission groups plus a project-admission
retirement group. Publication resolves current, non-deleting members and fans
out with bounded concurrency. A reused old managed token reaches only an old
group after removal, even if the socket reconnects; re-admission gets a new
generation. Ordinary role changes preserve the generation and authorized reads.
The audience is bounded to 5,000 members; managed fan-out capacity and cost
still need qualification.

Migration 18 marks this revocation contract. Stop older API/event publishers
before migration, deploy token issuers and publishers together, and reconnect
clients: old intent-wide groups are no longer delivery targets. Historical
imports regenerate live admission generations while preserving original audit
records, so source routing authority is not restored on the target.
The Functions timer drains persisted event hints without starting agents.
Failed publication remains pending and is reported; retries can deliver the
same event ID more than once. Message hints fetch current authorized REST
state rather than retaining pre-redaction message text in the outbox.

## Application-account retirement

The existing User Management card uses `/admin/users` and its space-preview and
DELETE routes. The directory contains application users observed at verified
sign-in, not a live Microsoft Graph directory. Platform-role badges are the last
verified claim snapshot, not an authorization source. Actual requests still
require the validated token's platform-administrator role. Entra role assignment
is deliberately unavailable from this UI/API.

For Entra, the confirmation explicitly removes **application access**, not the
upstream workforce identity. The route key and supplied application user ID must
match within the configured issuer. Self-retirement and removing the last active
Owner of any space are refused before cleanup. Authored artifacts and audit
history stay intact.

Retirement uses a persisted checking/removing/deleted operation. The target-user
fence blocks sign-in, new memberships, consent and role-claim writes. Scoped
membership removals retain their ordinary owner/revision checks; cleanup cannot
be cancelled after activation. A failed managed disconnect leaves a visible,
disabled pending account and returns `USER_RETIREMENT_PENDING`. Retrying the same
DELETE resumes cleanup; it does not require re-enabling the account or repeating
completed membership/audit writes. Interrupted older checking records are
revalidated before activation.

Completion clears pending access requests, observed role claims and profile
display fields, and revokes the application's Copilot binding while removing
its secret reference. This prevents new credential leases; it does **not**
delete the Entra account, revoke GitHub's OAuth grant or purge retained Key Vault
secret versions. Hosted worker shutdown and managed secret-retention behavior
remain part of the deferred runtime/operations qualification.

An issuer/subject tombstone remains so signing in again cannot recreate the
same application account. Historical transfer retains completed tombstones and
their audit references under explicit identity mapping; pending retirements
block export. Source permissions and live credential bindings are not restored.

Migration 19 records this lifecycle contract. Stop older administration writers
before migrating and replacing them: an older host must not cancel an activated
operation. Local checks exercise failed/retried cleanup, late consent/claim
writes, concurrent Owner retirements, space-creation races and tombstone import.
No real identity or credential was changed.

## Identity configuration

The first Azure identity profile is **one workforce Entra tenant, including
invited guests**. Guests still receive tokens from that configured resource
tenant. `common`, arbitrary tenant issuers and External ID are not accepted.

The backend checks signature, issuer, tenant, API audience, expiry, token
version and the configured delegated API scope. Microsoft Graph tokens and
ID tokens are not accepted as API credentials. `(issuer, subject)` maps to a
stable application ID; email does not link accounts. Platform administration
does not imply membership in a private space.

The frontend keeps Cognito unless `VITE_AUTH_PROVIDER=entra` is explicitly
selected. Entra also requires:

```text
VITE_ENTRA_TENANT_ID
VITE_ENTRA_CLIENT_ID
VITE_ENTRA_API_SCOPE
VITE_API_BASE_URL
VITE_APP_ORIGIN
```

The MSAL facade uses the API access token for API/realtime authentication,
not its ID token. It obtains the application user from `/auth/me`; the browser
does not calculate application identity or trusted groups from display fields.
Password and profile management remain with the organization.

`lambda/azure-api/config.js` documents the backend's required settings.
It requires explicit managed identity, verified PostgreSQL TLS, Entra
audience/scope and pinned workflow/runtime profile values. It does not use
developer Azure CLI credentials or `DefaultAzureCredential`.

## Per-user Copilot consent

Application Entra sign-in, Copilot entitlement and Git repository credentials
are separate. Each user must authorize an application-owned GitHub OAuth
client for Copilot. The implementation does not copy `copilot-home`, call
`gh auth`, use repository OAuth tokens or select a global/shared credential.

Consent state is single-use, short-lived and bound to the application user.
PKCE verifiers and access tokens live behind versioned secret-store
references, not in PostgreSQL or browser responses. A connection revision
captured by a run cannot silently change accounts. Revoked, missing, expired
or mismatched bindings require reconnecting that user's account.

The hosted Quorum and governed intent profiles set `AZURE_COPILOT_TOKEN_VAULT_URL`
on consent and the respective private redemption services. The broker writes user tokens there
and keeps the OAuth application secret and PKCE verifiers in its original
`AZURE_KEY_VAULT_URL`. The model identity can read only the user-token
vault. A failed read never falls back to the consent vault. Existing
single-vault consent installations retain their behavior when the new
setting is absent. Drain existing edits and obtain fresh consent before
using the new vault. Old token references contain a name and version
and cannot locate the previous vault after a switch.

An explicitly reauthorized token for the same GitHub user and OAuth client
can rotate without changing the captured binding. The binding generation is
separate from the connection record's optimistic concurrency revision.
Disconnecting or changing the GitHub identity/client invalidates the old
binding; later consent does not resurrect it.

The lease interface reuses the existing invocation credential-session
boundary. Each invocation receives a fresh private CLI home and an explicit
Copilot token; inherited GitHub/AWS/Azure credentials are not copied.
This is credential isolation, **not proof of a hosted sandbox**.

Rotating OAuth refresh is not implemented. Expiry or an ambiguous exchange
requires fresh consent. Removing an application binding prevents future
redemption; it is not a claim that the upstream GitHub authorization was
deleted or that an already issued token was instantly revoked. The [private intent broker](#governed-copilot-intent-stages) checks callback
authority and lease expiry locally. Hosted cancellation and token lifetime
behavior still require acceptance testing.

The separate `lambda/azure-broker` entrypoint serves self-scoped status,
authorize, callback and disconnect operations under `/api/agent-auth/copilot`.
It does not expose credential redemption to the browser. Its managed identity
is distinct from the API identity and needs the approved private Key Vault
and database access. Requests cannot select another application user.

After the broker is configured and its routes are correctly routed through
the application origin, `VITE_COPILOT_CONSENT_ENABLED=true` enables its card
in the existing account settings and the protected
`/auth/copilot/callback` page. This flag defaults off and does not enable a
coding CLI or change the AWS account settings. The callback removes its
query parameters and exchanges the single-use code only once under React
StrictMode. A successful OAuth connection alone does not prove Copilot
entitlement or hosted execution readiness.

## Hosted telemetry and Grafana

Telemetry defaults to off. The trusted Functions apps and Azure Yjs host can
send traces, metrics and structured operation logs to a private OTLP/HTTP
collector. The session pools receive no collector settings, credentials or new
network routes. The application never needs Grafana credentials.

For a future rollout, prepare the receiver and data sources before enabling
the hosts. The repository supplies configuration only.

1. Adapt `infra/azure/observability/collector.yaml` for your
   [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/configuration/).
   Supply `AIDLC_COLLECTOR_ADDRESS` as the private bind address and
   `AIDLC_COLLECTOR_CERT` and `AIDLC_COLLECTOR_KEY` as mounted TLS file paths.
   The sample listens on HTTPS port 443. Restrict ingress to the trusted hosts
   and arrange private DNS and certificate trust. The listener relies on that
   network isolation. Supply the HTTPS OTLP base URL as `GRAFANA_OTLP_ENDPOINT`
   and the complete `GRAFANA_OTLP_AUTHORIZATION` header value from the
   collector's secret store. An existing collector can instead use its
   configured routes to metrics, logs and traces backends.
2. Import `infra/azure/observability/grafana.json` in Grafana. Select the
   Prometheus-compatible, Loki and Tempo data sources, then the environment.
   The queries expect [Prometheus OTLP naming with suffixes](https://prometheus.io/docs/guides/opentelemetry/),
   [Loki OTLP structured metadata](https://grafana.com/docs/loki/latest/send-data/otel/)
   and a [Tempo trace search table](https://grafana.com/docs/learning-paths/visualization-traces/add-traces-table/).
   Configure the Prometheus data source's scrape interval to match the
   30-second metric export. Load `infra/azure/observability/alerts.yaml` as
   data source rules in the Prometheus-compatible ruler. Tune thresholds,
   retention, access and notification routing in the existing stack.
   The five rules cover repeated workflow or queue failures, stalled work,
   access denials, Yjs capacity and checkpoint errors. Monitor ingestion
   availability separately.
3. The optional Azure Terraform `telemetry` object takes `collector_host`
   (DNS name only), `environment` (lowercase slug) and `sample_ratio`
   (zero through one, default one). Changing it affects the intent release
   settings hash. Review the updated binding and follow the existing release,
   drain and rollback procedures. Remove the object to return to defaults.
   No new firewall allowance or Grafana resources are provisioned.
4. For independently configured trusted processes, including Yjs, set
   `AIDLC_OTEL_ENABLED=true`, `AIDLC_OTEL_ENVIRONMENT`,
   `OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.internal.example` and
   optionally `OTEL_TRACES_SAMPLER_ARG`. The host appends `/v1/traces`,
   `/v1/logs` and `/v1/metrics`. Plain HTTP is limited to numeric loopback
   for tests. `OTEL_SDK_DISABLED=true` disables the providers at startup.
   Keep the endpoint free of credentials and query parameters.

Authorized activity, dispatch, gate, recovery and delivery operations restore
W3C parents from private PostgreSQL records. A rewind can join its new run
to the original trace. Older records without a valid parent start fresh traces
without a backfill. The Durable generators, message shapes and replay order
stay unchanged. Traces cover trusted worker boundaries. Public callers cannot
choose the parent or supply baggage. For a failed request, use
`ApiError.traceId` or the `X-AIDLC-Trace-Id` platform API response header in
Tempo Explore. The header is omitted on 401 and 403 responses. Root sampling
and backend retention determine whether a trace is available.

The application exports fixed operation names and outcomes. It omits raw
URLs, payloads, provider errors, document contents, identities, run IDs,
prompts and secrets. Export is buffered and best effort. Failures and
denials can produce logs even when spans are sampled out. Shutdown can
lose pending batches. Keep PostgreSQL as the accounting and recovery
authority.

### Reading the hosted dashboard

The operations counter counts attempts, including retries. An idle claim
shows that polling ran and found no eligible work. A claim error identifies
a failure before dispatch. An acknowledged Quorum request can record a
failed model result. The Yjs authentication measurement covers the complete
initial upgrade decision, including document scope and read permission.
The rejected connection count includes those 401 and 403 responses.

| Prometheus series                                        | What it measures                                                                                                                                                       |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aidlc_operation_duration_seconds_bucket`                | Time for one operation, including individual worker polls and cleanup attempts.                                                                                        |
| `aidlc_worker_duration_seconds_bucket`                   | One result per worker attempt from enqueue to checkpoint acceptance, failure or supersession. The timer excludes subsequent cleanup.                                   |
| `aidlc_gate_wait_seconds_bucket`                         | Creation to first accepted answer, grouped by gate kind. Pending and superseded gates do not contribute.                                                               |
| `aidlc_intent_duration_seconds_bucket`                   | Admission to the first terminal state, including gate waits. Recovery keeps the original start, rewind starts a new run and asynchronous GitHub follow-up is separate. |
| `aidlc_queue_depth` and `aidlc_queue_oldest_age_seconds` | Ready work and its oldest age on the active deployment and route.                                                                                                      |
| `aidlc_model_usage_total`                                | Newly committed usage samples. Hosted Copilot supplies tokens. Its credit limit is not a spend measurement, so the dashboard omits credits.                            |

Duration samples are published only after commit. A rolled-back transaction
or an already completed transition produces no additional sample. Older
intent runs without the private `enqueuedAt` field skip the duration
measurement. There is no backfill or schema change.

The existing signal timers sample PostgreSQL at most once a minute per
host. Signal age starts at outbox insertion, queued worker age at admission
and GitHub age when a check becomes due. Active leases, workers awaiting
results and future GitHub checks are excluded. These gauges describe
application work that can be claimed. They do not inspect the underlying
Durable task hub. Failed reads omit the sample and record a `queue.sample`
error. The host stops exporting snapshots after 90 seconds. Grafana uses
the maximum across replicas to avoid summing overlapping snapshots during
a host change. The backlog rule fires when the oldest ready item stays
over five minutes old for five minutes.

Local contract and alert checks use synthetic traffic and time series.

```bash
node --test scripts/test/azure-observability.test.mjs
promtool check rules infra/azure/observability/alerts.yaml
promtool test rules scripts/test/fixtures/azure-alerts.yaml
```

## Local validation

Install the repository's declared dependencies and keep a local Docker daemon
available. No Azure subscription, AWS account, Copilot sign-in or model call
is needed for these commands:

```bash
npm run test:platform
npm run test:azure-infra -- --build-dashboard
npm --workspace azure-api run build
npm --workspace azure-broker run build
npm --workspace azure-broker run build:quorum
npm --prefix lambda/yjs-server run build:azure
npm --prefix frontend test -- src/services/auth.test.ts src/services/auth-entra.test.ts
npm --prefix frontend run build
```

The Azure validation workflow runs on pull requests and pushes to `main`.
It exercises the platform contracts, builds the isolated Yjs image, checks
the browser clients and tests the Azure root with mock providers. The
`--build-dashboard` option builds the real React bundle from the same mock
plan used by the startup parsers. It requires the frontend dependency tree.
No deployment identity or actual Terraform backend is used.

The platform suite starts uniquely named, disposable PostgreSQL, DynamoDB
Local and Azurite containers, published only on `127.0.0.1`. It never uses
the local UI's persistent containers or volumes. Azurite skips its service
API-version check; these tests establish local storage semantics, not Azure
service-version compatibility.

The HTTP engine-data contract is also exercised through a real loopback
HTTP listener and the existing remote process-store and graph facades.
`createEngineDataHttp` retains `createEngineStoreHttp` as a compatibility
export; supplying the PostgreSQL knowledge repository enables its graph
namespace, and supplying the stored library enables its catalog namespace.
The client does not retry ambiguous writes or follow redirects.
The endpoint requires trusted grant keys and live retirement checks.

Supported graph reads are `getIntentGraph`, `lookupArtifacts`,
`getArtifactContent`, `getArtifactForEdit`, `getArtifactToc`, `getItems`,
`getCoverage`, `getTeamKnowledge`, `getLearningRules`, `readProjectCliConfig`,
`fetchDownstreamClosure`, `readCurrentArtifactHeadHashes` and `inspect`. These reuse
canonical head selection, typed projections and the AWS wire contracts.
Logical keys disambiguate repeated authored IDs across stages/lanes.
Compact artifact listings report UTF-8 content bytes without loading bodies;
head-hash reads do not create checkpoints. Graph responses are bounded at
5 MiB and fail explicitly rather than returning partial successful results.

`ingestCodeFiles`, `linkSteeringInfluences` and stage-owned
`archiveArtifactsForStages` are the enabled graph mutations in this endpoint.
Each requires a stage grant with signed run and callback
ownership, derives the stage/lane from that grant and the captured workflow pin,
and rechecks ownership
in the same SQL transaction as the write. Cancellation, run replacement and
stage-attempt replacement after gateway authorization still reject the write.
Steering must already have been consumed by that stage, and links target only
its current artifact revisions; retries preserve immutable input evidence.
Loop-back archival also rechecks the answered gate under the SQL owner lock.
Only the returning stage and the gate's stage may be archived.
Both must belong to the signed lane and section (or both be unlaned);
cross-lane and cross-section loop-backs are not enabled on this provider.
Immutable generation references and relationship snapshots are captured before any
supersession; artifact and file retirement commit together without touching
sibling stages. Aggregate archive snapshots are capped at 32 MiB, including
metadata, before any write. The archive operation does not resume or rerun a
stage. The [hosted controller](#hosted-cancellation-listener-recovery-and-rewind)
can rewind a run. Hosted loop-back execution remains unavailable.
Execution-wide grants cannot invent a stage owner, and stage writes must name
the intent's execution. Other graph operations return `operation_unavailable`.

The catalog namespace reuses `loadLibrary`, `listMergedBlocks`,
`listReleaseBlocks`, `loadBlockBody`, `loadBlockScript`, `loadConductor` and
`loadScriptClosure` from the existing methodology loader/resolver. Only the
SYSTEM/default library and approved logical object keys are accessible, including
references recovered from stored workflows and manifests. PostgreSQL/Blob
reads enforce their existing integrity, immutability and scope checks; no SDK
query interface is exposed.
As on AWS, catalog reads accept a verified engine grant before execution META
exists, so draft composition can resolve methodology. Discussion grants cannot
use this namespace, and retirement is checked on every call. A release pin
never falls back to mutable SYSTEM content; missing or altered closures and
unpromoted forks fail. Reads do not publish, register, promote, select channels
or execute returned scripts. Catalog responses also enforce the 5 MiB bound.

Worker blob/realtime namespaces remain unavailable.
This is a locally exercised endpoint factory, not a deployed worker route or
permission to dispatch hosted execution.

Discussion grants additionally support `readDiscussionContext` when the
production discussion repository is supplied. The shared context assembler
preserves explicit selections, canonical `(createdAt, id)` ordering, redaction
and immutable artifact references. It does not replace a referenced version
with the latest artifact; newer-version availability remains explicit.
Question anchors use the committed answer for the recorded question index,
without exposing run/callback authority.

Selection is bounded to 100 messages plus the newest 40 unselected messages.
Stored message reads are capped at 16 MiB before transferring their bodies;
the newest 15 question records are capped at 4 MiB before projection.
Prompt text retains the existing 2,000-character message and 12,288-character
anchor/reference excerpts, with at most 20 deduplicated artifact references.
Oversized stored context fails instead of pretending to be complete.
This read neither creates an assist request nor runs inference or completes an
assistant message; those dispatch and completion paths remain unavailable.

Tests exercise both AWS and PostgreSQL contracts where applicable:
run/callback ownership, answer races, output ordering, usage idempotency,
repair claims, unit-plan fences and membership/audit behavior. Additional
tests cover signed engine-data scope checks, cancellation between
authorization and mutation, artifact versions, Blob integrity, consent
replay/refusal and collaboration ownership/checkpoint recovery.

SQL migrations are ordered and checksum-verified. Startup only verifies the
expected history and never applies a migration automatically. Packaging
includes each reviewed migration alongside the service. Use the
[hosted bootstrap](#hosted-database-bootstrap-and-methodology-seeding)
for an approved Azure installation. Local migration commands retain their
loopback restrictions.

`test:azure-infra` copies a fixed set of files into a disposable directory,
substitutes a local Terraform backend there and runs a mocked foundation
plan. It does not initialize remote state or provision resources.
`package-azure.mjs` checks the Azure API bundle for unexpected AWS/Gremlin
dependencies and includes the SQL schema and Cedar policy files.
The AWS Yjs image retains its original entry point and now includes the
extracted shared policy modules. Internal workspaces remain private and
unversioned; Azure hosts reference their local workspace by path rather than
attempting to resolve an unpublished package from a registry. Release checks
ignore retained local run artifacts without modifying their worktrees or history.

The original deterministic backend suites can still use the loopback-only
setup in `vitest.copilot-proof.config.js`; that setup name does not mean
those tests make Copilot calls. This test configuration keeps INFO logging
enabled for the repository's log assertions; the isolated interactive local
Copilot runner retains its WARN default.

## Offline historical transfer

The versioned `aidlc-postgres-history` format transfers the **currently
implemented PostgreSQL datasets**, canonical artifact text/version rows,
catalog objects, Yjs checkpoints and immutable discussion files/reference claims.
It is not a DynamoDB/Neptune exporter,
a complete AWS-to-Azure migration, a runtime-workspace transfer, or a
replacement for operational database backups.

The offline commands accept only explicitly configured loopback PostgreSQL
and Azurite endpoints. Set `HISTORY_DATABASE_URL`; when object references
exist, also set `HISTORY_BLOB_CONNECTION` with an explicit loopback
`BlobEndpoint` and `HISTORY_BLOB_CONTAINER`. The container must already exist.
They never discover cloud credentials or use the local Copilot UI's stores.

```bash
npm run platform:migrate
npm run platform:migrate -- --apply
npm run platform:history -- --operation export --file /private/path/history.json
npm run platform:history -- --file /private/path/history.json
npm run platform:history -- --operation import --file /private/path/history.json \
  --identities /private/path/identities.json --issuer https://your-verified-issuer.example
```

Migration without `--apply` verifies the schema; import without `--apply`
previews the transfer. An applied import additionally requires `--apply` and
an empty target deployment. Export creates a new owner-readable/writable
file and refuses to overwrite an existing one. Protect that file: authored
documents and identity/history data are retained verbatim and still require
operator review for sensitive content.

The identity file maps **every source application user ID** to an explicit
target `{ "issuer": "...", "subject": "..." }`. Use the subject from a
validated target application token, not an email, display name or guessed
directory identifier. All mappings must use the selected issuer; duplicate
target identities are refused. Application IDs and their audit/provenance
references stay unchanged. Per-user Copilot consent must be repeated.
Display profiles are retained, but their source token timestamps are reset so
the first verified target sign-in can refresh its own display claims.

The format omits credential stores, OAuth requests, invocation grants,
Quorum dispatch receipts, durable/application outboxes and live collaboration members. Known
invocation-authority fields are removed from historical control records and
listed in the manifest. Release decisions and channel revisions are retained
as historical-only audit records. They never become active target selections
or custom-fork promotions; registering and approving a target release are new
administrator decisions. Clearing/recreating a channel does not erase its
revision history.
Active executions, active document writers, unfinished uploads and pending
file cleanup block export; the tooling does not stop them. Unknown database
domains or unsupported attachment references fail instead of being silently
omitted.

Import verifies checksums, compatible source migration history, scope/identity
invariants, message claims and immutable object bytes before writing. It accepts
supported older schemas without inventing missing attachment data. Records and
the import receipt commit together;
retrying the same bundle reconciles the receipt without replacing history.
Imported executions retain their source binding and receive an explicit
historical-only fence: even a matching target provider cannot resume or
mutate their execution state. This has been exercised with injected database
failure and real local PostgreSQL/Azurite.

The transfer is intentionally bounded to 100,000 records, 32 MiB of record
data and 32 MiB of blob content; the CLI reads only regular UTF-8 JSON files,
bounded to 128 MiB even if a file grows during reading. After a failed or uncertain import, uploaded
candidate objects are retained for reconciliation; deleting them blindly
could break a commit whose acknowledgment was lost. Automated orphan
reconciliation and live-cloud migration/restore rehearsal remain unfinished.

## Infrastructure and deployment gates

The Azure root is `infra/azure`, separate from the existing AWS Terraform
root and state. It uses workload-identity federation, not Azure CLI
credential fallback. Tenant, subscription, region, deployment identity,
network range, database administrator/SKU/storage, retention and ownership
tags are explicit inputs. Deployment-specific `.tfvars` and backend files
are ignored.

The foundation disables public database/storage/vault/registry access,
disables storage account keys and registry admin credentials, enables
versioning and retention, and defaults deletion protection on. The
control-plane and credential-broker identities are separate. Its EC P-256
grant-signing key stays in Key Vault: the control identity can sign with
that key, while the broker can read its public key but cannot sign. Keep
old verification-key versions trusted until their grants expire or are
retired. Key creation requires the approved deployer to run within the
private network and have the declared key-provisioning authority. Database
identity bootstrap and schema migration are explicit operator operations;
application startup only verifies the schema checksum and never migrates it.

Do not deploy this as the full platform. Before a pilot, complete the
remaining application ports and obtain approved tenant/subscription/region,
budget, private routing/egress and OAuth application configuration. In
particular, the custom-container session proof must establish that:

- Session-pool management credentials never become available inside an
  untrusted worker; a pool token can access every session in that pool.
- Worker managed-identity access is disabled, distinct from identity used
  only to pull an image.
- Workspace and conversation checkpoints survive worker destruction,
  credential rotation and restoration into a new session.
- Durable replay, early/duplicate signals, permission revocation and
  interrupted side effects preserve ownership and do not repeat work.

No live-cloud, paid-inference, deployment, migration or full-platform
acceptance is implied by the local suite.

### Offline deployment preflight

Run `npm run azure:preflight -- --help` on the trusted checkout. Select one
operation and supply its proposed settings in the local environment. Use
`AZURE_SUBSCRIPTION_ID`, `AZURE_TENANT_ID` and `AZURE_CLIENT_ID` for the
identity that will perform that operation. Dashboard preflight takes only
the tenant ID and the two approval hashes below. No token or Azure login is needed.
Use separate invocations when the identity changes.

```bash
npm run azure:preflight -- foundation --file /private/reviewed.tfvars.json
npm run azure:preflight -- schema --binding /private/bootstrap.json
npm run azure:preflight -- seed --binding /private/bootstrap.json --file /private/bundle.json
npm run azure:preflight -- intent applications /private/intent-candidate
npm run azure:preflight -- intent drain
npm run azure:preflight -- quorum readiness /private/quorum-candidate
npm run azure:preflight -- quorum smoke-stopped /private/quorum-candidate
npm run azure:preflight -- quorum activate /private/quorum-candidate
npm run azure:preflight -- quorum smoke-active /private/quorum-candidate
npm run azure:preflight -- quorum deactivate
npm run azure:preflight -- intent smoke-active /private/intent-candidate
npm run azure:preflight -- dashboard --binding /private/smoke.json
```

- **Foundation** uses the deployer's client ID and one complete JSON
  variables file, up to 1 MiB. Install the locked provider beforehand with
  `terraform -chdir=infra/azure init -backend=false -input=false -lockfile=readonly`.
  The preflight uses the installed provider from `infra/azure/.terraform/providers`
  in a temporary module with a local backend and a mocked AzureRM plan. It
  rejects undeclared variables, dropped object fields and implicit type
  conversions. Omit optional fields to use defaults. Use an aligned RFC 1918
  network of /22 or larger, nonempty tags and explicit deployment and database
  settings. With `intent_dashboard`, set `INTENT_APPROVED_SHA256` independently
  to check the API's release pin. The returned hash covers the exact input file.
- **Schema and seed** use the [bootstrap preview](#hosted-database-bootstrap-and-methodology-seeding)
  and its independently approved `AZURE_BOOTSTRAP_APPROVED_SHA256`. Use the
  administrator for schema and the publisher for seed. Preflight accepts no
  `--apply` flag.
- **Intent and Quorum** use the proposed repository switches and protected
  environment variables from the [Intent reference](intent-release-variables.md)
  or [Quorum release procedure](#quorum-worker-publication-and-release-automation).
  Use the unpacked candidate directory containing `release.json`. The `worker`
  and `applications` stages verify the candidate against Git `HEAD`. For other
  stages supply `INTENT_CANDIDATE_REVISION` or `QUORUM_CANDIDATE_REVISION`
  from the original preparation run. Omit the directory
  for `intent drain` and `quorum deactivate`.
  GitHub Actions derives the revision itself and the publishers repeat their
  configuration and artifact checks before requesting credentials.

A nonzero exit blocks the check. Successful JSON receipts report `offline: true`,
`applied: false` and `cloudQualified: false`. Keep reviewed inputs outside source
control. Local checks cannot establish GitHub environment protection, actual
permissions, service availability, live journal history, drain status or recovery
readiness. Continue to use the protected workflows and live verification gates.

### Live deployment smoke checks

Run one check at a time from a trusted runner with private DNS and network
access after the corresponding deployment step. Each command requires
`--live`. The offline preflight above checks the same inputs without a token.
For release preflight, use the workflow stage name and repository switch.
Live checks never run on pushes or pull requests.

```bash
npm run azure:smoke -- seed --binding /private/bootstrap.json --file /private/bundle.json --live
npm run azure:smoke -- quorum stopped /private/quorum-candidate --live
npm run azure:smoke -- quorum active /private/quorum-candidate --live
npm run azure:smoke -- intent stopped /private/intent-candidate --live
npm run azure:smoke -- intent active /private/intent-candidate --live
npm run azure:smoke -- dashboard --binding /private/smoke.json --live
```

**Seed.** Reuse the [reviewed seed inputs](#hosted-database-bootstrap-and-methodology-seeding),
publisher identity and approved `AZURE_BOOTSTRAP_APPROVED_SHA256`. The
check reads the schema, publisher grants and publication record in a
read-only transaction and verifies the manifest, catalog and every referenced
Blob against the reviewed bundle. It does not publish or change a channel.

**Release.** Dispatch `smoke-stopped` on the default branch after deploying
with admission closed. For Intent, use `smoke-active` after activating the
release and starting any bound dashboard API. Supply the current candidate's
original `candidate_run_id`. Use `INTENT_RELEASES_ENABLED=true` with
`intent-maintenance` or `QUORUM_RELEASES_ENABLED=true` with
`quorum-zip-recovery` for stopped Quorum. Use `quorum-activation` for
[active Quorum](#managed-quorum-activation-and-shutdown). Actions derives the revision and requests OIDC
assertions on the protected runner. The CLI takes the unpacked candidate.

- Set `AZURE_SUBSCRIPTION_ID`, `AZURE_TENANT_ID` and `AZURE_CLIENT_ID`
  to the deployment binding's values. For standalone seed and release
  commands, supply `AZURE_FEDERATED_TOKEN_FILE` for the selected identity.
  Release checks also use the separate drain verifier.
- With the `INTENT_` or `QUORUM_` prefix, set `RELEASE_BINDING` to the
  current deployment output, `DRAIN_BINDING` to the matching drain output,
  `APPROVED_SHA256` to the approved manifest hash and `JOURNAL_ANCHOR` to
  the latest independently retained anchor. For the CLI, set
  `CANDIDATE_REVISION` to the original 40-character commit. Set
  `INTENT_RELEASE_FROM` to `INTENT_APPROVED_SHA256`. Quorum smoke omits
  `QUORUM_RELEASE_FROM` and does not need a Terraform backend or rollback plan.

The checks verify the current journal, packages, registry image, pool, host
settings, recorded OneDeploy operations and drain evidence. Run during an
idle window. The drain verifier takes the maintenance lock and checks for
work in progress, sessions and task hub queues. During the Intent check,
new starts and dashboard readiness can temporarily return 503. Wait for
the check to finish before probing the dashboard. Active Intent requires
open admission for the approved release and running hosts. Active Quorum
requires the same for edits and checks the private HTTP handlers. Quorum
`readiness` continues to assess rollback to a predecessor.

**Dashboard.** Package with `npm run package:azure-dashboard` and deploy
the API containing `GET /api/platform/readiness`. Keep the generated
`smoke.json` outside the web root. Set `AZURE_SMOKE_DASHBOARD_SHA256`
to the independently approved file hash printed by packaging,
`AZURE_TENANT_ID` to the dashboard tenant and `INTENT_APPROVED_SHA256`
to the expected active release. Set `QUORUM_APPROVED_SHA256` as well
to require an exact active Quorum release on a shared API.
For the live command only, point
`AZURE_SMOKE_ACCESS_TOKEN_FILE` at a regular owner-only file (mode `0600`)
containing a short-lived delegated Entra v2 token for the dashboard API
scope. Never use deployment credentials for this check.

The probe checks HTML, entry JavaScript and CSS hashes and media types,
Yjs `/readyz` and anonymous authentication challenges before sending the
token to the approved dashboard origin. It rejects redirects. Authenticated
GETs check platform capabilities, the consent broker and live database
readiness. Normal sign-in may refresh the user's identity and role mappings.
The API returns 503 on schema or configured release admission failure.
The dashboard probe requires execution enabled and an exact release match.
`copilotConnected` reports consent separately.

A failed check exits nonzero. Successful JSON receipts include the checks
and approved hashes with `verified: true` and `cloudQualified: false`.
These point-in-time checks do not open WebSockets, start an intent, call a
model or prove end-to-end delivery. Keep tenant qualification separate.

### Worker isolation and restricted egress qualification

Run `smoke-isolation` once per restricted pool after `smoke-stopped` and
before activation. Rebuild and publish the workers first. While drained,
apply the reviewed pool configuration with `WORKER_NETWORK_PROFILE` set by
Terraform from the resource prefix and Copilot plan. Legacy pools remain
inspectable for recovery. They and egress-disabled pools cannot qualify.

Use the [release smoke inputs](#live-deployment-smoke-checks), including
the preparation run ID and latest journal anchor, on the default branch.
For Intent use `intent-maintenance` with `INTENT_RELEASES_ENABLED=true`.
For managed Quorum use `quorum-activation` with `QUORUM_RELEASES_ENABLED=true`
and `QUORUM_ACTIVATION_BINDING` even though the sites are stopped.
Neither role needs its activation switch for this check.

Preview the inputs offline. Run the live commands only on an approved
private runner as an alternative to the protected manual workflow stages.

```bash
npm run azure:preflight -- intent smoke-isolation /private/intent-candidate
npm run azure:preflight -- quorum smoke-isolation /private/quorum-candidate
npm run azure:smoke -- intent isolation /private/intent-candidate --live
npm run azure:smoke -- quorum isolation /private/quorum-candidate --live
```

This is the only smoke stage that allocates a worker. With admission closed
and sites stopped, the drain verifier holds the maintenance lock and uses
its existing Session Executor role to open one temporary session. It checks
the pool configuration and requires a fresh reply matching the role, profile
and signing public key. The worker rejects forwarded credentials and checks
its environment and non-root identity. It accepts no target URLs, commands,
user data or model credentials.

- The worker requires certificate-verified TLS to `api.github.com` and the
  selected Copilot host over public IPv4, and to the registry over private
  IPv4. Intent also checks private TLS to the gateway and broker.
- TLS to `example.com` and one other Copilot plan must time out or reset.
  TCP connections to the deployment's private Blob endpoint on port 443 and
  the instance metadata address on port 80 must time out. The worker sends
  no HTTP requests to these destinations. Missing or unexpected DNS answers,
  certificate failures and refused connections fail the check.

The verifier checks that the session refuses a normal work challenge,
attempts to stop its own session even after a lost reply and verifies the
drain again. If interrupted, keep admission closed and confirm the pool is
empty before retrying. The check leaves the sites and admission unchanged.

Treat the receipt as a sample of IPv4 connectivity. An outage can mimic a
block. Compare the result with firewall logs and effective network policy.
It cannot establish containment for every destination, IPv6, isolation
across concurrent tenants or successful paid execution.

### Tenant qualification and deployment checks

`azure:qualify` checks the signed-in application path through the private
dashboard, API, consent broker, document service and Web PubSub. Add
`--deployment` to require proof of the seed and active hosts in the same
deployment. A successful result covers those paths only. It leaves
`cloudQualified: false` and never starts an intent, invokes a model, changes
admission, grants membership or deploys resources.

**Prepare a disposable space.** Use a dedicated owner with a connected
Copilot account, a viewer and a third signed-in user who has no membership.
All three must be distinct non-administrators. As the owner, create an
unconfigured business draft. Keep the space idle and restrict it to test
data. Use the application's `userId` from `GET /api/auth/me` for each user.
Store the following fields in a private `qualification.json`, replacing the
placeholders with the actual lowercase UUIDs and reviewed SHA-256 digests.

```json
{
  "version": 1,
  "purpose": "disposable-draft",
  "tenantId": "<dashboard tenant>",
  "dashboardSha256": "<smoke.json digest>",
  "intentReleaseSha256": "<active Intent manifest digest>",
  "quorumReleaseSha256": "<active Quorum manifest digest>",
  "projectId": "<space ID>",
  "intentId": "<draft ID>",
  "ownerUserId": "<owner ID>",
  "viewerUserId": "<viewer ID>",
  "outsiderUserId": "<nonmember ID>"
}
```

Reuse the dashboard smoke variables `AZURE_TENANT_ID`,
`AZURE_SMOKE_DASHBOARD_SHA256`, `INTENT_APPROVED_SHA256` and
`QUORUM_APPROVED_SHA256`. Omit both Quorum pins only for an API with no
Quorum release. Run from a trusted checkout with the root dependencies and
the separate Yjs dependencies installed. A preview reads local files only,
needs no tokens and returns `verified: false`. Check the target independently
before approving the exact file bytes as `AZURE_QUALIFICATION_APPROVED_SHA256`.

```bash
npm ci --prefix lambda/yjs-server --ignore-scripts
npm run azure:qualify -- --binding /private/smoke.json --file /private/qualification.json
```

**Bind deployment evidence.** Use the [smoke checks](#live-deployment-smoke-checks)
under their separate identities. Capture the JSON from the seed, active
Intent and, where configured, active Quorum checks. For CLI capture use
`npm run --silent azure:smoke -- …` to omit npm's banner. Use fresh receipts
from this version of the tools. A trusted job can assemble the receipts
with `jq`, omitting `quorum.json` for deployments without Quorum.

```bash
jq -s 'map({key: .stage, value: .}) | from_entries' seed.json intent.json quorum.json > /private/evidence.json
npm run azure:qualify -- --binding /private/smoke.json --file /private/qualification.json --deployment /private/evidence.json
```

Set `AZURE_SUBSCRIPTION_ID` and the seed plan's `AZURE_BOOTSTRAP_APPROVED_SHA256`
before previewing this mode. Supply the exact evidence file digest from the
trusted job through `AZURE_DEPLOYMENT_EVIDENCE_SHA256` for a live run. Receipts
are unsigned. Protect the producing jobs and transfer the digest independently
of the JSON. The probe rejects missing or stopped stages, mismatched releases,
targets or dashboard routes, and future or expired evidence. All receipts
must be less than one hour old through completion. The deployment result
includes `validUntil` in Unix milliseconds. Supplying the evidence digest
also prevents accidentally omitting `--deployment`.

**Require worker isolation.** To include the [pre-activation checks](#worker-isolation-and-restricted-egress-qualification),
capture one isolation receipt for each active role and use the following
bundle instead. Omit both Quorum files for an Intent-only deployment.

```bash
jq -s 'map({key: (if .state == "isolation" then .stage + "-isolation" else .stage end), value: .}) | from_entries' \
  seed.json intent.json quorum.json intent-isolation.json quorum-isolation.json > /private/evidence.json
npm run azure:qualify -- --binding /private/smoke.json --file /private/qualification.json --deployment /private/evidence.json --require-isolation
```

Pin the digest of this complete bundle for the live run. Each isolation
receipt must be no later than its active check and match the deployment,
manifest, revision, pool configuration, image, Copilot plan and queue count.
The one-hour window starts at the earliest receipt. `isolationReceipts`
reports the number matched. This optional gate does not control activation.

**Live runs write test data.** Only after approval, use a private runner
without deployment credentials. Set `AZURE_SMOKE_ACCESS_TOKEN_FILE` for the
owner, `AZURE_QUALIFICATION_VIEWER_TOKEN_FILE` for the viewer and
`AZURE_QUALIFICATION_OUTSIDER_TOKEN_FILE` for the nonmember. Use separate
regular files with mode `0600` containing short-lived delegated Entra v2 API
tokens. Keep credentials, logs and WebSocket query strings out of artifacts.
Append `--live` to the chosen preview command. CI runs only local fixtures.

The probe checks the dashboard and exact active release pins, the three
identities and space permissions, and refusal of nonmember reads and
realtime grants. It checks viewer write denial through REST and Yjs. It
writes random keys to a separate draft map, waits for persistence receipts,
reconnects and removes the keys. It posts a fixed message twice with one ID,
checks the viewer's scoped event and REST readback, then redacts the message
and checks the viewer's readback again. A final check verifies the draft
revision and release pins. A failure exits nonzero with the failed check name.

Expect a discussion, redacted message history, events and document
checkpoints to remain. A lost response still triggers a cleanup attempt.
After interruption or failed cleanup, inspect or retire the disposable
fixture before reuse. Browser login, running-service restart, membership
revocation during a session, cross-tenant worker isolation, paid execution, GitHub
delivery and rollback still need separate approved exercises.

### Hosted database bootstrap and methodology seeding

Use `npm run azure:bootstrap` from a trusted checkout on the private runner.
The two stages have independent approvals and identities. Both commands
below produce **offline previews**. They need the named Terraform output
and, for seeding, the reviewed importer bundle. Neither preview obtains
a token or contacts the deployment.

```bash
npm run azure:bootstrap -- schema --binding bootstrap.json
npm run azure:bootstrap -- seed --binding bootstrap.json --file reviewed-bundle.json
```

**Configure the foundation.** Leave `platform_bootstrap` unset to keep
automated bootstrap disabled. For an approved deployment, set
`postgres_admin_type = "ServicePrincipal"` and provide the corresponding
`postgres_admin_name` and `postgres_admin_object_id`. Set
`platform_bootstrap.admin_client_id` to that administrator's application ID.
Set `platform_bootstrap.publisher.client_id` and `.object_id` to the application
and service principal IDs of a separate federated methodology publisher.
Keep both identities separate from runtime, deployment, image publication
and drain identities.

Save only `terraform -chdir=infra/azure output -json platform_bootstrap` as
`bootstrap.json`. Refresh it after adding managed hosts or drain verifiers.
Terraform provisions a custom Blob role on the existing `artifacts` container.
Its [path condition](https://learn.microsoft.com/en-us/azure/storage/blobs/storage-auth-abac-examples)
limits reads, writes and deletes to the catalog prefix. Delete access supports
cleanup of losing concurrent uploads. Verify the effective boundary in Azure,
including denial outside that prefix, before allowing publication.

**Review and apply.** Use these protected operator settings separately for
each stage. Keep admission closed and run schema work in a drained window.
Review the target, migrations, guards and grants for `schema`, or the target,
bundle digest, source, closure and compatibility report for `seed`.
Append `--apply` to the same command only after approval. Changes to the
binding or reviewed inputs require a new preview and approval.

| Setting                                       | Source                                                                                                                       |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` | Exact `tenant_id` and `subscription_id` from the named binding.                                                              |
| `AZURE_CLIENT_ID`                             | `admin.client_id` for `schema` or `publisher.client_id` for `seed`.                                                          |
| `AZURE_FEDERATED_TOKEN_FILE`                  | Runner-provided assertion file for that identity. Keep assertion contents out of configuration, logs and receipts.           |
| `AZURE_BOOTSTRAP_APPROVED_SHA256`             | Independently approved top-level `sha256` of this stage's preview. Keep this separate from worker release and npm approvals. |

1. **Schema.** The administrator connects to `postgres` to verify its own
   [Entra mapping](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/how-to-manage-azure-ad-users)
   and bind service logins by object ID. A conflicting name, tenant, object ID
   or administrator role blocks the operation. It then applies the ordered,
   checksum-pinned migrations to `aidlc`. The grant transaction installs the
   guards for configured drain identities. First installation closes intent
   admission and, if configured, [managed Quorum admission](#managed-quorum-activation-and-shutdown).
   Repeating setup preserves the stored admission states.
2. **Permissions.** Bootstrap grants database connect, schema usage and
   schema-history reads to the listed logins. It grants the verifier and
   dashboard admission permissions described in the
   [maintenance guide](#hosted-intent-drain-activation-and-rollback).
   The seed login receives read and insert access to `catalog_objects` and
   `catalog_releases`. Unexpected application table access blocks seeding.
   Grant application-specific data access separately to the individual host
   roles before starting services. Bootstrap does not infer application grants
   or revoke existing privileges.
3. **Seed.** The publisher checks the schema, writes immutable objects,
   publishes the database marker last and reads the manifest back. Save
   the receipt. Register and approve the release through the
   [administrator workflow](#release-registry-and-read-only-selection)
   before selecting it for a hosted intent. Seeding never changes channels,
   certifies a methodology or starts execution.

**Interrupted operations.** Principal creation, migration and grants have
separate commit boundaries. Inspect the database after an uncertain result.
For a failed publication, check the marker and object references. An upload
can leave unreferenced bytes. Retry with the same approved inputs to reuse
matching records. Never replace a conflicting digest or remove a referenced
object to force a retry.

## Remaining implementation

M0's complete semantic query/workload catalog and managed runtime/replay
qualification are unfinished. M1/M2 extraction and persistence cover a
tested subset; the Azure HTTP host supplies authenticated identity,
capabilities, space settings, saved business drafts, artifact bodies/history and
discussions with scoped file transfers.
It also serves the signed-in application directory, supported member/role
operations, stage-responsibility views, repository metadata and ordinary
catalog authoring/semantic-preview routes.
It returns `501` for unported routes. The separate consent broker supplies only its explicitly
registered personal authorization routes.

Remaining work includes remaining REST/graph migration, automated upstream methodology import,
other hosted tracker providers and hosted Codex credential integration,
other canonical graph domains and deployed Yjs/Web PubSub qualification; native
methodology and managed-environment qualification; complete multi-lane/Git
delivery and recovery parity; AWS extraction and full data/identity migration; backup,
resilience and capacity rehearsals; and controlled release operations.

Existing executions must remain bound to their original provider/host.
Do not import Lambda durable histories as resumable Azure jobs, copy
credentials in migration artifacts, dual-write between providers or
silently route Azure work back to AWS. Keep AWS and the user's local stores
intact while completing and qualifying the port.

## Deterministic artifact projections

PostgreSQL retains immutable sections, typed items and citation references
bound to each canonical artifact revision and content checksum. The extraction
registry, item relationship rules, coverage calculation and graph node DTOs are
shared with AWS. Projections never become authored content or scheduler state.

The existing authenticated `GET .../intents/{id}/graph` route now exposes
artifacts, typed items, promoted units, the project's persisted knowledge
and learning-rule corpus, discussion threads, questions, steering history,
recorded pull requests and committed-file traceability.
Its response declares `scope: stored-knowledge` with explicit `unavailableDomains`
and data-quality warnings. The dashboard labels these as recorded facts, not live
provider checks or enabled execution. Units come
from the persisted promoted `UNITPLAN`, not inferred artifact prose.

Item relationships are resolved from current projections at read time:
removing a reference cannot leave a stale materialized link. Superseded artifact
generations and their item rows remain history-only. Repeated artifact names
in different lanes use their logical identities; conflicting intent-wide typed
item IDs are refused instead of arbitrarily selecting a source.

A source change without a matching projection returns `DERIVATION_REQUIRED`,
not an empty item list. The dashboard removes cached derived items and shows
the error. Canonical edit impact independently resolves citations from current
Markdown, so an unprojected document still receives a stale marker when its
upstream source changes.

Projection extraction and reads are bounded to 10,000 nodes and 16 MiB.
Citation references/topology are bounded to 10,000; node IDs to 2,048 UTF-8
bytes and cited types to 512 bytes. The graph response allows 10,000 nodes,
30,000 edges and 16 MiB; over-limit results fail rather than silently truncate.
Coverage uses the complete bounded current item set, not the first item page.
These bounds are not a cloud workload or capacity qualification.

### Discussion relationships

The graph reads actual persisted thread metadata and intent/artifact references,
never discussion-message bodies, mentions or attachment bytes. It links each
thread to its owning intent, and resolves artifact topics against current logical
heads. A thread whose topic is archived, ambiguous or not yet projected remains
visible with an explicit unavailable-anchor notice; no topic edge is guessed.
Question threads retain their own question index and canonical title, including
the existing JSON-encoded question payload, and link to their scoped question
record. Showing a thread or a stored answer does not enable gate mutations.

Thread creation and status updates commit a refresh hint with the stored change.
The existing realtime subscription invalidates the graph only for the matching
intent/project, including the legacy `sprintId` event spelling. HTTP reads remain
authoritative. Historical transfer retains the same thread topology; graph reads
do not rewrite the conversation or backfill synthetic participants.
Discussion projections allow at most 5,000 threads and 4 MiB of stored metadata,
within the overall graph limits above.

### Questions and steering history

The graph projects authoritative `HUMAN#` question gates and `STEER#` course
corrections directly from their stored records. It retains recorded answers,
authors, revision links and superseded status, without consuming steering or
resuming a workflow. Non-question workflow gates are not fabricated as questions.
Each identity is qualified by its intent; another intent's identically named
question cannot receive a discussion or `REVISES` link.

Only captured revision targets produce `REVISES` edges. `INFLUENCES` is projected
from recorded, revision-pinned links, never inferred during a read. Callback IDs,
grants, draft answers and other control-plane fields are excluded from the graph
DTO. The existing graph details distinguish recorded answers and retired questions
from questions that are still pending.

The combined question/steering read is limited to 5,000 rows and 4 MiB of source
metadata, with the overall graph limits still applying. Invalid source identities
or malformed question payloads fail explicitly instead of becoming an empty graph.
Lifecycle hints and reconnect invalidate the shared graph cache; output chunks
do not. These are stored-history views, not enabled execution or gate-answer APIs.

### Recorded input influence

Owned artifact writes record the same-stage answered questions available at that
write, matching the existing AWS writer's attribution rule. Input snapshots and
the exact target artifact revision/checksum commit with the canonical content.
A retry of an unchanged write does not retrospectively attach questions answered
later. Unowned human edits and system repairs do not inherit new agent attribution.

The named `linkSteeringInfluences` operation records explicit links only for
steering consumed by the calling stage and its current outputs. Run/stage-attempt
ownership is checked in the mutation transaction. Pending steering reads are
bounded, and the existing signed store HTTP contract now supports fenced
`markSteeringConsumed` compare-and-set writes. This does not implement hosted
prompt delivery or conversation recovery.

Source snapshots are immutable and shared across their links. The graph displays
a link only while both its input snapshot and target revision match current
records; older facts remain in history with a stale-link notice where applicable.
This is recorded attribution, not a claim that an agent followed the input
correctly or that required reviews have passed. Graph relationships never drive
scheduling.

Schema migration 16 adds input snapshots and influence records. Historical
transfer validates snapshot checksums, canonical inputs, target revisions and
recording stamps. Rebuilding deterministic artifact projections does not invent
missing influence history. `knowledge.changed` is a scoped refresh hint; it does
not claim that an artifact derivation job completed or wake a workflow.

### Recorded pull requests

Final intent PRs use the same current-run and supported-legacy delivery selection
as the stored intent-detail API. A previous run's publication is not relabeled as
a later run's delivery after rewind. Ambiguous legacy references produce an
explicit graph warning rather than an arbitrary selected PR.

Section/unit PRs retain the latest stored per-repository record, including closed
and merged outcomes. Their graph nodes are saved evidence, not proof of current
provider state or eligibility to unblock another unit. The details panel labels
this distinction. Both kinds link to their owning intent; the reader never creates,
merges, inspects or refreshes a provider request.

Delivery projection reads allow 5,000 process rows and 4 MiB including execution
metadata. Source ownership, record identities and recorded HTTP(S) links are
checked before projection; credential-bearing or non-web URLs fail rather than
being exposed or replaced with invented links. Private callbacks and grants are
excluded by shared DTO allowlists. Historical transfer retains the same recorded
PR nodes without granting permission to resume delivery.

### Recorded file traceability

The named `ingestCodeFiles` repository operation uses the existing engine input
schema, file identity, path normalization and evidence-slug rules. It accepts
canonical repository-relative paths and a recorded commit reference, not file
bodies or an instruction to read a workspace. A valid current run/stage-attempt
owner is required; the stage row supplies the lane and section attribution.
The signed graph endpoint now exposes this operation with the same atomic
ownership fence. Hosted worker bootstrap and deployment routing remain
disabled and unfinished.

An observation captures exact artifact revisions and checksums for its declared
implementation references. Deterministic extraction uses the canonical source
even if its graph projection has not been built yet; no inference is run.
Later document edits do not silently attach that old commit to a new requirement.
The graph retains the file and marks outdated or originally unresolved references
explicitly. Unit links likewise bind to the promoted `UNITPLAN` snapshot rather
than deriving scheduling decisions from prose.

Each metadata observation and supersession has immutable history. A different
commit supersedes only the same repository/unit/path slot. Parallel lanes retain
independent graph identities even when they report the same commit and path;
the original shared file identity remains in the stored record. Delayed duplicates
cannot revive an old result. Rewind retires the selected stages' file metadata
in the same transaction as their artifacts; a newly owned attempt may record the
revision again. Storage and its refresh hint commit together.

Input batches allow 5,000 files, 1,000 evidence IDs per file and 4 MiB overall.
Captured metadata is bounded to 16 MiB and 30,000 evidence links per batch.
Current file reads allow 10,000 records and 16 MiB, within the overall graph cap.
Path-slot uniqueness uses a validated digest so supported UTF-8 paths do not
overflow a database index key. Missing files are not inferred as deletions from
a changed-file batch: this is recorded provenance, not a current filesystem index.

Schema migration 15 adds file heads and immutable versions. Historical transfer
validates identities, metadata hashes, current-slot uniqueness, revision closure
and referenced artifact versions without reviving imported executions. Deploy the
matching API and dashboard revision together so graph warnings and recorded-only
notices are interpreted correctly.

### Project knowledge and learning rules

The PostgreSQL repository implements the existing named `recordTeamKnowledge`,
`getTeamKnowledge`, `recordLearningRule` and `getLearningRules` operations.
Project, record kind and authored ID form the storage identity. Reads span
intents in the same project; selecting an agent also includes the shared corpus.
The existing team/project learning layers and source-provenance stamp are shared
with AWS. The graph shows bounded previews and `INFORMS` links for this current
project corpus, not evidence that a historical prompt consumed that exact revision.

Writes require a current execution-controller run fence or all three stage-worker
ownership fields. Ownership, current platform binding, source scope, canonical
head and immutable history are checked/committed in one transaction. Retry of
the current identical write is idempotent; optional expected revisions refuse
conflicting edits. Caller property bags cannot forge the trusted provenance or
human edit/verification stamp. These are internal engine contracts, not new
public human-edit endpoints or enabled agent execution.

Each entry permits 64 KiB of content, 2,000 bytes of title and 16 KiB of supplied
properties. Complete corpus reads refuse more than 5,000 records or 16 MiB;
they never silently truncate prompt context. Historical transfer retains current
entries and every revision, checks checksums and history closure, and keeps
imported executions non-resumable. This requires schema migration 13; no running
user store is migrated automatically.

### Trusted controller activities

The workflow controller owns execution-wide writes. It must pass the run ID
captured when scheduling an activity. The worker HTTP gateway never resolves a
missing run ID from the current execution. Existing AWS grants and durable
step names stay unchanged.

Execution-mode grants are read-only on the PostgreSQL worker store. Stage
workers may open questions and save their own checkpoint evidence. They
cannot issue validation gates, record stage approvals or sensor overrides,
or mark the execution complete. The AWS store retains its existing grant
contract. No running Azure workers need a transition because hosted dispatch
remains disabled.

The worker may claim an unassigned stage or repeat its own signed callback.
To replace a callback on a parked stage, the controller must first claim the
new callback through the trusted repository with the captured previous
`ifStageCallbackId`. The stage save preserves the signed callback and
the stored attempt number. A worker cannot reset the attempt after rewind.

For a release-pinned sensor pass the runner forwards the check's execution
plane (`write` or `gate`) and applicability. PostgreSQL stamps owned verdicts
with the current attempt number and a hash of the dispatch identity under
the execution lock. The stored sensor row carries no raw callback token.
Earlier sensor rows remain readable. The AWS sensor record format is unchanged.

An owned worker progress update can repeat the current status and pending
task. It cannot replace the execution's wait. Competing linear parks commit
only one gate. A worker with a signed unit must include that unit on its
questions so that only its own stage parks.

The controller calls `controllerActivities.openEngineGate` with a stable
`humanTaskId`, the captured scope and the gate definition. A stage gate
includes its captured attempt. The activity verifies the stage, inserts
the pending task and parks the execution in one transaction. An explicit
lane gate leaves the execution running for its siblings. Concurrent calls
and retries with the same definition return the same ID, including after
an answer. A changed definition or attempt cannot reuse that ID.

For a release validation the trusted host passes `validation`
with the dispatched `stageCallbackId`, pinned `policy`, `outputArtifacts`
and `sensors`. It can also supply the validation round, reviewer verdict,
ensemble evidence and changed inputs captured by the runner. The controller
derives the options from the shared preconditions, the stage findings and
the stored evidence. It refuses a caller-supplied option list for these gates.
Sequential validation enables the learning ritual only when `learnings` is `on`.
The controller rejects a contradictory gate flag.
As with stage-owned graph writes, the execution ID must equal the intent ID
so artifact edits and approval checks acquire the same execution lock.

An absent check, a different dispatch or a held write sensor prevents this
gate from opening. An ordinary blocking gate verdict requires a reasoned
override or revision. A release-integrity failure cannot be overridden.
The controller checks the evidence again before accepting an approval.
If evidence changed, the reviewer can still request changes. Earlier gates
without the validation inputs retain their existing answer and resume behavior.

On PostgreSQL, the saved human task determines which run receives an answer.
Caller preconditions must agree with that task. A worker question must still
be the pending question for the same stage callback. A stale answer changes
neither the task nor the workflow outbox.

`deliverWorkflowSignals` leases a bounded batch from that outbox and calls an
injected `workflow.signal` with the stable message ID, execution ID, original
run ID, signal name and payload. The transport must target that specific run
and tolerate duplicate IDs. Only `{ accepted: true }` acknowledges a delivery.
Failures and expired leases allow another attempt. A failed delivery leaves
other acknowledged messages alone. This is a private workflow channel,
separate from realtime refresh hints. Tests exercise both an in-process
transport and the registered listeners with a simulated task hub.

The host calls `controllerActivities.resumeHumanTask` before waiting and
again when woken. It supplies the captured project, intent, execution, run
and task IDs, plus the stage instance, callback, unit and section when
applicable. A pending task returns `{ pending: true }`. An answered task
returns the saved gate for the host to evaluate, including rejections. The
activity accepts no decision or reviewer from a signal.

The first consumption marks the task and clears its linear wait atomically.
Retries return the same gate without rewriting the execution. Changed owners
and replaced waits fail the condition. Lane gates preserve the execution's
other waits. A parked question keeps its stage and conversation intact until
the worker resumes.

For evaluated validation gates, the intent controller supplies the captured
`attempt` to `resumeHumanTask`. It checks evidence and records the decision in
the same transaction as consumption. A stale approval fails the run without
issuing a receipt. Restart the stage for fresh review. Replay also handles
previously consumed answers without a receipt. Without an attempt, consumption
alone grants no approval. Older callers can still follow it with
`controllerActivities.recordStageApproval` using the captured `projectId`,
`intentId`, `executionId`, `orchestratorRunId`, `stageInstanceId`, `attempt`
and `humanTaskId`. It reads the saved decision and reviewer, checks the
successful dispatch and verifies that the evidence still matches the offer.
A revision or loop-back returns its decision without writing approval records.
An unevaluated gate cannot issue an approval.

The stage approval, any sensor override and their timeline events commit
together. The receipt records the reviewed artifact fingerprints for this
stage, including unattributed legacy heads, and the learning disposition.
Retries preserve the first receipt even after later edits. A different
decision for the same attempt conflicts. Sensor override evidence includes
the reviewer, bounded reason, affected sensor IDs, results and diagnostics.
Workers and browser clients cannot invoke this activity. The PostgreSQL
worker gateway also reserves the approval, override and learning audit
events for the controller.

The PostgreSQL adapter exposes `controllerActivities.recordGateLearning` for a
once-per-workflow validation gate. After recording the stage approval, the
trusted host supplies `projectId`, `intentId`, `executionId`, `orchestratorRunId`,
`stageInstanceId`, `attempt` and `humanTaskId`. The activity takes the lesson
and reviewer from the saved human answer and checks the matching approval
receipt under the execution lock. Empty answers produce no rule.

The project rule, immutable revision, timeline event and `knowledge.changed`
refresh hint commit together. Retries use the gate's timeline event to avoid
reapplying the original text over a later edit. Cancellation, rewind and
attempt or dispatch changes invalidate stale calls. A failed write leaves the approval
intact. The intent host retries the same receipt and learning before it
advances the stage.

### Creating and starting hosted intents

The authenticated dashboard API can create and start gated
Copilot intents. It needs a configured [private controller](#durable-functions-intent-orchestration),
the reviewed methodology bundle in the registry, and a starter who has
connected their own account through [Copilot consent](#per-user-copilot-consent).
Keep startup off until the isolated worker and private endpoints have been
qualified. The profile defaults to off and is independent of Quorum.

Configure the dashboard API with the same PostgreSQL database, catalog,
`AZURE_WORKFLOW_VERSION` and `AZURE_RUNTIME_PROFILE` as the controller.
Install the [admission guard](#hosted-intent-drain-activation-and-rollback)
and grant its API role column-level SELECT on
`public.intent_admission.active_sha256`. Keep admission writes with the drain
verifier. The API needs no task hub credentials, pool access or OAuth tokens.

| API setting                                 | Value                                                                                                                   |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `AZURE_INTENT_START_ENABLED`                | Explicit `true` after coordinated deployment. Absent or `false` keeps startup disabled.                                 |
| `INTENT_HUB_NAME`, `INTENT_STORAGE_ACCOUNT` | Exact hub and storage account names from the approved private controller. Use the intent account, separate from Quorum. |
| `INTENT_COPILOT_MODEL`                      | Approved model identifier captured at configuration.                                                                    |
| `COPILOT_OAUTH_CLIENT_ID`                   | Application client ID shared with consent and the private intent broker.                                                |
| `INTENT_RELEASE_SHA256`                     | Lowercase SHA-256 of the activated intent application release manifest. Update with every activation or rollback.       |

For the managed API, set `intent_dashboard` on a foundation with
`intent_host`, a drain verifier and `quorum_applications`. Set `model` to the
approved pinned model and `release_sha256` to the exact application manifest
digest. When any repository has an `issueReaderInstallationId`, also supply
`issue_reader.app_id` and `issue_reader.app_key_id`. The latter must reference
a distinct signing key, including across rotations. Provision signing rights
and private access to the GitHub key vault separately. OAuth client, workflow
version and runtime profile must match the private intent sites.

With the API stopped, install its settings before activation or rollback.
The verifier reads the actual private site's profile before the transition
and again before reopening admission. Readiness can inspect a running API
for an active release. A mismatch blocks activation, while drain stays
available. Restore the target settings before retrying a failed rollback.
The verifier never starts the dashboard. Start it separately only after the
approved hash is active. The route fingerprint includes the origin, Entra
settings, model and optional issue reader. The manifest digest is checked
separately so a ZIP change can use the same route. An existing unbound
journal keeps its old fingerprint. Adding or changing a binding needs a
drained route migration and cannot be done as a ZIP-only update.

Use these requests under `/projects/{projectId}/intents` with space write
access. Platform administrators also need membership.

1. POST with `draftOnly: true` and a title or prompt saves an unconfigured
   business draft. PATCH `/{intentId}` with the current `ifDraftRevision`
   and `configuration` containing `kind: aidlc`, `initial: true` and an optional
   `methodologyReleaseId`. A direct POST with a title or prompt and optional
   `methodologyReleaseId` and `scope` creates a configured draft in one step.
2. The wizard submits the displayed release ID. Omitting it resolves the
   eligible stable channel. The server verifies the published bytes and
   checks the registry revisions again before committing. It captures the
   workflow version, release digest and importer revision, versioned fork
   blocks, project settings, model and controller route. Later edits use
   those pins. To change releases, create a new intent.
3. PATCH the configured draft with `ifDraftRevision` to change text, language
   or stage selection. Send AI-DLC settings with the scope or composed grid.
   Read `/{intentId}?editState=draft` for the saved revision. A prompt and a
   supported pinned plan are required to start.
4. POST `/{intentId}/start` with `agentCli: copilot` and `ifDraftRevision`.
   The API rechecks membership and the draft after loading the plan. It
   requires matching active admission and the starter's live Copilot
   connection. One transaction records the run, credential reference,
   plan, `CREATED` state and start signal. Concurrent retries by the same
   starter return the active run. A failed write leaves the draft intact.
5. The private controller delivers queued starts and gate answers. Retain
   the matching API profile for in-flight answers. Closing admission blocks
   new starts while existing work drains. An unmatched release hash also
   blocks new starts. Native execution, hidden test releases, autonomous
   stage approvals and PR-per-unit delivery are unavailable on this path.

### Hosted question drafts and answer recovery

While a hosted Copilot stage waits for a structured question, space members
with stage `edit` permission can work on a shared answer. Other readers can
follow changes. Submitting the answer still requires `decide`. Each question,
including one in a parallel lane, has its own `intent-sq-{intentId}-{humanTaskId}`
Yjs room. The host checks the pinned execution, current run, lane, parked
stage, attempt and callback. Questions opened before the attempt field was
added still require the original callback and current pending task.

The dashboard flushes Yjs edits before saving a backup with
`PUT /projects/{projectId}/intents/{intentId}/gates/{humanTaskId}/draft`.
The hosted API stores one `answers` entry per question, with distinct
`selectedOptions` from the offered choices, optional `freeText` and an
optional top-level `agentNote`. Partial answers are valid. Each text field
is limited to 20,000 characters and the saved JSON to 100,000 characters.
The pending gate exposes `draftAnswer` on reload. The editor waits for sync
and seeds only a new, untouched document, so a newer checkpoint or a
deliberately cleared answer survives reconnect. Saving a draft creates no
steering, approval or wake signal. Workers cannot read unfinished answers.

Submission, cancellation and rewind clear drafts and close the affected
rooms in the same transaction as the gate change. The API cleanup timer
retries deletion of retired checkpoints every five minutes. History export
omits question rooms and preserves the submitted answer on the gate.

Update the API, private controller, worker gateway and Yjs host together
before enabling edits. No SQL migration or new worker permission is needed.
Keep the matching startup profile available for in-flight saves and answers.

### Hosted review feedback

When a pending hosted validation, walking skeleton or batch review offers
**Request changes**, contributors can edit its feedback together. Each
`intent-review-{intentId}-{humanTaskId}` room has its own `feedback` text.
Stage reviews use the pinned stage edit policy. Section reviews use the
same affected stages as their decision, with `edit` permission on each.
Viewers can follow edits. Submitting a decision still requires decision
rights. Section mode choices have no feedback editor.

The dashboard waits for sync and restores the PostgreSQL backup only into
an untouched room. A newer Yjs checkpoint wins, including an intentional
clear. After a local edit the dashboard flushes Yjs, reads the merged text
and sends `{ "feedback": "..." }` to the [gate draft PUT](#hosted-question-drafts-and-answer-recovery).
An empty string clears the backup. The text must fit a 64 KiB JSON
request-changes answer. An eligible pending gate returns `draftFeedback`,
initially `null`. Omission keeps older hosts on their existing Yjs path.

A listener restart preserves the pending gate. Saving feedback never wakes
the worker. Only the submitted answer supplies revision guidance. Skeleton and
batch revisions deliver the complete accepted feedback to each affected lane. A stage
approval can also include guidance. Approving a skeleton or batch discards
its unsubmitted feedback. A revision receives a new gate and room.
Submission, cancellation and rewind retire affected drafts and fence late
writes. The same cleanup timer retries retired review checkpoints, and
portable history excludes unsubmitted feedback.

Upgrade the dashboard, API, Yjs service, private controller and worker
gateway together before enabling feedback backups. Existing open reviews
with matching evidence can resume without a schema migration or additional
worker permissions.

### Hosted intent and gate attachments

With the hosted startup profile enabled, projects advertise
`intentAttachmentUploads`. A writer can select **Attach files** on a new
intent or saved draft. Local uploads work without a GitHub connection.
The dashboard first saves the draft and uploads local files before importing
any issue attachments. Review all inputs before starting.

Space readers can download files through the authenticated API.
The dashboard previews PNG, JPEG and WebP. The [attachment formats](../using-the-platform/creating-intents.md#attachments)
and limits apply here too, with 50 files per intent, 5 MiB per file and 25 MiB
in total. Text must be UTF-8. File signature and encoding checks cannot
detect malware. Treat files as untrusted and check what may be shared with
space members and Copilot before uploading or importing files.

When a Copilot author requests a PDF, DOCX or XLSX by ID, the worker uses
MarkItDown to extract text and tables on demand. Scans need a text layer.
Attach important charts and images separately and describe them in the prompt.
The [governed tool limits](#governed-copilot-intent-stages) apply to both
initial files and files supplied with answers.

**Upload protocol.** Under `/projects/{projectId}/intents/{intentId}`,
POST `attachments/upload` with an `attachments` array of `filename`,
`mimeType` and `size` descriptors. Each reservation returns a relative
application URL and content type. PUT the bytes to that URL using the
same authenticated identity. The API checks the reserved type, size and
contents, then rechecks access after the immutable Blob write. Repeating
the same PUT is safe while the draft or gate remains open. On a lost
response, check GET `attachments` for the saved ID. Use the returned
`attachmentRevision` when removing a file. Outstanding draft uploads
block startup until they finish, are released or expire.

**Files on answers.** New hosted runs advertise `gateAttachmentsSupported`.
Older runs keep text answers until a new compatible run takes ownership.
Use the same upload route with `humanTaskId` and optionally a zero-based
`questionIndex` for a particular question. Include `humanTaskId` in the
query when listing or removing these files. The API checks the live gate,
stage permissions and attempt on writes. Unsubmitted files expire after
24 hours. Wait for other reviewers' uploads before answering. Submit
`attachmentIds` with the decision so the API saves selected files, retires
unselected uploads and queues the wake-up in one transaction.

The existing API cleanup timer retires removed files and abandoned
`ISSUE-FILE#` reservations. Reservations expire after five minutes.
Startup pins each committed Blob reference and SHA-256 digest to the run.
Each worker job also pins the applicable answer files at dispatch. Concurrent
lanes exclude files from sibling stages in the same section. Rewind and
batch revision remove retired attempts from active inputs. Their original
files remain downloadable from the saved answers.

The private gateway checks membership, grant and job lease before and after
reading the file. On each dispatch, including resume, the worker verifies
the digest and rebuilds read-only `.aidlc/references/`. Git and workspace
checkpoints exclude that directory. Conversation history can retain tool
results. History transfer rejects bundles containing private file records
or pinned references because the bytes remain on the source host.

Drain active work and update the API, dashboard, controller, gateway and
worker together. No database migration or additional worker permissions
are required. Qualify the application gateway's PUT and download size limits
before activation.

### Hosted cancellation, listener recovery and rewind

Use the same opt-in API profile and POST under
`/projects/{projectId}/intents/{intentId}`. Send the displayed
`hostedCopilot.runVersion` as `ifRunVersion` on every request. Reload on
a stale version. The API resolves the actual run and route, checks current
space write access and applies the pinned stage decision policy. The
controller serializes changes with worker callbacks and human answers.

- **Cancel run** uses `/cancel` for `CREATED`, `WAITING` or `FAILED`. It
  returns the cancelled intent with HTTP 200. A repeat for the same run
  is safe. The controller retires pending gates, preserves answers, fences
  further writes and queues a wake. A running stage must park or finish first.
- **Recover run** uses `/recover` for `CREATED`, `RUNNING` or `WAITING`.
  HTTP 202 acknowledges the request. The relay reuses the committed start
  and its lease rules. It wakes a matching running listener or starts the
  same instance ID if missing, failed or terminated. Pending starts stay
  pending. Conflicting, suspended or completed instances need investigation.
  Recovery preserves the cursor, credential, worker job, gate and attempt.
- **Restart from a stage** uses `/rewind` for `WAITING`, `FAILED`,
  `CANCELLED` or `SUCCEEDED`. Supply an executed `fromStageId` and optional
  `guidance` up to 16 KiB. HTTP 202 returns `intent` and `steering`. The
  caller needs decision access for every reached stage being replaced and
  their own connected Copilot account. The transaction archives affected
  stage records, artifacts and code, retires pending questions and targeted
  guidance, and queues a new run with the original plan and pins. The worker
  starts from the preceding retained stage's sealed workspace, or a clean
  workspace at the first stage. New attempts require fresh checks and approvals.

Recovery and rewind require the run's original application release hash
in the API profile. Rewind also requires active admission. Drain blocks new
runs while allowing existing listeners to recover. Deploy the API, dashboard,
controller and credential broker together before enabling these controls.
Older hosts assume attempt zero. Existing runs without a stored controller
attempt still use zero. No additional database migration is required.

### Hosted parallel lanes and multi-lane rewind

The hosted dashboard accepts parallel sections with approved GitHub repositories
or no repositories. Each plan needs one upstream producer of `unit-of-work-dependency`.
The controller parses the current artifact from that attempt, saves the units
and dependency waves in PostgreSQL and requires human validation. A changed
plan invalidates the review. Workers cannot supply scheduling decisions.

Each section starts with the walking skeleton unless pinned policy disables
it. When work remains, a reviewer chooses gated waves or autonomous scheduling.
Gated waves need approval before the next wave. Autonomous lanes can start
once their own dependencies have merged. Both modes honor `maxParallelUnits`,
stage checks and required approvals. A request for changes resets the reviewed
units with new attempts and restores the preceding workspace. See
[parallel review](#parallel-review) for the evidence and decision rules.

Each worker has its own stage instance, callback, conversation and workspace.
The controller binds the worker grant and credential redemption to the unit
and section. It serializes integration, applying each lane's file changes
from its original fork to the latest sealed workspace. Conflicts fail the
run. Joined checkpoints omit CLI conversations. A retry uses the saved
integration key and inputs. A dependent unit can start only after integration.

The built-in dispatcher supports [GitHub.com integration](#hosted-github-integration-and-merge-recovery).
A custom dispatcher using `schedule` without the hosted GitHub profile must
return `ok: true` with `integrationResults` confirming every configured
repository from `dispatchIntent.integrate`. Partial evidence blocks dependents.

Lane questions and validations park independently. When every active lane is
waiting for review or an answer and no work can advance, the dashboard exposes
`hostedCopilot.lanesParked`. This also permits cancellation and rewind while
the intent stays `RUNNING`. The first answer clears this permission. The
controller checks the callbacks again under lock.

A restart at a unit stage applies to **all units** in that section and resets
later work. It returns to the first stage of the section if any lane has yet
to pass an earlier stage or its checks. Otherwise it restores each retained
prefix from its own fork, so discarded sibling edits stay out of the new
workspace. A restart after a section reuses the joined checkpoint. Rewinding
the producer archives the old unit plan and retires its lane identities.
Returning units receive fresh attempts. Affected sections require fresh
review decisions.

Upgrade the API, dashboard, controller, credential broker, gateway and worker
together before admitting parallel runs. The controller uses existing process
records and Durable activity names. Earlier sequential runs keep their saved
plans and callbacks. No additional migration is required.

### Hosted GitHub integration and merge recovery

**Opt in per project.** Repository-free runs need no GitHub settings.
For repository-backed starts, configure the same `INTENT_GITHUB_REPOSITORIES`
JSON array on the dashboard API and private intent controller. Each entry
binds one project to one GitHub.com repository and base branch.

```json
[
  {
    "projectId": "example-project",
    "repo": "example/service",
    "repositoryId": 123,
    "installationId": 456,
    "baseBranch": "main",
    "checks": "typescript-v1"
  }
]
```

For a Terraform-managed release, set `github` within `intent_applications`.
Use the same repository fields as above. For example,

```hcl
github = {
  app_id     = "12345"
  app_key_id = "https://example-git.vault.azure.net/keys/github/0123456789abcdef0123456789abcdef"
  repositories = [{
    projectId = "example-project", repo = "example/service", repositoryId = 123,
    installationId = 456, baseBranch = "main", checks = "typescript-v1"
  }]
}
```

Terraform includes the controller settings in the approved route hash and
shares the repository list with the managed dashboard API. Apply the
`intent_github_api_settings` output to an independently managed API.
Omit `github` to preserve an existing repository-free route. Drain before
changing a binding and verify the new settings before activation. Keep the
same repository bindings across a worker upgrade or rollback. Adding
settings manually causes release verification to reject the site.

Only the private controller needs `INTENT_GITHUB_APP_ID` and
`INTENT_GITHUB_APP_KEY_ID`. The latter is the versioned Key Vault key URI
for the GitHub App's RSA signing key. Keep it separate from the worker grant
key. The controller needs signing access and HTTPS access to `api.github.com`.
Install the App only on approved repositories with Contents and Pull requests read/write.
The controller requests [installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
for a single numeric repository ID and the current operation. It checks the
returned identity, permissions and expiry. Copilot consent remains separate.
The profile adds no installation secrets to the dashboard, worker or SQL.
App installation, key import, network configuration and live access checks
are separate operational work.

**Source and publication.** Startup rejects unmapped repositories, other
providers, sparse checkout and PR-per-unit delivery. The controller pins the
source commits before dispatch and verifies the recursive trees and blob IDs.
The checkpoint bounds of 16 MiB and 10,000 entries apply across repositories.
Truncated trees, submodules, symlinks, reserved paths, credential material and
changes to GitHub workflow files are unsupported. A single repository occupies
the workspace root. Multiple repositories use their `owner/repo` paths.
Workers receive files without remotes or Git metadata. New ignored files are
excluded, tracked files remain tracked and files outside repository roots
stay local to the workspace. Sensors use conservative file coverage.

**Editing the checkout.** New hosted Copilot plans with a code-generation
stage (a workspace requirement or a `code-generation-plan` output) require
a GitHub binding with `checks` on **every** repository. Set it to
`typescript-v1` for dependency-free projects or `typescript-npm-v1` for
projects using the approved npm packages. A run can use both profiles on
different repositories.
Startup returns `UNSUPPORTED_INTENT_PLAN` if any profile is missing.
Artifact-only plans can still run without repositories. On other plans,
an explicit profile also requires checks for that repository. The controller
pins `githubWorkspace: 1` on eligible plans. Previously pinned runs retain
their original tool set, including on recovery. Drain workers and deploy
the API, controller, gateway and worker together before admitting new runs.
This needs no schema migration.

**Supported build and tests.** Both profiles use `src/**/*.ts` and
`test/**/*.test.ts` with plain UTF-8 and regular file modes. Use letters,
digits, underscores or hyphens for name components
and relative `.js` imports. Each test module must directly export at least
one synchronous zero-argument function named `testName` or `test_name`.
A passing test returns the boolean `true`. Existing tests must remain intact.
For example, given `src/sum.ts` exporting `sum`, `test/sum.test.ts` can contain

```ts
import { sum } from '../src/sum.js';

export function testSum() {
  return sum(2, 3) === 5;
}
```

The controller checks the pinned layout before author dispatch. Markdown,
text, README, LICENSE, NOTICE and protected workflow files can accompany
the source. Both profiles reject build scripts, repository compiler settings
and other file formats. The npm profile also requires two package files
described below. Each project allows up to 100 TypeScript files, 20 test
modules and 200 tests. Each input file is limited to 128 KiB. The serialized
input, including both package files when present, must fit in 1 MiB.

The worker bundles the compiler and standard declarations. It compiles
with strict TypeScript targeting ES2022 and runs
the emitted modules in QuickJS WebAssembly without host APIs. The subprocess
has a 12-second deadline and a 192 MiB old-space limit. The guest has a
two-second execution budget, 32 MiB of memory and a 512 KiB stack limit.

**Pinned npm dependencies.** Set `checks = "typescript-npm-v1"` on the
repository entry in `intent_applications.github.repositories`. Commit a root
`package.json` and npm `package-lock.json` with `lockfileVersion: 3` and a flat
package graph.
Use ES modules and import declared dependencies by package name. For example,
a project using `import Decimal from 'decimal.js'` can declare

```json
{
  "name": "sample-pricing",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "dependencies": { "decimal.js": "10.6.0" }
}
```

The approved runtime packages are `decimal.js@10.6.0`, `zod@4.6.7`,
`strip-ansi@7.2.0` and `ansi-regex@6.2.2`. Include at least one. The only
optional development dependency is `typescript@6.0.3`. Selectors can use an
exact version or prefix that same version with `^` or `~`. The lock must pin
the exact versions, npm registry URLs, integrity hashes and transitive edges.
For example, `strip-ansi` needs `ansi-regex` in the lock. Project code must
declare `ansi-regex` directly to import it. Subpath imports, extra packages,
aliases, workspaces, lifecycle scripts and registry overrides are unsupported.

The worker image embeds the approved ES modules and type declarations.
The worker never runs npm, fetches packages or loads a checkout's
`node_modules`. The author can read both package files. Changing either
file requires a new pinned source revision. The controller checks them
against the original checkout and compares the worker's lockfile SHA-256
with its own before storing the receipt. The controller and worker ship
the same reviewed catalog. A change requires a coordinated worker and
Functions release.

Before human validation and publication the controller verifies each sealed
project in a separate signed, single-use session. The verifier receives the
source and any required package files without the conversation, model grant
or Git credentials. PostgreSQL records a `v2.git.checks` event and a receipt containing the exact tree,
checkpoint digest, worker version, diff counts, result and passing test count.
A completed build includes an output digest. Matching evidence can be reused
for the same run and checkpoint. A lane and its integrated result require
separate checks. Missing or failed evidence blocks ref updates and PR delivery.
A lost verification reply can be retried in a fresh session. A failed check
requires corrected work and a new checkpoint.

Parked work stays in sealed checkpoints. After stage checks and approvals,
the controller publishes sequential changes and integrates completed units
on `aidlc/<intentId>-<orchestratorRunId>` in each repository. A changed unit
gets a separate ref and a [two-parent commit](https://docs.github.com/en/rest/git/commits#create-a-commit)
joining its changes to the current intent head. Unchanged repositories are
verified too. Only generated branches are written. After workflow success,
the controller [opens pull requests and tracks merges](#hosted-github-pull-requests-and-cleanup).

**Interrupted merges.** PostgreSQL records the expected heads and prepared
commits before any ref update, then each confirmed repository. The controller
rechecks ownership and uses [non-forced updates](https://docs.github.com/en/rest/git/refs#update-a-reference).
A lost response resumes by reading the exact ref. If a branch moved elsewhere,
publication waits for reconciliation. The dashboard shows the pending operation
and confirmed count. The listener retries on its reconciliation timer.
**Recover run** wakes the same saved operation. Inspect unexpected branch
changes before intervening. The controller checks the complete set of heads
again before marking a unit merged or starting dependent work.

Losing the starter's project write access or original membership generation
fails the run. Rejoining cannot restore that authority. The controller keeps
prepared commits and confirmed updates for inspection. An authorized user
can cancel or restart an executed stage with their own connected account.

Cancellation at a closed worker boundary preserves published branches.
Rewind forks a new run branch from the retained verified commits or the
original source pins. It leaves earlier branches and receipts intact.
Upgrade the controller, API, dashboard and worker together before enabling
the profile. No SQL migration is needed. Existing executions keep their
original dispatch path.

### Hosted GitHub pull requests and cleanup

New GitHub runs pin delivery behavior when scheduled. Workflow success and
the per-run delivery record commit together. Earlier plans keep their behavior,
including on rewind. The private controller uses the existing worker timer
to claim one due repository per tick. It polls again one minute after a pass.
An open review leaves the workflow successful and frees the worker.

**Review in GitHub.** Each changed repository gets a draft
[pull request](https://docs.github.com/en/rest/pulls/pulls) from the run
branch to its captured base. The controller can reuse a matching open PR.
It checks both repository IDs, both branches and the exact published head.
An unchanged tree needs no PR. The dashboard shows links and review states.
Mark a draft ready for review and merge it in GitHub. A closed, unmerged
request blocks cleanup. Reopen the same request in GitHub to continue.
The controller never merges, reopens or retargets a request.

**Recover delivery.** The controller stores a random marker before creation.
Keep the hidden marker in the description so that a lost response can be
reconciled even if someone closes the request immediately. After recording
a PR number, the controller follows that exact request. Ambiguous ownership,
a changed head or target, or a failed provider check prevents cleanup.
Review the branch and request in GitHub. The controller retries from the
saved record and rechecks the starter's access before mutations.
An active delivery lease temporarily prevents rewind. A rewind stops
reconciliation of the previous run and preserves its PR history.

**Verify and clean up.** Cleanup waits for every changed repository.
GitHub must confirm the merge and the original head or GitHub's merge
result must be [reachable on the captured base](https://docs.github.com/en/rest/commits/commits#compare-two-commits).
This covers merge commits, squash and rebase. The controller checks again
before cleanup and considers only the run branch and recorded unit branches.
A moved, protected or default branch, an open PR using the branch, or
unverified ancestry keeps the repository's branches in place. An unchanged
tree with unique commits also keeps its branches. Missing refs are safe
to retry. GitHub checks the expected commit of every remaining branch
in one [conditional update](https://docs.github.com/en/graphql/reference/git#updaterefs)
per repository. The dashboard distinguishes retained branches from a
failed cleanup that will retry.

**Upgrade.** Grant the installed App Pull requests read/write alongside
Contents read/write. Keep Git and PR writes on the private controller.
Reapply `infra/azure/intent-drain.sql` in a drained maintenance window
before enabling the updated API and controller. The view counts active
delivery leases as jobs and excludes idle reviews. The existing record
schema and Durable orchestration history stay compatible. Keep the same
controller route, platform binding and repository bindings available for
outstanding requests.

### Hosted GitHub Issues

**Opt in by repository.** The default GitHub profile has no tracker access.
For selected entries in `INTENT_GITHUB_REPOSITORIES`, add a positive numeric
`issueReaderInstallationId` alongside the existing controller `installationId`.
Use the same project and repository bindings on both hosts. The repository
must also belong to the space. Review who can see the issue before enabling
this feature. Comments include the dashboard link, branch names and PR links
for all changed repositories, including other repositories in the space.

- Install a separate read-only GitHub App on the selected repositories.
  Give it [Issues read access](https://docs.github.com/en/rest/issues/issues#list-repository-issues).
  Set `INTENT_GITHUB_READER_APP_ID` and `INTENT_GITHUB_READER_KEY_ID` on the
  dashboard API. The second setting is a versioned Key Vault RSA key URI.
  Grant the API identity signing access only to the reader key for GitHub.
  It needs HTTPS access to `api.github.com`. Use the API's exact HTTPS
  `APPLICATION_ORIGIN` for links back to the intent.
- Grant the private controller's existing GitHub App Issues read/write
  on the approved repositories for [comments](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment)
  and [closure](https://docs.github.com/en/rest/issues/issues#update-an-issue).
  Keep its signing key private to the controller. Each issue operation
  requests an installation token restricted to Issues on one repository.
  Worker sessions need no new permissions.

**Import.** A space member with write access can use **Start from an issue**
on a new intent to select an open issue. The existing picker imports the title,
description and available discussion into an editable draft. Review the text
before starting.
The API verifies the issue, rejects PRs and saves its GitHub node identity
separately from the public source link. Changing or clearing a draft source
requires the current draft revision. A changed binding prevents startup
until the source is configured again. Existing runs keep their saved plans.

**Issue attachments.** Selecting an issue starts file import from its body
and comments. The API verifies the source again for each download. It skips
external links and limits legacy upload paths to the bound repository.
Discovery stops with an error above 500 comments, 8 MiB of comment responses
or 200 candidate files. Retry failed imports from the draft. Repeated imports
skip files already attached from that issue. Changing the source keeps
existing files. Review and remove unwanted files before starting.

Imported files share [hosted attachment limits and storage](#hosted-intent-and-gate-attachments)
with manual uploads and files attached to answers.

Allow the dashboard API outbound HTTPS to `github.com`,
`user-images.githubusercontent.com`, `private-user-images.githubusercontent.com`
and `github-production-user-asset-6210df.s3.amazonaws.com` in addition to
`api.github.com`. The API never forwards credentials on redirects. No new
worker permissions, worker egress or database migration are needed. Drain
active work and roll out the dashboard, API, gateway, controller and worker
together before using the new file operations.

**Synchronization.** The controller posts a delivery comment once every
changed repository has a confirmed PR. No-change runs leave the issue alone.
An unmerged or closed PR keeps the issue open. After all merges, the controller
rechecks each target before posting the merge confirmation and before closing
the issue. It checks the original issue identity and the starter's access
before writing. A rewind leaves earlier comments in place. Each run has
its own markers. Keep the hidden comments intact for recovery.

The controller checks up to 500 discussion entries before retrying a comment.
An incomplete scan prevents another post. A lost close response is reconciled
by reading the issue state. Authorization or missing-resource responses can
stop synchronization immediately. Other failures retry after a new delivery
check, up to ten failed attempts per step. The dashboard shows retry or
blocked status and the activity history records the outcome. A blocked issue
update preserves workflow success and allows verified branch cleanup.
Check the issue, App permissions and bindings before reconciling a blocked
update manually. No separate webhook, SQL migration or timer is required.

### Durable Functions intent orchestration

The opt-in `intent-run-v1` host in `lambda/azure-api` runs sequential and parallel
platform intents. The dashboard submits work through the PostgreSQL outbox.
Only the private controller owns dispatch.

**Schedule a pinned run.** Trusted code passes either `intentWorker` or
a custom `dispatchIntent` and a dedicated `taskHub` with `name` and storage
`account` to `registerIntentController`.
Keep it separate from the Quorum host and its drain checks. The controller
uses `intentRoute(taskHub)` from `intent-client.js` for the route. The
private `controllerActivities.intentWorkflow` operations take the same
scope throughout a run, with `projectId`, `intentId`, `orchestratorRunId`
and `route`. The execution ID must equal the intent ID.

- `schedule(scope)` requires an existing `CREATED` execution with the
  captured run ID, pinned workflow version, runtime settings and release
  or block pins. It uses the shared execution planner and the saved scope,
  grid, settings and skips. It refuses invalid plans, native execution,
  direct rewinds and unsupported unit plans before dispatch. Use the
  separate rewind transaction for an existing run.
- An execution lock protects the snapshot check. The ordered plan and
  cursor in `INTENT#<run>` commit with one `intent-start` outbox entry.
  Scheduling the same run again leaves its original plan in place.
  Upgrade outbox readers and controllers together before scheduling intents.
  Older readers lack route filtering. All PostgreSQL hosts now require
  migration 021 even when intent dispatch is disabled.
- `intent-signals` polls every 15 seconds. It claims only signals for the
  bound platform, project, run and route. Only a start can create a Durable
  instance. The client checks its name, instance ID and exact input before
  sending an opaque wake. PostgreSQL supplies every decision.

**Dispatch and return.** The activity claims the stage callback before
calling `dispatchIntent`. The dispatcher receives the scope, planned stage,
ownership, validation round, optional `resumeHumanTaskId` and an
`idempotencyKey`. Return `{ accepted: true }` only after accepting
responsibility for that key. A retried call must reconcile the same job.
Check ownership before starting work. The built-in dispatcher commits its
job and the dispatch acknowledgement under the execution lock.

The worker writes its stage state using the existing signed grant. The
custom dispatcher separately calls `completeStage(scope, result)` with
`stageInstanceId`, `stageCallbackId` and the observed `state`, plus any
`reviewVerdict`, `ensembleEvidence` or `changedInputs`. The state must match
the stored `SUCCEEDED`, `FAILED` or `WAITING_FOR_HUMAN` row. One transaction
closes further worker writes, saves the result and queues a wake. Exact
duplicates are safe. A conflicting result or replaced callback cannot
advance the plan.

A parked question resumes with the saved conversation and a fresh
callback. A requested revision keeps the attempt and increments the
validation round. Required reviews use the existing approval, override
and learning activities. Stages without a review still check their pinned
preconditions. Missing sensor evidence on a closed callback fails the run.

**Replay and cancellation.** Keep `intent-step-v1`, `intent-changed-v1`
and the scheduling order stable. The orchestration records scope and
progress only. The activity retries up to five attempts at 30-second
intervals. A wait races an event against a five-minute reconciliation
timer. After a timer or 32 steps the host continues with fresh history and
reads the saved cursor again. Losing a wake across that boundary cannot
lose a committed answer. An exhausted activity retry or a dispatched job
without a completion requires investigation against the saved callback
and dispatch key. An elapsed timer never authorizes a second job.

`status(scope)` reads the execution lifecycle or reports `SUPERSEDED`.
`cancel(scope)` preserves answered tasks, retires unanswered gates and
queues a wake with the `CANCELLED` transition. This fences worker writes.
The built-in dispatcher retires the grant and requests session shutdown
on its next reconciliation.

### Isolated intent workers

**Upgrade and routing.** Migration `021-intent-jobs.sql` adds a partial
index for live `INTENT_JOB#` records. Apply the reviewed migration in
coordination with all PostgreSQL hosts. Startup checks the exact schema
history. Keep earlier in-flight executions with their original dispatcher.
There is no conversion from an existing callback to a managed job.

For a dedicated intent host, pass `intentWorker` to `registerIntentController`.
Supply a dedicated HTTPS `poolOrigin`, an explicit controller `credential`,
a versioned Key Vault P-256 `keyId`, the fixed HTTPS `engineEndpoint`,
`mcpEndpoint`, one of `modelEndpoint` (Codex) or `copilotEndpoint` (Copilot),
and an immutable `runtimeVersion`.
The controller pins these routes, key version, runtime, task hub and
platform binding at first acceptance. A different profile cannot claim its
work. Keep the original profile through parked gates and cleanup. Never
share this pool or task hub with Quorum.

**Run and reconcile.** Every ten seconds the `intent-workers` timer claims
up to four due jobs with 90-second leases. Each callback reserves one
session, grant and Blob ID. Among runtime roles, only the controller obtains
pool credentials. It checks the worker challenge, signs the operation and
exact body, then rechecks ownership and commits the send decision
immediately before POST.
A lost response permits only signed polling of that session. Even a crash
between committing the decision and sending the request cannot authorize
a second start. The job fails closed on a rejected proof or after one hour.
Cleanup retries grant retirement and session stop independently of stage
advancement. The timer must remain active until cleanup finishes.

The drain verifier can also operate sessions during
[worker qualification](#worker-isolation-and-restricted-egress-qualification).
It has no signing rights.

**Worker contract.** `createIntentWorker` in `lambda/agentcore/intent-worker.js`
accepts the matching endpoints and runtime version, a pinned P-256 public
`verificationKey` and provider-specific configuration. For Codex, supply
a trusted `prepareRuntime` callback. The callback
receives the scoped stage grant, payload, private paths and abort signal.
It must redeem a fresh user-bound model gateway `token` for the pinned
binding, with `expiresAt` in epoch milliseconds within the grant lifetime.
An optional `dispose` releases resources. List any additional sensitive
values in `secrets` for checkpoint rejection. The runner uses the existing
remote store, catalog, graph and stage command. Configure
`RUNTIME_MCP_CREDENTIALS=gateway_only` in the worker. The pool must strip
management credentials and deny worker identity and unrestricted egress.

**Restore and verify.** Use full checkouts. A Codex resume requires the
matching validated rollout. Copilot uses the conversation store described
below. A different stage receives only the workspace. The versioned JSON
manifest is limited to 16 MiB including base64 encoding and 10,000 entries.
Regular files, executable bits, directories and a restricted set of Git
metadata are supported. The hosted GitHub profile uses file snapshots.
For earlier Git checkpoints, remotes are rebuilt from pinned repositories.
Runtime directories, hooks, local Git configuration and credential homes
are excluded. Links, unsafe paths, unsupported metadata, recognized
credential material and unrelated conversation files fail closed.

The controller pins the digest and size of the result and checkpoint
before an immutable upload. A retry can recover that exact upload after
worker loss. It verifies the scoped Blob version and content before closing
the callback and again before starting a replacement session. Only the
reference, validation evidence and routing metadata enter PostgreSQL.
A plain completion cannot bypass a managed checkpoint. Loss of the worker
before upload can leave no recoverable result. Never manually reset a sent
job to queued.

The local tests use PostgreSQL, Azurite, a loopback worker and a simulated
pool. The API keeps startup disabled by default. The hosted profile below
uses a dedicated pool and private Functions sites, with optional Terraform
provisioning for both.

### Hosted intent packages and private endpoints

The hosted profile runs governed Copilot stages. It defaults off. Build its
artifacts separately from the public API and Quorum release.

1. Run `node scripts/package-intent-worker.mjs` to generate
   `lambda/agentcore/.build/intent-worker`. Use only that context for the
   Linux AMD64 image. The generated `runtime-version` hashes the Dockerfile,
   bundles, prompts, CLI manifests, document helper and hashed Python lock.
   Set `INTENT_RUNTIME_VERSION` on the controller to that lowercase SHA-256
   value. Pin the finished image separately by its OCI digest.
   The runtime version checks compatibility and cannot
   attest to the running image. The image installs Python 3.13 and the
   locked binary wheels at build time. Publish the gateway and worker as
   one release. If either side lacks extraction support, the tool keeps
   the earlier workspace-only response for documents. No data migration
   is required.
2. Run `node scripts/package-azure-functions.mjs --intent` for three independent
   Functions ZIPs and `sha256.json` under `lambda/dist/intent`. Each ZIP loads
   its own entry point. Give each site its own managed identity and host storage.
   Keep public access disabled, HTTPS required and request bodies and authorization
   headers out of telemetry. The controller registers only Durable functions
   and timers. The gateway and broker authenticate each POST inside the handler.
3. [Provision private intent sites](#managed-intent-functions-and-task-hub)
   or use existing private apps named `<name>-intent-gateway` and
   `<name>-intent-broker` in the platform resource group. Supply their
   generated default hostnames as `gateway` and `broker` in the Terraform
   input `intent_private_endpoints`. The plan adds two
   site endpoints and shares the Functions private DNS zone with Quorum.
   The endpoint checks require approval and matching private A records.
   Use `intent_endpoint_settings` for `INTENT_GATEWAY_ORIGIN` and
   `INTENT_BROKER_ORIGIN` on the hosts and worker. Use the HTTPS site origins
   for TLS. The worker accepts only RFC 1918 IPv4 destinations on these
   connections. Verify private DNS from the session network. The
   [intent release](#private-intent-pool-and-release) adds the pool and a
   separate controller endpoint. All sites stay stopped during provisioning.

**Worker.** Configure the two origins and `INTENT_SESSION_PUBLIC_KEY`
(base64 DER SubjectPublicKeyInfo for the pinned P-256 key). The image sets
`RUNTIME_MCP_CREDENTIALS=gateway_only`. Keep identity endpoints, management
credentials, signing keys, user tokens and provider overrides out of the
container. It runs as the Node user on port 8080 with `GET /health`.
Use a writable private `/tmp` for each single-use session.

**Host settings.** Keep all three roles disabled during publication. At
activation, enable only the matching flag on each dedicated site.
Use the same platform binding and versioned `INTENT_SESSION_SIGNING_KEY_ID`.
Set `PLATFORM_PROVIDER=azure`, `AZURE_WORKFLOW_VERSION`, `AZURE_RUNTIME_PROFILE`
and each site's passwordless `AZURE_POSTGRES_URL`. Provide all three distinct
`AZURE_INTENT_CONTROLLER_CLIENT_ID`, `AZURE_INTENT_GATEWAY_CLIENT_ID` and
`AZURE_INTENT_BROKER_CLIENT_ID` values along with `AZURE_CONTROL_CLIENT_ID`
and `AZURE_BROKER_CLIENT_ID` for separation checks. Each app uses only its
own identity. The gateway and broker check `WEBSITE_DEFAULT_HOSTNAME` against
their respective origins. The controller and gateway use `AZURE_BLOB_ENDPOINT`
for the artifacts container and the platform's `ENTRA_TENANT_ID` and
`ENTRA_BUSINESS_ROLE_MAPPINGS` when inherited business roles are configured.

- `azure-intent-controller` uses `AZURE_INTENT_CONTROLLER_ENABLED=true`,
  `INTENT_SESSION_POOL_ORIGIN` and the runtime version. Assign session execution,
  signing, checkpoint and task hub access to this identity. Configure
  `AzureFunctionsJobHost__extensions__durableTask__hubName` and
  `AzureFunctionsJobHost__extensions__durableTask__storageProvider__connectionName=IntentStorage`.
  Set `IntentStorage__credential=managedidentity` and `IntentStorage__clientId`
  to the controller client ID. Use `IntentStorage__blobServiceUri`,
  `IntentStorage__queueServiceUri` and `IntentStorage__tableServiceUri` from
  one dedicated storage account. Hub or profile changes require draining
  the prior route first.
- `azure-intent-gateway` uses `AZURE_INTENT_GATEWAY_ENABLED=true` and
  `COPILOT_OAUTH_CLIENT_ID`. Give it public key read access, scoped SQL access
  and access to the pinned library. It serves `POST /api/intent/engine`
  and `POST /api/intent/mcp`. Engine requests check the current sent job,
  callback, policy, starter authority and retirement. Before redemption only
  stage and execution reads are available. A parked job can finish recording
  the same turn while its lease is live.
- `azure-intent-broker` uses `AZURE_INTENT_BROKER_ENABLED=true` and the
  separate token vault settings below. Keep its token access off both
  other identities. Existing standalone broker installations can continue
  using their original settings until the two origins are configured.

### Managed intent Functions and task hub

For a new installation, the optional `intent_host` input in `infra/azure`
creates three private Flex Consumption sites. Each gets a Linux FC1 plan, a
user-assigned identity, a delegated subnet, private host storage and its
own deployment container. The sites run Node 22 with HTTPS required,
public access and basic publishing authentication disabled. Terraform
keeps the sites stopped and their role flags set to `false`.

**Existing sites.** Leave `intent_host` unset to retain externally managed
sites, storage, identities and the existing release binding. Enabling it
declares new resources with fixed names. It does not import existing sites
or migrate a running hub. Review ownership and retention before any change.

**First pass.** Configure only the host input for the new sites. Omit
`intent_private_endpoints`, `intent_pool` and `intent_applications` until Azure
returns the default hostnames. The image publisher can be configured
independently. For example, a deployment with a primary `10.240.0.0/20` VNet
could reserve the following additional range after checking connected networks.

```hcl
intent_host = {
  integration_address_space = "10.241.0.0/24"
  max_instances             = 8
  partition_count           = 4
}
```

The added private /24 keeps the original subnets in place. Three /26
[integration subnets](https://learn.microsoft.com/en-us/azure/azure-functions/functions-networking-options)
isolate the controller, gateway and broker. The instance limit
applies to each site. The hub supports 1–16 partitions and defaults to
four. Retain `intent_host_bootstrap` for the next pass. Its values contain
only hostnames and the hub account name. Use the names and object IDs in
`intent_database_principals` for PostgreSQL Entra provisioning and
scoped grants. The [bootstrap command](#hosted-database-bootstrap-and-methodology-seeding)
can map these identities from its own named output. Terraform does not run
migrations or grant SQL access.

**Second pass.** Retain `intent_host`. Set `intent_private_endpoints` from
the matching bootstrap field. Use the returned `controller_hostname` and
`storage_account` in `intent_applications`. Supply the rest of the
[release inputs](#private-intent-pool-and-release), including the approved
pool, in this same pass. The site and SCM private records must resolve to
the [approved endpoint IP](https://learn.microsoft.com/en-us/azure/app-service/overview-private-endpoint#kuduscm-endpoint)
for each managed site. The release binding and
the sites use the same settings. Publication rechecks each site's plan,
subnet, identity and package container before sending ZIPs.

The distinct `<name>ijobs` account provides private Blob, Queue and Table
endpoints for `IntentStorage`. Only the controller receives contributor
[roles on those services](https://learn.microsoft.com/en-us/azure/azure-functions/durable/durable-functions-configure-managed-identity).
The Durable extension initializes hub data when
the controller first runs. Changing a hub or its partitioning requires a
coordinated migration. Preserve the original route and storage until
running and parked work has been resolved. Terraform protects the managed
storage accounts against destruction.

The controller can write checkpoints in the artifacts container and the
gateway can read the pinned library. Only the intent broker receives user
token read access among the three hosts. It shares the private token vault
with Quorum when both are present. The separate consent broker remains
responsible for writing tokens. An intent-only installation still needs
consent integration before live use. With restricted worker egress enabled,
the Functions subnets receive separate HTTPS rules for Entra discovery
and the extension bundle CDN. They receive no worker Copilot rule.

### Private intent pool and release

The **Intent Release** workflow prepares one immutable candidate. Publication
requires two independently protected manual stages. Use the
[Intent Release variables reference](intent-release-variables.md) to configure
the repository switches, protected environments and approvals for each stage.
Separate protected stages [manage hosted releases](#hosted-intent-drain-activation-and-rollback).
The Terraform inputs default off. A stopped
host alone does not prove that its durable work has drained. Before replacing a
pool, key, route or runtime, finish or explicitly retire all running and parked
work and verify session cleanup. Keep the original profile available until then.

1. **Prepare.** A push that changes `lambda/shared/platform/intent-npm-approval.json`
   on the default branch prepares a candidate automatically. For other changes
   or a fresh candidate, select `prepare` manually on that branch. This job
   has no publication identity. It verifies the catalog and tests the standalone
   worker before running `npm run package:intent-release -- <new-directory>`.
   Packaging compiles and imports every selected library in the isolated guest,
   builds the Linux AMD64 OCI layout and scans it with the pinned Trivy OS
   vulnerability gate. Review `release.json`, `npm-approval.json`, both SHA-256
   digests, the Git revision, worker digest, runtime version and three ZIP hashes.
   Retain the artifact and receipt independently before the seven-day workflow
   retention expires.
2. **Publish the image.** The foundation can supply `intent_worker_publication`
   before any sites or pool exist. Set `intent_publication = true` and supply
   the existing `quorum_worker_publisher` principal. This reuses the single
   registry-wide image publisher. Keep it separate from all runtime and
   deployment identities. Run `worker` with the prepare run ID. This checks
   the private registry, uploads a missing `intent-worker` digest without a
   tag and reads the approved manifest back.
3. **Provision the private route.** For [managed hosts](#managed-intent-functions-and-task-hub),
   complete the first pass and combine steps 3 and 4 in the second pass.
   For external hosts supply the two `intent_private_endpoints` hostnames
   and provide three user-assigned identities named `<name>-intent-<role>`
   in the platform resource group. Pass the approved
   `worker_digest` and `runtime_version` together in `intent_pool`, plus
   `max_sessions` and optional `copilot_egress`. The last eighth of the primary VNet range
   hosts a dedicated internal Container Apps environment with private DNS,
   zero ready sessions and a 600-second cooldown. The registry pull identity
   has lifecycle `None`. Among runtime roles, only the controller gets session execution and
   cryptographic use of the dedicated key. Peers get key read access.
4. **Bind the stopped hosts.** Supply `intent_applications` with
   `controller_hostname`, `hub_name`, `storage_account`, `workflow_version`,
   `runtime_profile` and `oauth_client_id`. This adds the controller private
   endpoint, the private versioned `intent-releases` container and a
   deployer grant for reading and writing journal blobs. Terraform configures
   managed sites directly. For external hosts apply the corresponding
   `intent_deployment.settings` entries, including disabled role flags, and
   provide private networking, host and hub storage, per-site identities,
   artifact permissions and the token vault. Both paths require SQL grants.
5. **Publish ZIPs.** Select `applications` with the same prepare run ID.
   The deployer needs registry read, pool and site inspection, app settings
   read, private SCM publication and operation status access. It verifies
   the existing image, live pool, stopped sites and pinned settings before
   uploading the broker, gateway and controller in order. Save the receipt.
   A repeat of the same approved attempt checks all recorded operations,
   skips successes and can retry a confirmed failed tail. A missing operation
   ID, conflicting source, configuration drift or changed history halts the
   release. Reconcile ambiguous submissions independently before any further
   publication. For managed maintenance, install the admission guard and
   configure the verifier before publishing.

**Reviewing npm changes.** Projects can select a subset of the approved
catalog. Propose changes to the package set in the platform repository.

1. Pin each requested library and every transitive dependency to an exact
   version in `lambda/agentcore/checks/package.json`. List each under
   `intentLibraries` with `{}` for a root ESM entry and matching `.d.ts`,
   or `{"include":"v4"}` to also bundle JavaScript and declarations under
   one directory. Keep TypeScript separate as the compiler. The guest
   supports flat, unscoped packages. Libraries with install hooks, command
   binaries, optional dependencies, bundled packages or peers are unsupported.
2. Update the root npm lock with scripts disabled and run `npm ci --ignore-scripts`
   in a clean checkout. Run `npm run intent:npm -- propose` to inspect the
   graph, npm integrity values, licenses and content digests offline. Review
   the selected code, types and licenses. The proposal reads files as data.
3. Run `npm run intent:npm -- record <reviewed-sha256>` and then
   `npm run intent:npm -- verify`. Recording recomputes the proposal and
   refuses a stale digest. Submit the workspace, lock, catalog and relevant
   tests for review together. Recording only updates the Git working tree.

**Workflow controls.** Follow the [protected environment checklist](intent-release-variables.md#protected-environment-variables).
Both publication stages verify the approved release and npm catalog against
the candidate. The catalog must also match the current checkout and the
worker image label before the workflow requests Azure credentials.

**Outbound traffic.** The default `disabled` profile blocks worker egress,
including the private calls needed for execution. For governed Copilot choose
one of the [restricted plans](#restricted-quorum-egress). The two pools can
share a billable firewall. Each subnet gets its own Copilot and infrastructure
allowlist. The intent security group permits same-subnet traffic and private
HTTPS to the registry, gateway and broker. It denies metadata, the controller
and other private services. Qualify DNS, routing, isolation, token redemption,
provider traffic and denied destinations in a disposable session before
activation. The release checks the pool's egress switch. Live firewall
behavior requires a separate network check.

### Hosted intent drain, activation and rollback

The manually dispatched **Intent Release** workflow can manage a dedicated
[managed host](#managed-intent-functions-and-task-hub). All stages run the
current default-branch tooling. Lifecycle stages can select an earlier
successful prepare run from the same workflow, repository and branch. Supply
only the stage and prepare run ID at dispatch. Keep release data and approvals
in protected environments. The workflow never applies Terraform.

**Provisioning and upgrade prerequisites**

1. Use the managed binding pass to set `intent_drain_verifier` to a separate
   Entra service principal's `client_id` and `object_id`. Preserve the new
   `intent_deployment` and `intent_drain` outputs. Terraform creates and
   protects the [Durable storage](https://learn.microsoft.com/en-us/azure/azure-functions/durable/durable-functions-azure-storage-provider)
   Instances table, work-item queue and one control queue per partition
   before initial activation. For an existing hub verify the entire inventory
   and import owned resources first. Never replace missing history or queues
   with empty resources to pass verification.
2. In a drained maintenance window, after the ordinary schema migrations,
   install `infra/azure/intent-drain.sql` on the dedicated database through
   the hosted bootstrap or directly as schema owner. This optional install is separate from ZIP migrations. It starts
   closed and preserves admission on repeat installation. Map the verifier
   principal to the exact `intent_drain.database_user` with database connect,
   schema usage, SELECT on `aidlc_schema`, `intent_admission` and
   `intent_drain_status`, and UPDATE on only `intent_admission.active_sha256`
   and `intent_admission.initialized`. Keep application table access and
   trigger ownership away from this role. The opt-in dashboard API needs
   SELECT on the active hash as described in [hosted startup](#creating-and-starting-hosted-intents).
   Workers need no admission privileges. The guard covers all new runs in this database.
3. Give the private runner connectivity to PostgreSQL, hub storage and both
   pools in addition to the publication endpoints. Terraform grants the
   verifier table read, queue service Reader and Session Executor on retained
   pools. The last role can also execute sessions. Restrict federation for
   both the verifier and the deployer to their protected jobs. Use one
   exclusive deployment path. Recorded successful OneDeploy operations
   cannot rule out a later out-of-band upload. The deployer also needs site
   start/stop, function inventory and app settings read/write. The workflow
   rejects unmanaged settings before replacing a site's settings map.
4. [Select the stage and target](intent-release-variables.md#select-a-stage-and-target)
   and configure the [additional variables](intent-release-variables.md#additional-variables-by-stage)
   for the drain verifier, source release and journal anchor. Keep the current
   and predecessor candidates available for the recovery window. Only drain
   can proceed after artifact expiry, using the prepare run metadata, protected
   binding and anchored journal.

The verifier holds a PostgreSQL advisory lock across the operation.
New starts during the lock or while admission is closed receive
`INTENT_DRAINING` (503). Existing runs can advance and deliver signals.
Checks cover nonterminal runs including parked questions, undelivered
signals and unfinished worker jobs before and after inspecting all instance
pages, queue inventory and depths, and source and target sessions. Unknown
status, incomplete evidence or outstanding work blocks the change. Queue
depths are approximate. Keep other producers and administrative writers out
of the maintenance window.

- **Check and activate.** `readiness` verifies an idle current release
  without changing persistent admission or site state. `activate` verifies
  the release again, starts broker, gateway and controller in order and
  checks [registered functions](https://learn.microsoft.com/en-us/rest/api/appservice/web-apps/list-functions?view=rest-appservice-2025-05-01)
  before admitting new work. A failed start attempts shutdown while admission
  is closed. Retry the same approval after an interrupted transition.
- **Drain and upgrade.** `drain` closes admission persistently. Busy hosts
  stay running for cleanup. Resolve outstanding work and repeat the stage.
  Once idle, it stops and disables controller, gateway and broker in order.
  Drain before applying any Terraform changes to active sites. Terraform
  declares a stopped baseline. Keep `intent_pool.worker_digest` stable,
  add each new digest to `intent_pool.additional_workers` with its
  `runtime_version` and `max_sessions`, and select `active_worker_digest`.
  For a worker change supply the former deployment binding as
  `INTENT_SOURCE_BINDING` in `applications`. Keep the hub, database, key,
  peer routes and egress policy fixed. Repeat drain checks before each upload.
- **Rollback.** The stage drains both pools and stops the hosts, switches
  the stopped controller to the retained pool and runtime, and uploads
  the verified predecessor ZIPs. For a partial forward deployment use
  the pending release as source and the last completed one as destination.
  Repeating the same approval verifies recorded IDs and skips successful
  uploads. An unknown operation ID requires independent reconciliation.
  Save the new journal anchor, align Terraform's selected worker with the
  restored binding while stopped, then use a separate `activate` approval.

### Governed Copilot intent stages

**Pin the starter and provider.** On a new hosted execution, set
`agentCli` to `copilot`, `cliModels.copilot` to one explicit model and
`startedBy` to the application user who owns the consent. Trusted creation
code supplies the corresponding public `credentialBinding` from
`connectedCopilotBinding`. Scheduling checks current write access and
captures the membership generation, binding and model. An answer from
another reviewer never changes the account. Reauthorization can rotate
the same account's token. Removal and rejoining, disconnecting or changing
the account or OAuth client invalidate the captured authority.

**Separate the hosts.** Supply the same fixed HTTPS `copilotEndpoint`
ending in `/api/intent/copilot` to the dispatcher and worker. Omit
`modelEndpoint` and `prepareRuntime` for this profile. Supply an absolute
`copilotCommand` for the reviewed native CLI in the isolated worker.
Keep `engineEndpoint` and `mcpEndpoint` private. Use a dedicated worker
profile and retain each previous profile until its runs and cleanup finish.

- Build the private Functions package locally with
  `node scripts/package-azure-functions.mjs --intent-broker`. The
  `azure-intent-broker` ZIP is separate from the three Quorum packages.
  Registration defaults off. The only route is `POST /api/intent/copilot`.
  Exclude it from browser routing, public ingress and request/response logging.
- The opt-in host reads `AZURE_INTENT_BROKER_ENABLED=true`,
  `AZURE_INTENT_BROKER_CLIENT_ID`, `AZURE_CONTROL_CLIENT_ID`,
  `AZURE_BROKER_CLIENT_ID`, `INTENT_SESSION_SIGNING_KEY_ID`,
  `COPILOT_OAUTH_CLIENT_ID`, `AZURE_COPILOT_TOKEN_VAULT_URL` and
  `AZURE_KEY_VAULT_URL`. Set `PLATFORM_PROVIDER=azure`, `AZURE_POSTGRES_URL`,
  `AZURE_WORKFLOW_VERSION` and `AZURE_RUNTIME_PROFILE` to match the execution
  binding. Give the distinct broker identity access to verify the pinned
  public key, read the user-token vault and check and consume SQL jobs.
  Keep the signing key vault and consent vault separate from user tokens.
  The consent service must use the same user-token vault.
- Serve `createIntentMcpHttp` from `lambda/shared/platform/intent-mcp-http.js`
  at the private `mcpEndpoint`. Inject the PostgreSQL pool, platform binding,
  execution and knowledge repositories, OAuth client ID and pinned
  `publicKeyFor`. This handler needs no Key Vault secrets. The trusted
  proxy serves stdio locally and forwards individual tool calls over HTTPS.
  The separate engine-data handler serves the existing stage, catalog and
  graph operations. The public API registers neither private handler.

**Redeem once.** The controller signs an independent random claim into
the start body and stores its SHA-256 digest in the job. The worker posts
only the stage grant and claim. The broker checks the active callback,
job, policy, account, access generation and retirement records before
and after reading the versioned token. The second check consumes the
claim under lock. The job retains a redemption timestamp and lease
deadline. A lost response fails that worker without retrying redemption.
The CLI receives the GitHub user token only in its private process environment.
The nonrenewing lease lasts at most five minutes and cannot extend the stage
or connection deadline. This bounds local use. Upstream token validity is
controlled by GitHub.

**Tool and recovery limits.** The gateway intersects the stage role and
policy with `ask_question`, `send_output` and `create_artifact`. Each call
requires a live redeemed job and matching session, model and grant. A
question parks immediately. Artifact writes use canonical Markdown with
stage ownership and provenance. Extra properties, explicit links, direct
MCP servers and built-in shell, file and URL tools stay disabled.

During code generation, the author who owns the stage checkpoint can use
`list_workspace`, `read_workspace_file`, `write_workspace_file` and
`delete_workspace_file` on the pinned checkout. The proxy sends each operation
name to the gateway for authorization and performs it locally. Specify paths
relative to the repository. With several repositories, list without arguments to discover
the available `repo` values, then specify one on each call. Directory pages
contain up to 100 entries. Reads and full-file writes support UTF-8 text up to
256 KiB per file. Deletion removes one regular file. Links, credential files,
engine directories and GitHub workflow paths remain off limits. Only the
controller can publish changes.

If the pinned stage requires plan approval, the author must call
`request_plan_approval`. Reading is available before approval. Writes,
deletions and previews require the latest human approval to have been consumed and its
receipt to match the current stage attempt and revision. This checkpoint
does not replace final review or sensor checks.

For checked projects, `run_workspace_checks` previews the in-progress
checkout. Its only argument is `repo`, required for multiple repositories.
Up to five previews run one at a time per proxy session. They return only
status and passing test count. The controller always obtains its own evidence
from the sealed checkpoint.

For jobs with pinned files, authors also get `read_attachment`
through the private gateway. It takes a manifest ID and optional offset.
It returns untrusted text in pages of up to 8,000 UTF-16 code units.
Pass `nextOffset` as `offset` until it is null. HTML and SVG stay text.
PNG, JPEG and WebP images up to 1 MiB can be viewed directly. Larger images
stay in the workspace. Required gates and sensors still apply.

For PDF, DOCX and XLSX, the trusted proxy requests a private descriptor
with `x-aidlc-markitdown: 1`. The gateway checks the active job and reads
the pinned Blob on every request. The proxy verifies the local file against
the returned ID, type, size and SHA-256. It pipes the bytes to a fixed
converter with a minimal environment and rechecks authorization and the
descriptor after conversion. Only the paged Markdown reaches the model.
The proxy caches one result in memory and still checks access on every page.

Read documents one at a time. Extraction stops after 15 seconds or 10 CPU
seconds. The worker rejects empty output, output over 1 MiB and text
that matches the credential checks. Office archives may contain up to
1,024 entries and expand to 32 MiB. Conversion errors hide parser details.
The helper uses specific stream converters,
Python I/O guards and process resource limits. Keep worker network isolation
and session boundaries in place.

A resume restores only the matching session's event stream and usage
baseline in a fresh CLI home. The portable conversation is limited to
10 MiB inside the existing 16 MiB checkpoint. It may contain sensitive
prompts and outputs. Protect the checkpoint store accordingly. CLI logs,
credential files and workspace metadata from the old home are excluded.
Each new callback requires a fresh claim and lease.

Run `node --test scripts/test/intent-copilot-offline.mjs` with the pinned
native CLI installed to verify tool selection and cold resume against a
loopback provider. The platform dispatch test uses OpenSSL for a disposable
loopback certificate and exercises the real worker and proxy with a
deterministic substitute executable. These tests do not exercise Azure
routing, managed identity permissions, GitHub entitlement or live inference.

To exercise the real converters locally, use a Python 3.13 virtual environment
with `python -m pip install --only-binary=:all: --require-hashes -r lambda/agentcore/intent-documents.txt`.
Run `python -B lambda/agentcore/test/intent-document.py` for generated
PDF, DOCX and XLSX inputs and refusal cases. The lock refresh command is in
`lambda/agentcore/intent-documents.in`.

### Parallel review

For a stage review inside a lane, pass `laneGate: true`, `unitSlug` and the
planner’s `parallelSection` value as `sectionIndex` to `openEngineGate` alongside `validation`. Repeat
the unit and section on `resumeHumanTask` alongside the captured attempt. The
controller verifies the stage attempt, callback and exact lane at each step.
A sibling's output cannot fill a missing deliverable or invalidate the
reviewed snapshots. Receipts and events identify the lane even when it
produced no documents. The execution-wide wait stays untouched. Loop-back
and the once-per-workflow learning prompt stay outside these lane gates.

The trusted host can open three types of section review with `kind: 'approval'`. Each
one parks the execution. Capture the promoted `unitPlan` and pass the
same `sectionIndex` as the planner. Use the pinned stages for this section as
`sectionStages`. Resume with the same section and, for a solo review, the
same unit.

1. For the walking skeleton, supply `unitSlug` and
   `skeleton: { unitPlan, sectionStages, revision }`. The selected unit must be
   the plan's dependency-free skeleton and have complete repository integration.
   Its siblings may still be pending. A pinned `skeleton: off` skips this review.
2. For the remaining lanes, supply
   `ladder: { unitPlan, sectionStages, skeletonTaskId }`. Reference the consumed
   skeleton approval unless the ceremony is disabled, in which case omit the ID.
   The reviewer must explicitly choose `gated` or `autonomous`. A raw choice or
   a matching `mode`, `decision` or `choice` is accepted. Free text alone and
   contradictory fields are refused. Consumption rechecks the plan and solo
   review, then writes the mode to the unit plan and execution with one audit
   event. This decision controls parallel batch reviews only. It cannot waive a
   required stage, failure or sensor check.
3. In gated mode, read the updated plan before scheduling the batch review.
   Keep the original wave index. Omit waves with no remaining lanes. The
   controller excludes the already reviewed skeleton from that section's
   revision list while retaining its integration evidence.

For one review per parallel wave, open an `approval` gate with `sectionIndex`
and `batch: { unitPlan, batchIndex, revision }`. Supply the captured promoted
plan and zero-based batch index. Revision defaults to zero. The controller
checks the saved plan, repository integration and current document heads
through that wave. A human or Quorum edit to the reviewed output invalidates
the offer. An edit in another section or a later wave leaves it intact.
A partial merge, missing repository result or changed plan prevents approval.
A previously recorded omission must match the plan. Solo and batch reviews
offer `accept-as-is` after three revisions. This option cannot waive incomplete
integration.

On resume the controller rechecks the evidence and records one decision
event in the transaction that clears the wait. The [hosted scheduler](#hosted-parallel-lanes-and-multi-lane-rewind)
handles retries, checkpoint publication and section advancement.
A batch decision never creates a stage receipt or updates a unit to merged.

### Local gate and Quorum HTTP contracts

The API factory accepts an injected `workflow.signal` listener. Without a
listener or hosted startup profile, the three POST routes below return 501
and create no pending work. The
[Quorum listener](#durable-functions-listener-for-quorum) enables only the two
edit routes. The [intent listener](#durable-functions-intent-orchestration)
accepts the current run's worker questions and sequential validations.
Question responses carry no authority to override or grant autonomy.
The hosted startup profile also accepts gate answers for its route and
commits the wake to the private controller’s outbox. Tests exercise the authenticated routes
under `/projects/{projectId}/intents/{intentId}` with an in-process listener.

- `gates/{humanTaskId}/answer` accepts worker questions, evaluated validations, solo reviews,
  section mode choices and batches.
  It checks current membership, pinned stage permissions and the offered
  choice. Only space owners can override, with a nonempty reason of at most
  300 characters. Optional steering commits with the answer and its signal.
  [Files on answers](#hosted-intent-and-gate-attachments) require the hosted
  startup profile and a compatible run. The separate draft PUT accepts
  [structured answers](#hosted-question-drafts-and-answer-recovery) and
  [review feedback](#hosted-review-feedback).
- `artifacts/{artifactId}/quorum-edit` accepts a change description for a
  current document while the execution is parked or inactive. The request
  captures the logical key, document versions and downstream closure.
  Competing edits and a pending gate resume block a new request.
- `quorum-edits/{editId}/decision` accepts approval or rejection once.
  Approval may narrow the downstream selection. The server checks decision
  rights on the source and each selected document. Unknown IDs grant no rights.

Requests and decisions commit with durable signals. Immediate delivery is
best effort. The host must retry unacknowledged messages through
`deliverWorkflowSignals` and deduplicate message IDs. A Quorum edit gets a
dedicated workflow run, even for a finished intent. Its two signals,
`quorum-edit-requested` and `quorum-edit-decided`, carry only `projectId`,
`intentId`, `editId` and `runId`. Use those captured fields for the trusted
controller activities below. Neither the browser nor the worker can invoke them.

1. Read the saved request with `readQuorumEdit`. Pass the proposed `plan`
   to `recordQuorumPlan`. The shared sanitizer limits the proposal to the
   actual closure and surfaces omitted documents for review.
2. After a decision, read the committed edit again. Only `APPLYING` permits
   `applyQuorumEdit` with `rewrites`, an array of `{ artifactId, content }`
   using logical keys. Include the source and only approved update targets.
   The activity rechecks the reviewer, execution and document versions.
3. An invalid source rewrite leaves the session open for retry or failure.
   The write transaction preserves immutable history, rotates collaboration
   epochs, rebuilds deterministic projections and records the outcome.
   Unselected and failed downstream updates stay stale. Approved verification
   items keep their content. A parked run receives one steering record.
4. For planning or application failure, or a review timeout, call
   `closeQuorumEdit` with the captured `fromState`. A delayed timeout cannot
   cancel an approval. While the edit is active, ordinary edits, gate answers,
   consumption and execution restart are blocked under the execution lock.

### Quorum dispatch and timeout recovery

Use `createQuorumSignalHandler({ activities, oneShot })` from
`lambda/shared/platform/quorum-workflow.js` for the two Quorum signals. Supply
the trusted controller activities and an explicit dispatcher. Other signals
still need their own listener. The handler uses `readQuorumWork` to recheck the requester
or reviewer and the captured document versions before preparing inputs. Plans
use bounded excerpts. Rewrites get complete source and approved update
documents only. Oversized originals are never truncated for rewriting.

The dispatcher receives the captured `scope`, prompt, CLI and effective Quorum
models, a timeout and an `idempotencyKey` per phase, document and attempt. It must
deduplicate that key across restarts. Concurrent deliveries to the same
handler share work. With direct delivery, a thrown error leaves the signal
pending. With Durable Functions, the outbox tracks delivery to the workflow
and the workflow retries failed work through `createQuorumPhaseHandler`.
Return `{ ok: true, text }` on success or `{ ok: false }` for a permanent failure.
An invalid structure gets one corrective retry. A failed source rewrite
closes the edit without publishing changes. Downstream failures leave the
affected documents stale. No model calls run inside a database transaction.

The planning, review and application windows are one hour, 72 hours and four
hours respectively. Each starts at the persisted phase transition. Call
`checkQuorumDeadline` with the four captured signal fields to obtain the
current `deadlineAt` or expire a due phase. Recheck on every timer wake-up.
After a missed timer, `expireDueQuorumEdits({ projectId, limit })` checks up to
100 candidates on the current platform binding, defaulting to 20 across all
projects. The execution lock protects the final check. Late work cannot
publish a plan, approve a change or overwrite documents. Expiry releases
the edit lock and leaves any human gate waiting for its own answer.

### Durable Functions listener for Quorum

`registerPlatformApi({ platform, origin, oneShot })` in
`lambda/azure-api/functions.js` registers the Quorum listener when trusted
host code supplies the dispatcher. With `AZURE_QUORUM_ENABLED` unset or
`false`, the API requires no Durable client binding and schedules no Quorum work.
Tests use simulated model responses, the Node Durable Functions SDK and local
PostgreSQL.

- Immediate delivery and the `quorum-signals` timer use the same outbox leases.
  Every 15 seconds the timer retries eligible messages for the pinned platform
  binding. It skips human gate answers and historical executions. The separate
  `quorum-deadlines` timer checks up to 20 overdue edits every minute, including
  edits whose start was never delivered.
- `quorum-edit-v1` uses a deterministic instance ID derived from the four
  captured identifiers. A retry verifies the instance name and input. An early
  decision can start a missing instance from the committed phase. A decision
  event carries only a message ID. The listener checks for a stopped instance
  after sending an active decision because the SDK also resolves HTTP 410.
  A stopped or suspended instance with active work retains its unacknowledged
  decision for retry. The relay never replaces that instance.
- `quorum-check-v1` reads or expires the current phase. The orchestration races
  `quorum-work-v1` or an external decision event against the saved deadline.
  It cancels unused timers and reads the phase again after each wake. A failed
  work activity waits up to 30 seconds before the next check. The check has
  five attempts. If those fail, the independent sweep can still expire the edit.
- Only trusted activities read document content and invoke the dispatcher.
  The dispatcher must honor `timeoutMs` and replay completed results by key.
  A work invocation allows four minutes for dispatch within the five-minute
  function limit. A later invocation can resume a multi-document rewrite by
  reusing earlier results. Prompts, candidates and raw provider errors stay
  outside orchestration history.

Keep the v1 activity names and scheduling order stable for replay. Worker
grants are unchanged. The [intent listener](#durable-functions-intent-orchestration)
uses a separate task hub.

### Quorum model dispatch and task hub

Hosted execution stays disabled. The following describes the opt-in code
contract. No task hub, application identity or isolated runner is provisioned
by a build.

**Storage and upgrade.** Migration 020 adds `quorum_dispatches`. Review it
before a coordinated database and host upgrade. All PostgreSQL hosts verify
the full migration history at startup. Drain older listeners and active edits
under their original bindings before changing the route. A changed hub, storage
account, model endpoint, application identity, OAuth client or platform binding
cannot adopt an existing edit. Keep the original host available for its timers
and recovery. Historical imports omit the private dispatch table.

**Identity and dispatch.** An execution must select `copilot` and a specific
model in its captured settings. The Quorum tier wins over the flat selection
and fallback tier. Automatic selection and other providers are rejected.
Planning uses the requester’s personal consent. Approval checks and pins the
reviewer’s own consent. Rejection needs no model access. Token rotation for
the same account and binding generation is allowed. A disconnect invalidates
that binding. Each call rechecks the editor, document evidence, phase and
deadline under the execution lock.

The controller reserves a per-document attempt in PostgreSQL and sends the
prompt and single-use claim over HTTPS. No user token crosses this interface.
The private handler verifies the control identity, obtains the user lease
and consumes the claim before invoking the isolated runner. It persists a
bounded result before returning HTTP 204. The controller always reads the
committed receipt, including after a lost response. Unused claims can expire
and be reclaimed. A started attempt with no result at expiry fails closed
to avoid duplicate billing. Phase transitions discard receipts and candidate
content. Prompts and credentials are never stored in the receipt table.

**API host.** The opt-in code path requires `AZURE_QUORUM_ENABLED=true` and
the normal Azure platform settings. Use the Functions
[host overrides](https://learn.microsoft.com/en-us/azure/azure-functions/functions-host-json#override-hostjson-values)
and [identity-based storage settings](https://learn.microsoft.com/en-us/azure/durable-task/durable-functions/durable-functions-azure-storage-provider)
for the same dedicated hub and account.

| Setting                                                                                             | Required value                                                               |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `AzureFunctionsJobHost__extensions__durableTask__hubName`                                           | 3–45 alphanumeric characters, starting with a letter                         |
| `AzureFunctionsJobHost__extensions__durableTask__storageProvider__connectionName`                   | `QuorumStorage`                                                              |
| `QuorumStorage__credential`, `QuorumStorage__clientId`                                              | `managedidentity` and the control identity client ID                         |
| `QuorumStorage__blobServiceUri`, `QuorumStorage__queueServiceUri`, `QuorumStorage__tableServiceUri` | HTTPS endpoints of one Azure public cloud storage account                    |
| `QUORUM_MODEL_ORIGIN`, `QUORUM_MODEL_AUDIENCE`                                                      | Private HTTPS origin and distinct Entra application ID for the model service |
| `COPILOT_OAUTH_CLIENT_ID`                                                                           | The consent broker’s application-owned OAuth client ID                       |

**Private host.** The separate `build:quorum` package under
`lambda/azure-broker/.build-quorum` uses `host.js` as the Functions entry.
It registers nothing when `AZURE_QUORUM_ENABLED` is absent or `false`.
The enabled path requires the session pool, separate control, broker and
model identities, and a dedicated token vault. The host derives its origin
from the [platform default hostname](https://learn.microsoft.com/en-us/azure/app-service/reference-app-settings)
and rejects a conflicting configured origin. The library in `index.js`
continues to export `registerQuorumModelHost` for previously injected
runners. The browser consent package has no model route.

The private app uses `AZURE_QUORUM_CLIENT_ID` to access PostgreSQL,
artifacts, the user-token vault, its own signing key and the pool.
`QUORUM_HUB_NAME` and `QUORUM_STORAGE_ACCOUNT` identify the controller's
route without granting access to its task hub.

Only `POST /api/quorum/invoke` accepts the control identity’s app-only
Entra v2 token for the private audience. Require the
[`idtyp` claim](https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference)
with value `app`, the configured tenant and caller, and the `Quorum.Invoke`
application role. The controller keeps the dispatch key and claim in the
trusted services. Cancellation propagates when the host exposes a disconnect
signal. The lease deadline applies on every host.

### Isolated Copilot runner for Quorum

Hosted execution remains disabled. The private bootstrap can select
`registerQuorumModelHost({ useSessionPool: true })` only with a matching
[custom container session pool](https://learn.microsoft.com/en-us/azure/container-apps/sessions-custom-container).
The API and private host both pin the following settings into the dispatch
route. Existing injected runners omit both settings and preserve their
original route hash. Drain those edits before switching pools or key versions.

- `QUORUM_SESSION_POOL_ORIGIN` is the exact HTTPS management origin
  `https://<pool>.<environment>.<region>.azurecontainerapps.io`. Only the
  private identity needs the
  [session executor role](https://learn.microsoft.com/en-us/azure/container-apps/sessions-usage)
  on that dedicated pool.
- `QUORUM_SESSION_SIGNING_KEY_ID` is a versioned Key Vault P-256 key URL.
  Give the private identity signing access only to this separate key.
  The workflow grant signing key stays with the control identity.
- Only the worker takes `QUORUM_SESSION_PUBLIC_KEY`, the matching public key
  encoded as base64 SPKI DER. It listens on port 8080 with `GET /health`.
  It rejects known managed identity endpoints and ambient Azure or GitHub
  credentials at startup. Keep the worker free of identities, persistent
  volumes, repository mounts and platform secrets.

For each consumed claim the host creates a random session identifier. It
first sends an empty `POST /quorum/challenge`. The worker refuses forwarded
authorization headers. The host signs a proof covering the fresh challenge
and a digest of the exact request body. Only `POST /quorum/run` carries the
user lease, model and prompt. The worker consumes its single opportunity
before reading the body and verifies the proof before parsing. A restarted
worker has a different challenge. The host never retries a turn. It attempts
[session termination](https://learn.microsoft.com/en-us/azure/container-apps/sessions-custom-container#stop-a-session)
even after a lost response, with a separate five-second timeout. Failed
teardown discards the answer. Configure pool expiry as a backstop.

The worker starts the pinned CLI in an empty directory with a fresh home
and passes the prompt over stdin. The CLI receives the user's GitHub token
only in its child environment. Expiry bounds local use of the token,
without revoking it upstream. The worker kills the process group on expiry,
cancellation, overflow or exit and removes the temporary home. It accepts
one complete assistant message with a successful result and process exit.
The prompt limit is 2 MiB, the CLI output limit is 8 MiB and the answer
limit is 256 KiB. Tool events, active MCP servers and provider errors fail
the turn. The credit setting is a soft limit.

**Local checks.** `node scripts/package-quorum-worker.mjs` creates a
Linux x64 build context in `lambda/agentcore/.build/quorum-worker` with
a non-root Dockerfile and the native CLI pinned by the root lockfile.
The command builds no image. Run the package test and the explicit
offline CLI check from the repository root on macOS or glibc Linux.

```bash
node scripts/run-tooling-tests.mjs scripts/test/quorum-worker-package.test.mjs scripts/test/quorum-copilot-offline.mjs
```

The second test uses the installed CLI, an empty login home, offline mode
and a loopback server returning fixed JSON. On the pinned version an empty
[`--available-tools` list](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)
restores the default tools. The worker restricts the list to `ask_user`
and disables that tool independently. Recheck the actual request after CLI
upgrades.

**Qualification still required.** The probe detects some forwarding errors
but cannot establish that pool credentials are inaccessible. Keep hosted
execution disabled until a separately authorized test verifies header
stripping, metadata isolation, restricted Copilot egress, log redaction,
session termination, the Linux image and per-user entitlement.

### Quorum pool and hosted bootstrap

The optional Terraform in `infra/azure/quorum*.tf` describes a private
qualification environment. The inputs `quorum`, `quorum_host`,
`quorum_applications`, `quorum_worker_publisher`, `quorum_drain_verifier` and `quorum_activation`
default to null.
The base foundation creates no Quorum resources. Terraform provisions
configured Function Apps stopped. The controller
and model have `AZURE_QUORUM_ENABLED=false`. Egress defaults to disabled.
Terraform does not publish code or start inference.

**Pool.** The `quorum` input takes an immutable `worker_digest` in
`sha256:<64 lowercase hex digits>` form and a positive integer
`max_sessions`. The private registry repository is `quorum-worker`.
A digest change selects a new pool name and dispatch origin. The pinned
AzureRM provider uses an incremental ARM deployment for
[`Microsoft.App/sessionPools`](https://learn.microsoft.com/en-us/rest/api/resource-manager/containerapps/container-apps-session-pools/create-or-update?view=rest-resource-manager-containerapps-2026-01-01).
The endpoint must match the pool name and the internal environment's DNS
domain. The pool has zero prewarmed instances, a ten-minute idle timeout,
one CPU and 2 GiB per worker. Its registry identity has only pull access
and lifecycle `None`. Application configuration consists of the signing
public key and, for restricted egress, the nonsecret network profile.
The model identity holds the pool executor role
and signing rights on `quorum-sessions`.

**Retain a rollback pool.** Keep the first `quorum.worker_digest` and
`max_sessions` in place. Add each new worker to `quorum.additional_workers`,
a map from immutable image digest to positive session limit. Select a
configured digest with `quorum.active_worker_digest`. Omitting the selector
uses the first pool. The original Terraform addresses stay unchanged.
Both hosts receive the selected origin. The model identity has a scoped
executor grant on each retained pool. Workers share one environment,
egress policy, signing key and pull identity. Account for extra pool
capacity, quotas and cost. Cleanup requires separate review.

**Host.** The additional `quorum_host` input requires a pool, `hub_name`,
`model_audience`, `api_audience`, `api_scope`, `admin_role`,
`oauth_client_id`, `workflow_version`, `runtime_profile` and
`max_instances`. The model service uses a private Linux Node 22
[Flex Consumption Function App](https://learn.microsoft.com/en-us/azure/azure-functions/flex-consumption-plan),
a dedicated integration subnet, private endpoints and
[identity-based host storage](https://learn.microsoft.com/en-us/azure/azure-functions/manage-connections).
The controller uses separate Blob, Queue and Table storage. The model
identity has read access to the artifact container and user tokens. Only
the broker writes user tokens.

| Terraform output             | Intended consumer                                                           |
| ---------------------------- | --------------------------------------------------------------------------- |
| `quorum_controller_settings` | API host settings for the same runtime binding, model route and Durable hub |
| `quorum_consent_settings`    | Consent broker settings for the dedicated token vault and OAuth client      |
| `quorum_database_principal`  | Name and object ID for explicit Entra database bootstrap                    |

**API and consent.** The optional `quorum_applications` input requires
`quorum_host`, a bare HTTPS `application_origin`, `oauth_secret_name` and
a pinned Key Vault `oauth_secret_version`. Supply no secret value. The
broker uses the frontend's `/auth/copilot/callback` page. Each app has
a private endpoint, integration subnet, Flex plan, deployment container
and host account. The API runs as control and the consent app as broker.
They consume the same settings as the outputs above. The additional
`quorum_deployment` output identifies the tenant, subscription, deployment
client, prefix, registry, worker digest, pool origin and three site resource
IDs. It is null for model-only plans.

### Restricted Quorum egress

The [session setting](https://learn.microsoft.com/en-us/azure/container-apps/session-pool)
is binary. The default `quorum.copilot_egress = "disabled"` retains
`EgressDisabled` and the original digest-based pool name. Any other supported
selection uses the billable Standard Azure Firewall and static
outbound IP shared with any enabled intent egress. The session template depends on the pool subnet's security
group and [firewall route](https://learn.microsoft.com/en-us/azure/container-apps/use-azure-firewall).
The image and destination sets determine the new pool origin. There is no
arbitrary URL input or unrestricted profile.

| Selection    | Copilot HTTPS destination          |
| ------------ | ---------------------------------- |
| `standard`   | `api.githubcopilot.com`            |
| `business`   | `api.business.githubcopilot.com`   |
| `enterprise` | `api.enterprise.githubcopilot.com` |
| `individual` | `api.individual.githubcopilot.com` |

Each selection also permits `api.github.com` for the user and token
exchange. Compare the pinned CLI and entitlement with the
[GitHub allowlist](https://docs.github.com/en/copilot/reference/copilot-allowlist-reference)
during qualification. An unexpected endpoint should fail closed.

The pool and its managed infrastructure share a subnet. Its HTTPS rules
also permit the Microsoft registry, AKS and identity endpoints listed in
`quorum-egress.tf`. The security group denies IMDS and other private
destinations except same-subnet traffic and the private registry's HTTPS
addresses. The default route uses the firewall with BGP propagation off.
Each configured Functions subnet gets the same route with separate rules
for Entra discovery and the Functions extension CDN. The consent subnet
gets `github.com` and `api.github.com` for OAuth. A configured GitHub
controller also gets `api.github.com`. A configured dashboard issue reader
gets the GitHub API and the attachment hosts listed above. The document
subnet gets only the Microsoft infrastructure and identity destinations.

This policy filters hostnames. It cannot restrict paths on `api.github.com`
or distinguish infrastructure from session traffic on the same subnet.
Before any use, prove that the target region actually routes custom sessions
through the appliance. Check denied external destinations, DNS, private
services, metadata, image pulls and CLI traffic inside a disposable session.
Leave dispatch disabled if any bypass or unexpected fallback is possible.

### Quorum Functions packages and deployment

`npm run package:azure-functions` builds three
[Flex Consumption packages](https://learn.microsoft.com/en-us/azure/azure-functions/deployment-zip-push)
in fresh directories. It installs only the selected runtime graph from
the root lockfile with lifecycle scripts disabled. Each of `azure-quorum`,
`azure-broker` and `azure-api` gets a `released-package.zip` under
`lambda/dist/quorum/`. The sibling `sha256.json` lists the package digests.
Keep the independently approved copy of the digest list separate from
the candidate packages. Building or testing never publishes a ZIP.

Use `npm run test:azure-infra` for a temporary local backend and mock plans.
It parses the planned public key, checks target identities and evaluates
the application settings with the JavaScript configuration parsers.
The local package and release checks require Node 22, npm and unzip.

```bash
node scripts/run-tooling-tests.mjs scripts/test/azure-functions-package.test.mjs scripts/test/azure-functions-deployment.test.mjs
```

**Separate deployment boundary.** Only a separately authorized private
runner with SCM DNS and network access can use
`scripts/deploy-azure-functions.mjs`. The explicit `--publish-stopped` mode
takes the JSON value of `quorum_deployment` and the approved digest list
as file arguments, in that order. The runner must set
`AZURE_SUBSCRIPTION_ID`, `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and
`AZURE_FEDERATED_TOKEN_FILE`. It needs site and deployment status read
access and permission to publish to the three apps.

The command verifies all three ZIPs before authentication and checks
the private, stopped sites and identities before publishing. It sends
the verified bytes to each site's OneDeploy endpoint with remote builds
off, in model, consent and API order. It checks the
[exact operation](https://learn.microsoft.com/en-us/rest/api/appservice/web-apps/get-production-site-deployment-status?view=rest-appservice-2025-05-01)
and verifies that the site remains stopped. A partial or ambiguous release
halts. Reconcile submitted operation IDs before retrying. There is no
automatic rollback, activation or database migration.

**Outstanding work.** Tenant app roles, database grants, private DNS
and networking, stopped-site OneDeploy behavior and session isolation
need separate setup or live qualification.
Drain active edits under the original route before changing the worker
digest, egress profile, key version, hub or token vault. Preserve the old
services and network policy until recovery is complete. Quorum uses migration
020 and the shared PostgreSQL adapter also requires migration 021.

### Quorum worker publication and release automation

The manual `.github/workflows/quorum-release.yml` workflow builds one
candidate for the worker and three Functions packages. It defaults to
`prepare`. No push, pull request, scheduled job or AWS release triggers
publication. Each publication stage requires its own dispatch. Only the
separately gated `restore` stage can apply a Terraform plan. The workflow
never migrates a database. The separately protected `activate` stage
starts the hosts and enables Quorum admission.

**Prepare.** On the default branch, the unprivileged job uses a clean Git
checkout and runs `npm run package:quorum-release -- <new-directory>`.
The directory must be new. The local equivalent needs Docker Buildx with
an [OCI exporter](https://docs.docker.com/build/exporters/oci-docker/).
It builds the generated worker context for Linux AMD64 and checks the
image revision, entry point and non-root user. The pinned
[Trivy scanner](https://trivy.dev/docs/latest/target/container_image/)
scans the exact local manifest. Fixable HIGH and CRITICAL OS findings
block the build. This gate does not cover application vulnerabilities or
replace cloud scan qualification.

The artifact contains the OCI layout in `worker/`, the three ZIPs and
`release.json`. The latter records the source commit, worker manifest
digest and each ZIP hash. The job summary shows the prepare run ID and
the SHA-256 of the release file. Review those bytes independently. The
workflow keeps the artifact for seven days. Retain the original bytes,
prepare run ID, attempt, revision and approval for the entire rollback
window. Both `worker` and `applications` require the preparation commit
to match the dispatch commit on the default branch. Only `recover`,
`rollback`, `history`, `reconcile`, `readiness`, `restore`,
[smoke checks](#live-deployment-smoke-checks), `activate` and `deactivate` accept an earlier
preparation from that branch. The runner always executes release tooling
from the dispatch commit.

**Separate identities.** The optional Terraform input
`quorum_worker_publisher` takes the federated application `client_id`
and service principal `object_id`. It can be configured before a pool
exists. Use a dedicated identity separate from the deployer and runtime
identities. It gets Reader and AcrPush on the private registry. The
foundation uses [legacy registry RBAC](https://learn.microsoft.com/en-us/troubleshoot/azure/azure-container-registry/troubleshoot-push-error-operation-disallowed-timeout).
AcrPush grants registry-wide push and pull even though the publisher
uses only `quorum-worker`. Use a dedicated registry for this trust
boundary. The pool keeps its pull-only identity. With applications and
a publisher configured, the deployment principal receives AcrPull to
verify the image and also needs ARM read access to the registry and pool.

**Protected runner.** Keep `QUORUM_RELEASES_ENABLED` unset until a
separate authorization. Publication requires that repository variable
to equal `true` and a dedicated, ephemeral Linux x64 runner labelled
`quorum-release` with private ACR, Blob and SCM connectivity. Restrict runner
access to the trusted workflow. Protect all release environments with
default-branch restrictions and independent reviewers. Bind each Entra
federated identity to the approved repository and environments. Configure these
environment variables through GitHub Actions configuration variables.

| Variable                                                      | Value                                                                                                   |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_CLIENT_ID` | Approved IDs matching that stage's Terraform binding                                                    |
| `QUORUM_RELEASE_BINDING`                                      | JSON value of the Terraform output for that stage                                                       |
| `QUORUM_APPROVED_SHA256`                                      | Independently approved 64-character lowercase SHA-256 of the exact `release.json` file                  |
| `QUORUM_RELEASE_FROM`                                         | Expected application source hash or `initial` for the first release. Omit for `worker` and smoke checks |

**Publish in order.** Set `candidate_run_id` to the original prepare run
ID for both dispatches. The GitHub path requests an Entra OIDC assertion
in memory only after verifying the approved candidate. The standalone
`scripts/publish-quorum-release.mjs` entry takes a stage and a candidate
directory and uses the same variables plus `AZURE_FEDERATED_TOKEN_FILE`.

1. The `worker` stage uses environment `quorum-worker` and Terraform
   output `quorum_worker_publication`. It checks the private registry
   and disabled admin and anonymous access. The
   [Azure registry client](https://learn.microsoft.com/en-us/javascript/api/overview/azure/container-registry-readme)
   publishes missing content by digest and reads back the manifest bytes.
   The receipt includes `worker_digest`. Retain that untagged manifest
   while any pool or recovery route depends on it. Retrying a matching
   publication only verifies the existing bytes.
2. A separately approved infrastructure change must pin and select that
   digest. Use `quorum.worker_digest` for the original pool. For subsequent
   workers, retain the old pool and select the additional digest. Preserve
   egress policy, drain older routes and refresh `quorum_deployment`.
3. The `applications` stage uses environment `quorum-applications` and
   output `quorum_deployment`. It verifies the registry without writing
   and checks the live session pool's environment, origin and image before
   and after the stopped-site deployment. A missing image, wrong pool
   or failed operation halts the release. For a new candidate, set
   `QUORUM_RELEASE_FROM` to the current verified release hash.

### Managed Quorum activation and shutdown

The API and consent broker also serve the dashboard. Schedule a maintenance
window for all three hosts. Keep them stopped when applying infrastructure,
installing the guard or publishing ZIPs. Terraform still declares stopped
hosts and disabled dispatch. Run `deactivate` before subsequent applies,
including changes to pools, hub settings or the dashboard.

**Prepare the foundation.** Keep `quorum_activation` unset to preserve
existing deployments. To opt in, configure private hosts, restricted Copilot
egress, `quorum_worker_publisher` and the [dedicated drain verifier](#quorum-drain-verification-and-rollback-readiness).
Use `quorum_activation = { initialize_hub = true }` only for a new hub.
Terraform creates its Instances table, work queue and all control queues
before the first scan. Keep this setting for the life of the managed
resources. For an existing initialized hub, use `quorum_activation = {}`
to leave the table and queues under their current ownership.

**Upgrade while drained.** Refresh `platform_bootstrap` and approve the
[schema bootstrap](#hosted-database-bootstrap-and-methodology-seeding).
With `quorum_activation: true` in that output, it installs
`infra/azure/quorum-activation.sql` alongside the drain view. The control
identity can read `quorum_admission.active_sha256`. The verifier can
read and update only that column in the admission table. The trigger
requires the current release pin on every new live edit and preserves
historical imports. Existing edits can finish while admission is closed.
Removing the Terraform input does not drop the guard or revoke grants.
After installing it, deploy a candidate with `quorum_admission: 1` in
`release.json`. Older ZIPs remain available for stopped recovery and
cannot admit new edits through the guard.

**Protect the release.** Restrict the `quorum-activation` GitHub environment
to reviewed default-branch dispatches. Authorize the deployer and verifier
OIDC subjects for this environment. The deployer needs private site and
function inventory reads, settings list and update, deployment status,
start and stop permissions. The private runner needs HTTPS access to the
three default hostnames. Reuse the current deployment and verifier settings
from [live smoke checks](#live-deployment-smoke-checks), including the exact
latest trusted journal anchor. Set `QUORUM_ACTIVATION_BINDING` to the
reviewed `quorum_activation` output. This pins the hostnames and hashes
of all three stopped settings maps. Supply it in `quorum-zip-recovery`
for managed `smoke-stopped` checks too. For both transitions set
`QUORUM_RELEASE_FROM` equal to `QUORUM_APPROVED_SHA256`.

| Manual stage      | Additional requirements and behavior                                                                                                                                                                                                                                                                                       |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `activate`        | Requires `QUORUM_RELEASES_ENABLED=true` and `QUORUM_ACTIVATION_ENABLED=true` at repository scope. Verifies an idle deployment and the exact current candidate. Starts model, consent and API in order. Opens admission only after checking registrations, HTTP challenges, deployment IDs, the journal and drain evidence. |
| `smoke-isolation` | Requires `QUORUM_RELEASES_ENABLED=true`. [Qualifies one temporary worker](#worker-isolation-and-restricted-egress-qualification) while admission is closed and the sites are stopped.                                                                                                                                      |
| `smoke-active`    | Requires `QUORUM_RELEASES_ENABLED=true`. Repeats checks on the admitted release during an idle window. Does not change settings, sites, admission or the journal.                                                                                                                                                          |
| `deactivate`      | Requires `QUORUM_RELEASES_ENABLED=true`. Closes admission first. If work remains, leave the original hosts running and retry when idle. Stops API, consent and model in order and restores disabled settings.                                                                                                              |

Supply the current release's original preparation run ID for all four
stages. Shutdown uses the anchored release, live pool and recorded operations
and can proceed after the artifact expires. On interruption, verify the
current receipt and retry the same stage with unchanged pins. A lost response
can leave some sites started. The persisted admission pin survives runner
disconnects. The workflow never uploads ZIPs during a transition.

Checks hold the Quorum maintenance lock. New edits and shared dashboard
readiness can return 503 until the lock is released. HTTP probes expect
401 from the API and consent broker and 403 from an empty, unauthenticated
POST to the private model route. They send no credentials, prompt or grant.
Run the authenticated dashboard probe separately after the lock is released.
A successful check does not establish Copilot entitlement or model execution.

### Quorum release recovery and rollback

**Establish the baseline.** Refresh `quorum_deployment` after the separately
approved infrastructure update. It now includes `journal_url`. Only the
application deployer receives a grant on the private `quorum-releases`
container. Its versioned `applications.json` blob records the current
verified release, the previous verified release and any pending attempt.
Each record binds the release hash to its source, commit, worker digest,
pool origin and ordered OneDeploy IDs. The runner uses
[conditional Blob writes](https://learn.microsoft.com/en-us/azure/storage/blobs/concurrency-manage)
before and after each submission. A conflicting write halts that runner.
The final receipt requires all three successful operations, stopped sites
and a matching live pool.

Use `initial` only for a reviewed first publication with no prior journal.
Older ZIP-only deployments have no verified rollback record. Reconcile any
outstanding operations before establishing the first baseline. Preserve
the container and its versions during infrastructure changes. If history
is unexpectedly missing, investigate and restore it under change control.
The standalone `--publish-stopped` command bypasses this history. Keep it
off journal-managed sites.

**Retain the journal.** Before upgrading an existing foundation, review
the custom [Azure role](https://learn.microsoft.com/en-us/azure/role-based-access-control/custom-roles)
and the replacement of the old Storage Blob Data Contributor assignment.
The infrastructure principal needs role definition and assignment authority
at the resource group. The new assignment grants only Blob read and write
on the journal container. Remove conflicting inherited grants separately.
Finish that change before running a pool restore, which rejects unrelated
Terraform changes.

Terraform guards the journal container with `prevent_destroy`. Disabling
applications or replacing the account requires an explicit preservation
plan. Keep versioning and [soft delete](https://learn.microsoft.com/en-us/azure/storage/blobs/soft-delete-blob-overview)
enabled. The shared account uses `backup_retention_days` for deleted blobs
and containers and disables permanent deletion during Blob soft retention.
This recovery window is distinct from the lifetime of the active history.
Keep all journal versions and exclude them from expiry rules. These
controls do not provide locked immutable storage.

**Verify checkpoint integrity.** Deploy the updated tools together. Every
application journal operation now needs version listing with metadata.
The runner checks the exact blob, rejects deleted versions and limits
listing to 64 pages of at most 256 entries. A missing live blob with
retained versions blocks even an `initial` release. Each checkpoint stores
two metadata fields in the same conditional write as its version 1 JSON.

- `quorumsha256` is the SHA-256 of the exact body bytes.
- `quorumparent` commits to the deployment scope and all earlier version
  IDs and content hashes in chronological order. The service supplies
  the new version ID after each write.

The runner verifies the chain from the listing, checks the bytes and
metadata of downloaded versions, and rechecks the inventory before ZIP
uploads and receipts. Older versions contribute their IDs only. The first
new write starts linking without rewriting them. After that point, a
writer that omits these fields breaks verification. Do not roll back the
release tooling with the application ZIPs.

**Keep an independent anchor.** Retain the `journal_anchor` object from a
successful linked release or repair receipt outside the storage account.
Set the optional protected `QUORUM_JOURNAL_ANCHOR` variable to that exact
JSON object (`version` and `chain_sha256`) in each application, ZIP
recovery and pool restoration environment. The standalone publisher
accepts the same variable. Later releases can extend that prefix. A
missing version or changed prefix stops the runner before deployment.
Advance the anchor after independently reviewing the new receipt.
Unlinked legacy receipts have no anchor.

The chain detects missing or inconsistent links. It does not authenticate
the writer. Without an independent anchor, an older intact prefix or a
complete replacement can look valid. With one, changes wholly after the
anchor still need review. On any integrity failure, retain all evidence
and investigate before resuming. Never clear the anchor to retry.

**Choose the source and target.** Keep the apps stopped and dispatch
disabled. Review both hashes in the protected environment for that stage.
Use `quorum-applications` for `applications` and `quorum-zip-recovery` for
`rollback`, `history`, `reconcile` and `recover`. Hashes below are SHA-256 values
of the original `release.json` files. Supply the target's original prepare run as
`candidate_run_id`.

| Situation                             | Stage          | `QUORUM_RELEASE_FROM` | `QUORUM_APPROVED_SHA256` |
| ------------------------------------- | -------------- | --------------------- | ------------------------ |
| First publication of A                | `applications` | `initial`             | A                        |
| Resume first publication of A         | `recover`      | `initial`             | A                        |
| Update A to B                         | `applications` | A                     | B                        |
| Resume interrupted update to B        | `recover`      | A                     | B                        |
| Restore A after partial or complete B | `rollback`     | B                     | A                        |
| Identify B's final pending version    | `history`      | B                     | A                        |
| Repair B's missing worker details     | `reconcile`    | B                     | A                        |
| Resume interrupted rollback to A      | `recover`      | B                     | A                        |

**ZIP-only verification.** Configure `quorum-zip-recovery` with independent
review and default-branch restrictions. Authorize its OIDC subject for the
application deployer and the dedicated verifier. Complete the
[verifier bootstrap](#quorum-drain-verification-and-rollback-readiness)
first. Use the application deployer for `AZURE_CLIENT_ID`, the destination's
`quorum_deployment` output for `QUORUM_RELEASE_BINDING` and that foundation's
`quorum_drain` output for `QUORUM_DRAIN_BINDING`. The standalone publisher
requires the same approvals and a federated token file. These stages use
`QUORUM_RELEASES_ENABLED` and have no Terraform step or pool restore opt-in.

The journal identifies the outgoing worker by `QUORUM_RELEASE_FROM`.
Keep it and the destination pool available for ARM checks and session
listings. The initial release has only one pool. Each distinct pool must
be empty. When the source record and destination binding have
`pool_settings`, their runtime route fingerprints must agree, including
on replay of an older receipt. The stopped API and model must already point to
the destination. The runner holds the PostgreSQL admission lock, checks
the database, task hub instances, queues, sessions and stopped routes
before each new ZIP submission and verifies them again before the final
receipt. Recovery with all uploads complete and read-only receipt replay
also require fresh evidence. Failure before a submission preserves the
prior checkpoint and all accepted operation IDs.

**Recover.** Inspect the journal and the runner's operation IDs first.
An interrupted worker publication can repeat the digest check in the
`worker` stage for the same approved revision. For applications, repeat
the original stage if it stopped before the first checkpoint. Once an
attempt is pending, `recover` checks the exact recorded operations and
skips successful uploads. Only a confirmed `BuildFailed`, `BuildAborted`
or `RuntimeFailed` on the last operation permits another submission for
that site. A lost final receipt can be verified again without writes.
Use `restore` to resume or recheck a Terraform pool restoration.

A null operation ID means the runner checkpointed a submission but could
not durably confirm its result. Missing, mismatched, timed-out or unknown
statuses also halt automation. Keep the sites stopped, preserve journal
versions and reconcile with the provider's deployment history and
independent release evidence. Never infer an ID from the latest operation,
reset the baseline or blindly repeat a POST. Ambiguous submissions need
separate operator review before any repair.

**Roll back.** After a partial update, the only destination is the last
complete release. After a complete update, it is the previous verified
release. Drain work on the original route first. For the ZIP-only
`rollback` stage, separately restore the target's approved worker digest,
egress policy and pool origin and refresh the binding. Retain the untagged
manifest in ACR. The release verifies that manifest and both live pools,
reconciles any pending operation and republishes all three original ZIPs
in order. It never changes the pool, starts sites, rewinds data or transfers
running histories to AWS. Keep the original hub and provider available
for existing work.

**Journal compatibility.** A ZIP rollback that replaces a partial update
preserves the displaced worker in `zip_source` on the pending attempt and
receipt. This contains the source hash, worker digest, pool origin and any
recorded pool settings. Use the updated release tools together because
older journal readers reject the extra field. Records predating
`pool_settings` can still use ZIP recovery if the required workers can be
identified and verified. If a rollback lost the displaced worker,
[reconcile the legacy journal](#reconcile-a-legacy-quorum-zip-rollback)
before retrying. Never substitute an arbitrary pool URL.

If the Actions artifact has expired, the standalone publisher can use an
independently retained candidate directory. Set `QUORUM_CANDIDATE_REVISION`
to its full 40-character source commit for `recover`, `rollback`, `history`,
`reconcile`, `readiness` or `restore`. Rebuilding with different bytes
invalidates the approval.

### Reconcile a legacy Quorum ZIP rollback

Use `reconcile` only when an older ZIP rollback to A replaced a partial B
and lost B's worker details. The pending rollback or completed receipt
must still identify B by its release hash. If B is already retained or
`zip_source` is present, use normal recovery.

**Select the source.** Keep all sites stopped and dispatch disabled.
Retain A's candidate, both pools and the [version history](https://learn.microsoft.com/en-us/azure/storage/blobs/versioning-overview)
of `quorum-releases/applications.json`. Dispatch `history` with A's original
prepare run, destination binding and release hash, B's release hash for
`QUORUM_RELEASE_FROM` and the same drain verifier as for `recover`. This
stage is read-only. It ignores any existing repair approval.

The application deployer [lists versions](https://learn.microsoft.com/en-us/rest/api/storageservices/list-blobs)
in its existing private container, including soft-deleted entries. Only the
exact journal name counts. It orders the version IDs and [reads each version](https://learn.microsoft.com/en-us/rest/api/storageservices/get-blob)
back to the last complete baseline. The runner pairs each submission
marker with its accepted ID and checks the order of sites, successful
prefixes, worker details and retained receipts. A replaced ID must have
a confirmed failure at that site. The source is the final pending B
immediately before the first rollback marker. A later unresolved marker
blocks selection even if an older B looks valid.

The runner verifies OneDeploy statuses, live pools, stopped routes and
drain evidence, then repeats the inventory and checks the live ETag.
It stops if the listing exceeds 64 pages of up to 256 entries or the
rollback needs more than 64 versions including its baseline. Keep every
version through recovery. The listing cannot prove the absence of
permanently deleted writes. Investigate any known loss of history before
using these results.

**Approve the repair.** Review the `history` receipt, including
`versionsChecked`, the release hashes and the `reconciliation` object.
After independent approval, set `QUORUM_JOURNAL_RECONCILIATION` in
`quorum-zip-recovery` to that object alone. Its five string fields use
UTC version IDs with seven fractional digits and lowercase SHA-256 hashes.
Four-field approvals are no longer accepted. For an outstanding repair,
rerun `history` and approve the new result. If a previous repair may
already have succeeded, verify the live journal and receipt first.
`history` only selects a rollback that still lacks `zip_source`.

| Field             | Value                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------- |
| `source_version`  | Last pending B immediately before rollback                                             |
| `source_sha256`   | Hash of that entire journal version                                                    |
| `journal_version` | Current Blob version with the missing worker                                           |
| `journal_sha256`  | Hash of that entire legacy journal version                                             |
| `history_sha256`  | Hash of the scoped, ordered version IDs and byte hashes from baseline through rollback |

**Repair the journal.** Dispatch `reconcile`. It repeats selection and
verification and requires an exact match to the approved values. Removing
even an entire retry pair after review changes the history digest. The
conditional write adds `zip_source` to the JSON and links the new version
in metadata, preserving operation IDs, previous receipts and pending status.
Neither stage submits ZIPs, publishes images or runs Terraform. If the
write response is lost, retry
`reconcile` with the same approvals. Only an exact repair immediately
following the approved journal version can replay without another write.

**Resume.** Clear the reconciliation variable after verification. Use `recover`
with the same release approvals to resume or verify the rollback. Missing
history, stale approvals, unresolved operations or conflicting IDs require
separate investigation. This stage cannot repair an unknown submission
or a pool restoration.

### Quorum worker pool restoration

The manual `restore` stage switches both stopped hosts to a retained
worker and rolls back the three ZIPs in one dispatch. It requires two
different workers with matching egress, runtime settings and signing key.
Each release must have a journal record with `pool_settings`, including
its session limit and the fingerprints of the runtime and public key.
Earlier records may qualify for ZIP-only recovery as described above.
Missing pools, a changed hub or network policy, and unjournaled releases
need a separately reviewed infrastructure change. Restore cannot create
or delete a pool, change roles or disable the foundation lock.

### Quorum drain verification and rollback readiness

Use `readiness` to check whether a retained worker and its three ZIPs can
be restored with a Terraform switch. Both `readiness` and `restore` run
the same checks. The [ZIP-only stages](#quorum-release-recovery-and-rollback)
use the same drain evidence on an already configured destination. None of
these stages stops sites, finishes edits, cancels sessions or clears queues.
Let work finish on the original route, then keep all three sites stopped
and dispatch disabled.

**Verifier bootstrap.** Before a guarded dispatch, arrange a reviewed
infrastructure update with the dedicated hub already initialized or
[provision its empty inventory](#managed-quorum-activation-and-shutdown). These
steps are independent of the release workflow.

Keep the jobs account's queue service dedicated to this Quorum hub.
`quorum_host.partition_count` accepts 1–16 control partitions. The
default of four preserves the existing controller settings and journal
fingerprints. Terraform sets the Functions
[partition count](https://learn.microsoft.com/en-us/azure/azure-functions/durable-functions/durable-functions-host-json-settings)
override for other counts. Choose the count when creating the hub.
Changing it requires a new hub and a separately planned migration.

1. Configure `quorum_drain_verifier` with a dedicated federated application
   `client_id` and service principal `object_id`. Terraform grants Storage
   Table Data Reader on the hub's Instances table and Reader on the jobs
   account's `queueServices/default` resource. This supplies
   [queue metadata access](https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-azure-active-directory)
   without message permissions. The verifier also gets Azure ContainerApps
   Session Executor on each configured pool. That role can operate sessions.
   Restrict this identity to the protected runner. Outside the isolation
   check, drain verification only
   [lists sessions](https://learn.microsoft.com/en-us/azure/container-apps/sessions-custom-container#list-all-sessions-in-a-pool).
2. In the dedicated `aidlc` database, have the schema owner install
   `infra/azure/quorum-drain.sql` after migration 020. Map the verifier's
   Entra principal to the `database_user` in the `quorum_drain` output.
   Give it database connect, schema `public` usage and SELECT on
   `public.aidlc_schema` and `public.quorum_drain_status`. Managed activation
   additionally requires the column grants described above. The view
   exposes three counts. Keeping it outside the migration history preserves
   the checksums and version count expected by retained ZIPs.
3. Protect `quorum-pool-restore` for the Terraform stages and
   `quorum-zip-recovery` for ZIP-only operations. Require independent
   review and authorize the OIDC subject of each environment in use for
   both the application deployer and verifier. Keep
   `AZURE_CLIENT_ID` set to the deployer. The ephemeral runner needs private
   access to PostgreSQL, Table and Queue Storage, both pools, the existing
   [Azure state backend](https://developer.hashicorp.com/terraform/language/backend/azurerm),
   provider resources and application settings. Keep state, plans, settings
   and credentials out of logs and artifacts.

For an existing verifier, review the queue service assignment and refresh
`QUORUM_DRAIN_BINDING` from the updated `quorum_drain` output before
running any of these stages. Older bindings lack `partition_count` and
fail verification. For `readiness` and `restore`, the protected Terraform
inputs must identify the same hub, partition count and verifier client.
Separate tracking stores are unsupported.

**Approved inputs.** Keep both repository switches unset until authorized.
`readiness` requires `QUORUM_RELEASES_ENABLED=true`. Only `restore` also
requires `QUORUM_POOL_RESTORE_ENABLED=true`. The earlier operator
acknowledgement `QUORUM_DRAINED_SHA256` is ignored.

For an update from A to B, including a partial B with a recorded operation,
drain B, keep the sites stopped and dispatch disabled, and select A's
original prepare run. Set the protected environment variables below along
with the existing Azure identity settings.

| Variable                 | Approved value                                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `QUORUM_RELEASE_FROM`    | B's release hash                                                                                                                 |
| `QUORUM_DRAIN_BINDING`   | Approved `quorum_drain` JSON for the same deployment                                                                             |
| `QUORUM_APPROVED_SHA256` | A's release hash                                                                                                                 |
| `QUORUM_RELEASE_BINDING` | Original source B's `quorum_deployment` JSON, including `pool_settings`                                                          |
| `QUORUM_RESTORE_BACKEND` | JSON object containing only `storage_account_name`, `container_name` and `key` for this foundation's default Terraform workspace |
| `QUORUM_RESTORE_TFVARS`  | Complete, nonsecret foundation variable JSON with both pools configured and their approved session limits                        |

**Preview.** Dispatch `readiness`. The runner verifies the exact approved
artifact and registry manifest, release history, live pools, stopped host
identities, routes and prior OneDeploy IDs. An outstanding or ambiguous
submission blocks readiness. The runner checks the API's actual Durable
storage configuration and both hosts' database and hub settings against
the verifier binding. It holds a PostgreSQL advisory lock on one connection
through verification. Updated API hosts reject competing edit creation with
`QUORUM_DRAINING` (503). Older packages lack this guard, so site isolation
remains necessary.

The following evidence must be clear before and after planning.

- PostgreSQL has no nonterminal Quorum edits across the database, including
  parked or overdue edits. Explicitly historical imports are excluded.
  Undelivered request or decision signals and any dispatch rows block the
  release, including leased signals and expired claims.
- Every row in the [Durable Instances table](https://learn.microsoft.com/en-us/azure/azure-functions/durable/durable-functions-azure-storage-provider)
  has status `Completed`, `Failed`, `Canceled` or `Terminated`. The scan
  requests only `RuntimeStatus` and follows continuation keys for up to
  100 pages. Keep the hub dedicated to Quorum.
- The [queue inventory](https://learn.microsoft.com/en-us/rest/api/storagerp/queue/list?view=rest-storagerp-2025-06-01)
  must contain one `<hub>-workitems` queue and one `<hub>-control-NN`
  queue per partition. The hub name is lowercase and numbering starts
  at `00`. Missing, duplicate, extra or foreign queues and incomplete
  inventories block the run.
  The verifier reads [queue metadata](https://learn.microsoft.com/en-us/rest/api/storageservices/get-queue-metadata)
  with `HEAD` before and after the instance and session scans. Each
  `x-ms-approximate-messages-count` must be zero. A positive count can
  overstate work. Wait for the original route to drain and retry. Never
  peek, dequeue or clear messages to make a release pass.
- Both source and destination session listings confirm zero sessions.
  Unavailable, unauthorized or incomplete evidence blocks the run. The
  checks report aggregate counts and occupancy flags without payloads or
  session identifiers.

The runner stages the repository's Terraform modules and lockfile in a
temporary directory and changes only the selected digest in the supplied
variables. The [saved plan](https://developer.hashicorp.com/terraform/cli/commands/apply)
must preserve the verifier, show the expected deployment binding and
change only the pool origin on the stopped model and API sites. Drift
or unrelated writes halt the run. The preview checks the journal ETag
again and returns `ready`, both hashes, the destination, `switchRequired`
and drain evidence. It never applies the plan, reserves the journal or
uploads packages. The drain evidence includes `queuesChecked` and `queued`.
With the default hub, a successful check reports five queues and zero
messages. This is a point-in-time observation across independent services.
Keep the sites stopped and exclude competing infrastructure changes.

**Restore.** A preview grants no authority to apply. Dispatch `restore`
with the same protected inputs for fresh verification. The runner reserves
the rollback and rechecks the drain, stopped hosts, routes and journal
version before applying the inspected plan. It verifies the deployment
and drain outputs, then checks both pools, drain evidence and live routes
before each ZIP submission and the final receipt. Accepted operation IDs
are checkpointed immediately. A failed check after reservation leaves a
pending restoration. A failed pre-submission check creates no ambiguous
operation marker.

**Retry the same `restore` dispatch** with the same source binding and
approvals after interruption. A pending restoration with an empty operation
list means the switch was reserved before the first ZIP. A retry can
finish a partial switch or verify an already restored configuration.
Each host's starting pool must match its own entry in the saved plan
and stay unchanged through the pre-apply checks.
An ambiguous ZIP submission still requires operator reconciliation.
After success, persist A's `quorum.active_worker_digest` in the authoritative
deployment inputs and refresh the application environment's binding before
the next release. The workflow updates Terraform state and leaves the
independent configuration store untouched.

Local checks use fixture OCI files, the registry and Blob SDKs with
in-memory transports, disposable PostgreSQL, mocked ARM, Table, Queue,
session and SCM requests, Terraform mock plans and a simulated restore
executor. Live state access, provider updates, queue permissions, image
builds, scans, OIDC trust, private registry publication, pool image pulls
and deployment behavior still need qualification.

```bash
node scripts/run-tooling-tests.mjs scripts/test/quorum-release-*.test.mjs scripts/test/azure-functions-*.test.mjs scripts/test/quorum-worker-package.test.mjs
npm run test:azure-infra
```

### Offline index backfill

After explicitly migrating the local PostgreSQL schema, an operator can fill
missing projections for one stopped intent, including imported history:

```bash
npm run platform:history -- --operation rebuild-projections \
  --project PROJECT_ID --intent INTENT_ID
npm run platform:history -- --operation rebuild-projections \
  --project PROJECT_ID --intent INTENT_ID --apply
```

This command needs only `HISTORY_DATABASE_URL`, still restricted to loopback.
The default is a dry run. Apply uses the canonical-write lock order and commits
all missing projections together. It checks immutable source revisions and
checksums, refuses ambiguous item identities, and retains existing projections.
Retrying an uncertain result does not duplicate rows. It does not repair
corrupt source content or silently replace a conflicting immutable projection.

Rebuild accepts only `DRAFT`, `SUCCEEDED`, `FAILED` or `CANCELLED` executions.
It never stops work, mutates execution bindings, resumes imported history,
rewrites canonical artifacts, sends durable signals or invokes an agent.
Input is bounded to 10,000 artifact heads and 32 MiB of head/version records;
output to 10,000 projection nodes and 32 MiB. Refresh the graph after applying
the backfill. The local Copilot UI uses separate stores and is not a target of
this operation.

## Stored execution history

The existing intent detail route now reads actual recorded stages, gates,
answers, timeline events, steering, metrics, sensor findings, unit plans,
unit/PR states, feedback and composer/Quorum history. Shared DTO allowlists
preserve the AWS wire shapes without exposing callback authority, grants or
credential leases. `GET .../audit` and `GET .../composes` use the same stored
evidence; they do not call an agent or evaluate a new proposal.

Completion is checked against captured evidence and the pinned local catalog.
Missing historical pins or inconsistent unit evidence remain explicitly
unverified; a saved `SUCCEEDED` label is not treated as proof of integration.
Delivery links come from persisted delivery/tracker records, not a live Git
inspection. No pricing table is substituted for Azure or Copilot: usage
without known rates remains `cost.priced: false`. An explicitly captured
credit rate retains the existing estimated-cost treatment.

Transcripts are fetched separately through the existing `GET .../outputs`
contract. Initial requests can select a stage or the `intent` workspace pane;
catch-up cursors advance over all stages while retaining the existing
five-minute protection against a late chunk behind a sequence gap.
PostgreSQL pages contain at most 1,000 records, use the existing 4 MiB response
budget and refuse an individual record larger than 1 MiB. Execution metadata
reads refuse more than 10,000 records or 32 MiB. Detail, audit and composer
responses are bounded to 4 MiB; use `artifactContent=separate` to page document
bodies without substituting empty content.

Intent creation, list, update and detail responses report `executionEnabled`
for the individual record. The hosted API marks eligible drafts and runs
with `hostedCopilot.model` and includes `hostedCopilot.runVersion` for
[run controls](#hosted-cancellation-listener-recovery-and-rewind).
Imported or foreign-host records report `readOnly: true` and
`executionEnabled: false`. Quorum edits stay disabled for hosted Copilot runs.
Ordinary current-platform draft/document collaboration remains separate;
reading history does not approve, resume or start work. The graph cache is
cleared on authenticated-session end, and the audit uses the application's
session-scoped query cache.

### Implementation versus deployment qualification

| Category                                                         | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Implemented and locally exercised                                | PostgreSQL transactions, signed store/graph reads and fenced file writes, scoped application/history/catalog reads, release registry/contents/previews and decision history, discovery/access requests, canonical human artifact edits, intent and Quorum SDK replay, hosted cancellation, listener recovery, parallel scheduling, multi-lane rewind, GitHub branch integration, PR delivery, merge tracking, cleanup and GitHub Issues synchronization, isolated stage dispatch and cold checkpoint recovery, model dispatch receipts, deadline scheduling, signed one-turn workers, restricted egress plans and simulated worker and Functions releases, deterministic projections/backfill, project corpus and discussion graphs, discussion transfers, Yjs storage/permissions, explicit dashboard restrictions and historical import fences |
| Implemented but still requiring real configuration/qualification | Entra/MSAL sign-in against the chosen tenant, per-user Copilot OAuth/entitlement, GitHub App permissions, issue import and delivery, managed Blob/Key Vault identities and signing, Web PubSub routing/reconnect, private Yjs hosting, intent image, private sites, task hub, endpoints, drain, activation and rollback, Quorum session routing and isolation, private registry and Functions publication and the separate Terraform foundation                                                                                                                                                                                                                                                                                                                                                                                                  |
| Missing implementation, not merely an unrun cloud check          | Hosted Codex redemption, other hosted tracker providers, runtime derivation/enrichment, remaining graph mutations/assist operations, other worker namespaces, automated upstream methodology import, remaining gate kinds, outbound notifications, managed environments, native workspaces, complete delivery/recovery operations, AWS extraction and operational backup/restore                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Hosted agent execution remains disabled. No cloud qualification, provisioning
or paid inference was performed for these read and migration paths.

## Ordinary catalog authoring

The existing block and workflow editors now use real PostgreSQL/Blob writes.
Only a validated platform administrator can create, edit or remove user-library
definitions. The database holds the author's active-user fence through commit.
Writes never fall back to SYSTEM, and caller-supplied ownership/version/content
reference fields cannot replace the service's immutable identities.

Block bodies and scripts use the existing shared validation and content-addressed
references. Each body/script is limited to 1 MiB at the public API. Updates can
retain or explicitly clear those references; they never execute a script.
Candidate objects may remain after a failed publication for safe reconciliation;
automatic catalog-object garbage collection is not implemented.

Workflow authoring covers create/fork, metadata, whole phase trees, stage
placements, scope references/membership and rule references. Shared normalizers,
business-role validation, rule applicability and Cedar generation keep those
contracts aligned with AWS. New placements copy SYSTEM baseline scope membership
and authored stage responsibility defaults once. An explicit empty membership or
null responsibility remains explicit; later block edits do not change a saved
placement's roles.

An immutable workflow record stores both the authored definition and the
resolved execution snapshot. Unpinned placements in the authoring view follow
current block versions; publication captures concrete stage versions. Explicit
version and existing-intent reads use the published snapshot, never the live
authoring view. A placed stage must resolve before publication. Concurrent
structural edits serialize without losing one another, and callers may provide
`ifVersion` for an explicit optimistic precondition (`409` on a conflict).
Network failures are not automatically replayed as mutations.

Two Azure-specific safeguards preserve historical identity without changing
the AWS deployment: deleting a definition writes a retirement revision instead
of deleting its version history, and recreation never reuses a version number.
SYSTEM workflow IDs are reserved: fork one under a new ID rather than shadowing
the same workflow ID/version in another namespace. Block shadowing remains
supported. Published pins remain readable after retirement or recreation.

Apply PostgreSQL migration 12 explicitly before using these writes. This
semantic schema marker prevents an older host from treating retired definitions
as live; it does not rewrite existing catalog data. Historical transfer preserves
both authoring choices and resolved snapshots. Authoring a valid workflow still
does not enable hosted execution.

## Release registry and read-only selection

The existing AI-DLC version administration and contents components use their
original `/aidlc-releases`, `/aidlc-release-profiles` and
`/aidlc-release-channels` routes. No second registry UI or methodology rules
were added. AWS and PostgreSQL share the release DTOs, support-state policy,
channel eligibility, closure-upgrade decisions and capability-evidence collector.

Registration requires an already-published immutable closure. It records
evidence, starts hidden, and does not infer certification. Custom forks start
import-only. An explicit administrator promotion re-verifies the manifest,
catalog and every object, then applies the same authored-behavior guard as
AWS. Stored or caller-supplied claims cannot replace that evidence. The
`runnable` field describes methodology qualification, not permission to launch
an Azure worker.

Registry lists return stored evidence and label older analyzer revisions as
stale. They do not perform implicit repair writes. Promotion and qualifying
channel changes verify the immutable bytes independently of that cached display.

Only a platform administrator may register, approve, annotate, upgrade or move
channels. The author's active-user fence is held through the transaction.
Decisions use `expectedRevision`; channel creation requires an explicit `null`.
Channel moves and release decisions serialize together, so a concurrent
demotion cannot strand a valid pointer. A stable target must be certified,
except for the established current-platform-baseline exception.

Apply migration 17 explicitly before using the registry. Each decision appends
a revision; channel clearing appends a tombstone. Recreating a cleared channel
never reuses its old revision, so stale clients cannot clear the replacement.
Importer upgrades move only the selection pointer and retain its previous
closure in history. Existing intent pins and published bytes are not rewritten.
Historical transfer preserves these decisions as inactive audit records,
requiring fresh target registration and approval.

Ordinary users see only visible, selectable releases and a reduced selection
DTO without operator identities or storage addresses. Administrators may
inspect hidden/import-only contents. Block bodies/scripts are read from the
exact digest-verified closure, never from mutable SYSTEM definitions or an
AWS fallback.

Compiled/plan/grid previews accept `release` and optional
`releaseImporterRevision` for registered immutable snapshots. The separate
`libraryRelease` selector previews the authored workflow with that release
and current user-library overlays; the selectors cannot be combined.
Existing-intent context remains space-authorized and authoritative, including
older or hidden release pins. Inspecting an unpromoted fork does not grant
runtime qualification.

The existing `POST /workflows/{id}/rules?libraryRelease={releaseId}` authoring
route now uses that same registered release. The explicit selector is validated
even when a user-library rule shadows it. The current user copy takes precedence;
otherwise the rule must exist in the selected closure, with no fallback to a
mutable SYSTEM copy. Shared layer/applicability rules still decide attachment,
and an unpromoted custom fork remains ineligible for this runtime-matching view.
The transaction rechecks the active administrator and workflow revision after
reading release bytes. A new workflow version stores only the rule reference,
not copied rule definitions; existing workflow versions and captured intent pins
remain unchanged.

The channels response reports `publicationMode: operator-bundle`. Its
`pinningEnabled` and `executionEnabled` flags follow the hosted startup
profile. Changing a channel alone never enables execution. The release list
keeps hosted test actions disabled.

Use [hosted seeding](#hosted-database-bootstrap-and-methodology-seeding) to
publish a reviewed bundle to Azure. Upstream fetching and bundle construction
remain separate from this provider. The storage boundary
`createPostgresLibrary(...).repository.publishReleaseBundle({ bundle, publishedBy })`
accepts a reviewed importer bundle, publishes immutable objects first and its
database marker last. It does not fetch source repositories, register a release
or call a model. Local coverage uses repository fixtures, PostgreSQL and
Azurite with simulated Entra mapping functions.

### Offline operator publication

The local operator command accepts the `{ manifest, catalog, objects }` JSON
output of the existing release importer. By default it validates the complete
bundle without opening a database or using credentials:

```bash
npm run platform:release -- --file reviewed-bundle.json
```

It checks manifest/catalog digests, listed object bytes and publication limits,
and reports authored-behavior gaps as a count. This is **bundle integrity**, not
proof that the bytes came from the claimed upstream commit or certification of
runtime behavior. The operator must review provenance through the trusted
importer/source process; do not treat a synthetic test fixture as an upstream
release.

Publication requires an explicit apply decision and attribution:

```bash
npm run platform:release -- --file reviewed-bundle.json \
  --apply --published-by operator-id
```

Use the same explicit local operator settings as historical transfer:
`HISTORY_DATABASE_URL`, `HISTORY_BLOB_CONNECTION` and `HISTORY_BLOB_CONTAINER`.
The database must already have the reviewed schema and the Azurite container
must exist. Only loopback PostgreSQL/Azurite endpoints are accepted; ambiguous
connection-string fields and a differing SDK-resolved endpoint are refused.
There is no automatic schema migration, cloud credential discovery or
infrastructure provisioning.

Input must be a regular UTF-8 JSON file no larger than 128 MiB, including growth
during reading. Each object is limited to 5 MiB, the total object body set to
50 MiB, and each serialized manifest/catalog to 20 MiB. Validation is shared
with the storage publisher and runs before any object write. Object bodies and
credentials are not echoed in the command's report.

An identical publication can be reconciled idempotently. Different bytes cannot
replace existing immutable objects or a published marker. After an uncertain
failure, inspect storage before retrying; staged objects may remain without a
publication marker. The command never changes registration, approval, channel
pointers or execution state. Those remain separate administrator decisions.
