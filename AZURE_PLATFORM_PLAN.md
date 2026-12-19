# Cloud adapters and full Azure support

**Status as of 2026-12-17.** The owner resumed code-only work on trusted workflow activities with focused local tests. Hosted execution, live qualification and provisioning remain disabled.
**Date:** 2026-12-15.
**Scope confirmed:** Run the full Collaborative AI-DLC platform on Azure while retaining AWS and the existing local development path, not merely add an Azure model endpoint.
**Original baseline:** `aws-samples/sample-collaborative-ai-dlc` at `ce3749d42e444f812ddf6dd10670e773d1fbee42`.
**Published code checkpoint:** [awgeorge/sample-collaborative-ai-dlc, branch georwi01-risk-local-collaborative-ai-dlc](https://github.com/awgeorge/sample-collaborative-ai-dlc/tree/georwi01-risk-local-collaborative-ai-dlc), commit [`ce430b916c5b5aa0570095dfc8e2f329cf460974`](https://github.com/awgeorge/sample-collaborative-ai-dlc/commit/ce430b916c5b5aa0570095dfc8e2f329cf460974). It includes the earlier local Copilot/UI work and unfinished Azure implementation.

**Implementation decisions confirmed on 2026-12-15:** The first deployment uses one workforce Entra tenant, including invited guests. Each user explicitly authorizes their own Copilot account; Entra sign-in and Copilot authorization remain separate. This does not authorize live cloud provisioning or paid validation runs.

**Runtime qualification gate:** Shared-pool agent execution remains disabled until an authorized cloud proof establishes that pool-wide management credentials cannot reach workers, worker identity and egress exposure meet the intended isolation boundary, and cold checkpoint/restore works. The current code-only scope must distinguish missing implementation from implemented features awaiting this qualification.

**Handoff:** [HANDOFF.md](HANDOFF.md) summarizes the published checkpoint, remaining work, validation caveats and the controller write decision. Read it and the [implementation guide](docs/development/azure-platform.md) before continuing; this plan is the target architecture, not a completion claim.

**Controller authority.** Trusted workflow activities perform controller writes using the run ID captured when scheduled. The write must check ownership atomically. Signed worker grant formats stay unchanged. The PostgreSQL worker store reserves execution-wide decisions for the controller. See [controller write authority](HANDOFF.md#controller-write-authority).

## 1. Recommended approach

Introduce a **platform adapter composed of small, domain-specific interfaces**, then implement an Azure provider behind those interfaces. Preserve the existing React dashboard, methodology, authorization rules, artifact model, Git integrations, and agent-stage engine.

Do not implement an AWS SDK compatibility layer, a generic database wrapper, a second dashboard, or a second set of workflow rules.

Keep three independent choices:

| Choice                   | Examples                                                                        | Responsibility                                                                              |
| ------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Platform provider        | AWS, Azure, local                                                               | Hosting, persistence, identity integration, workflow execution, secrets, realtime transport |
| Agent/inference provider | Copilot, Claude Code, Kiro, OpenCode, Codex; supported inference configurations | Agent invocation, model authentication, output, usage, conversation recovery                |
| Source-control provider  | GitHub, GitLab, Azure Repos, Bitbucket, CodeCommit                              | Repository access and delivery                                                              |

Azure Repos/Azure Boards integrations already exist. They are not Azure hosting support and should not be rebuilt.

The Azure deployment must require **no AWS resources or AWS credentials**. Optional user-enabled integrations such as CodeCommit or Bedrock remain explicitly separate; they are not implicit dependencies or fallback paths. Copilot is the first Azure agent, with explicitly authorized per-user identities. Build on the local proof without copying a developer's local sign-in into the hosted service.

The existing local runner remains a restricted development profile. Its repository, file-size, tool and test-execution limits must stay explicit; moving it into a container does not turn it into the production platform.

## 2. Existing foundations and coupling

This inventory describes the inspected baseline and earlier local proof that informed the plan. It is not the completion inventory for the published checkpoint; consult the [implementation guide](docs/development/azure-platform.md) for current support.

| Evidence at the inspected baseline                                                                                                                                       | Planning implication                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `lambda/v2-orchestrator/index.js` has injectable `defaultDeps`, but creates AWS clients and exports `withDurableExecution(handler)`.                                     | Reuse dependency injection, but separate workflow decisions from the vendor's replay engine.                           |
| `lambda/shared/v2-process-store.js` atomically checks execution/run and stage-attempt ownership with writes. Execution creation also updates inventory/activity records. | A replacement must preserve transactions and fencing, not translate individual reads and writes independently.         |
| `lambda/shared/space-membership.js` changes memberships, checks actor/remaining-owner/deletion state, and writes another table's audit record in one transaction.        | Cross-record and cross-table invariants rule out a naive Cosmos transactional-batch replacement.                       |
| `lambda/shared/engine-data-ops.js` already defines named process, graph, catalog and blob operations; `engine-graph-ops.js` implements graph operations.                 | Use these semantic contracts as prior art rather than inventing a parallel runtime data API.                           |
| `lambda/shared/mcp/graph-writer.js` and REST handlers such as `lambda/projects/index.js` operate on Gremlin traversal sources.                                           | Moving only the MCP connection factory is insufficient. REST reads/writes must also use named repository operations.   |
| `frontend/src/services/auth.ts` configures Amplify/Cognito and exposes Cognito-specific identity/token fields.                                                           | Introduce an authentication facade and normalize server-side identity; changing a login URL is insufficient.           |
| Application events use `ws-fanout.js`/`lambda/ws-*`; collaborative documents use `lambda/yjs-server`.                                                                    | Preserve two transports and their separate durability/authorization contracts.                                         |
| `lambda/agentcore/test/local-copilot.js` contains the working local driver and output/session handling, deliberately outside production registries.                      | Extract reusable behavior into a production driver only after hosted credential and sandbox contracts are implemented. |
| `lambda/agentcore/native-turn.js` currently permits only Claude for native methodology execution.                                                                        | Governed-stage Copilot support does not establish native-methodology Copilot parity.                                   |
| The local UI already shares intent fields, structured answers, artifact cards and transcripts with production.                                                           | Continue reusing production components; do not extend the demonstration UI into a competing dashboard.                 |

Preserve the published checkpoint, any later local edits, private run histories, retained task worktrees, authentication state and local services. Starting from this checkpoint does not authorize resetting, migrating, restarting or deleting retained state.

## 3. Adapter design

### Composition and configuration

Add a provider composition root, with `aws` remaining the default for existing deployments. New Azure deployments select `azure` explicitly. Each deployment loads only its selected provider implementation.

Expose capabilities rather than pretending every provider supports every feature. Missing required configuration fails startup; unsupported operations return an explicit error. There is no automatic cloud, credential, model or storage fallback.

Capture the platform provider, adapter/schema version, workflow-host version, runtime profile and agent selection with each execution. Existing records without these fields retain their documented legacy AWS interpretation. Changing deployment settings must not retarget an existing execution.

The following are proposed interfaces, not a statement that every API is implemented. Final method names should reuse the established repository vocabulary.

| Interface                                        | Contract and examples                                                                                                                                                                                                |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ExecutionRepository`                            | Existing execution/stage/gate/output/receipt operations, including `claimStageAttempt`, conditional state transitions and atomic ownership checks. Split into focused subcontracts where callers need only a subset. |
| `MembershipRepository`                           | Membership changes, last-owner protection, user-deletion fences, roles and append-only audits committed together.                                                                                                    |
| `KnowledgeRepository`                            | Named artifact, discussion, provenance, coverage and traceability operations. No Gremlin source, SQL expression or arbitrary query crosses the boundary.                                                             |
| `BlobStore` / `WorkspaceSnapshots`               | Versioned read/write, scoped uploads/downloads, checksums, metadata and retention. Return opaque object/version references, not S3 or Azure-specific SDK objects.                                                    |
| `WorkflowControl`                                | Start, inspect, signal and cancel an execution using domain identifiers and idempotency keys. Vendor replay code stays behind separate workflow hosts.                                                               |
| `RuntimeHost`                                    | Dispatch commands, inspect/stop sessions, checkpoint and restore workspaces/conversations, and report capabilities. Expose opaque runtime handles, not AgentCore ARNs.                                               |
| `IdentityAdapter`                                | Browser sign-in/token acquisition and backend identity validation/normalization. Membership and platform authorization remain application-owned.                                                                     |
| `SecretStore` / `GrantSigner`                    | Versioned secret references and scoped signed grants. Keep the existing credential broker's binding, lease, rotation and revocation semantics.                                                                       |
| `RealtimePublisher` / `CollaborationCoordinator` | Application-event publication and document ownership/checkpointing respectively. Do not combine them into one generic WebSocket abstraction.                                                                         |
| `EnvironmentBuilder`                             | Build, inspect, scan and publish immutable tool/environment revisions, retaining the existing publication rules.                                                                                                     |

HTTP request normalization, scheduled triggers and telemetry are boundary integrations, not reasons to build a general-purpose cloud framework. Reuse shared request/response helpers and structured telemetry.

**Implementation placement:** keep contracts and reusable domain code under the existing shared-library boundary; place AWS/Azure/local adapters in provider subdirectories or beside their owning service. Keep compatibility exports for current callers. Shared production modules must not import sibling Lambda workspaces. Avoid a repository-wide directory rename.

Use the backend's existing JavaScript ESM style with explicit JSDoc contracts and validation; retain TypeScript for frontend interfaces. Add provider conformance tests and dependency-boundary checks. AWS SDK imports, Lambda event assumptions and import-time AWS clients must eventually be confined to AWS boundaries, except explicitly selected AWS integrations.

### Durable execution needs a distinct boundary

Do not attempt to run the existing async Lambda orchestrator unchanged behind an Azure-shaped `ctx`.

Extract shared deterministic planning, stage/lane transitions, gate rules, sensor decisions and delivery decisions. Keep thin AWS and Azure workflow hosts around those decisions. The AWS host uses its existing durable steps/callbacks; the Azure host uses Durable Functions activities, external events and durable timers.

All external effects, clocks, random identifiers, database access and network calls belong in the host's supported activity/step boundaries. Do not introduce a new workflow language or move methodology logic into two implementations.

Keep existing AWS workflow versions available for in-flight histories. Adapter extraction must not silently change persisted step names/order or replay an old execution through a new implementation.

## 4. Proposed Azure deployment

These are recommendations for the implementation, not provisioned resources.

| Platform capability                                | Proposed Azure implementation                                                                                                                                                                                                                                                                            |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API/business-service hosting                       | Azure Functions HTTP/activity entry points around shared services; use Container Apps where a long-lived service is required.                                                                                                                                                                            |
| Durable orchestration                              | Azure Durable Functions with a pinned, supported Node programming model and storage backend. External events represent human answers and worker completion, not direct browser access to durable management endpoints.                                                                                   |
| Agent execution                                    | Azure Container Apps custom-container dynamic sessions, subject to runtime compatibility and regional/API validation. These provide stronger isolation than simply putting untrusted agents in the API container.                                                                                        |
| Operational state, membership and audits           | Azure Database for PostgreSQL, using transactions, explicit constraints and locking/serializable retries where required.                                                                                                                                                                                 |
| Knowledge/traceability                             | A PostgreSQL-backed `KnowledgeRepository`: canonical documents plus indexed node/edge relationships and bounded traversals. Preserve the logical graph and provenance rather than the Gremlin protocol. Validate the query catalog and performance before committing the schema.                         |
| Attachments, reports, catalog bodies and snapshots | Azure Blob Storage, with version/checksum-aware references and narrowly scoped access.                                                                                                                                                                                                                   |
| User identity                                      | One Microsoft Entra workforce tenant, including invited guests, using MSAL/OIDC rather than Cognito. Accept only the configured tenant's valid API tokens; guest access does not permit arbitrary tenant issuers. Multi-tenant workforce and Entra External ID are outside the first deployment profile. |
| Application progress/notifications                 | Azure Web PubSub behind the realtime adapter, preserving application event shapes and authorized channel membership.                                                                                                                                                                                     |
| Collaborative editing                              | The existing Yjs service on Container Apps. Adapt ownership/fenced leases and persisted checkpoints to PostgreSQL/Blob; Web PubSub is not a replacement for the Yjs server.                                                                                                                              |
| Credentials and grants                             | Managed identities for trusted services, Azure Key Vault for secrets and signing keys, and the existing broker/grant semantics.                                                                                                                                                                          |
| Runtime/tool image builds and scans                | Azure Container Registry/ACR Tasks and Defender for Cloud's supported image findings, adapted to the existing build/scan/publish lifecycle. Validate licensing, scan completeness and qualification behavior.                                                                                            |
| Scheduled and attachment processing                | Functions timers, Event Grid and an appropriate retry/dead-letter transport. Match delivery semantics explicitly; Event Grid dead-letter storage is not automatically equivalent to an SQS queue.                                                                                                        |
| Web delivery/network protection                    | Blob-hosted SPA and a WebSocket-capable HTTPS routing layer such as Application Gateway v2; Front Door/CDN is an optional additional deployment decision. Verify the complete API/Yjs/Web PubSub routing and origin policy, not just HTTP page delivery.                                                 |
| Observability                                      | OpenTelemetry-compatible application instrumentation, Azure Monitor/Application Insights and Log Analytics.                                                                                                                                                                                              |

**Why PostgreSQL rather than a blanket DynamoDB/Neptune-to-Cosmos substitution?** Cosmos NoSQL transactional batches are limited to one logical partition in one container, whereas this application has wider atomic invariants. Cosmos Gremlin also does not support Gremlin bytecode, GraphSON v3 or graph transactions, and documents driver restrictions. The current code uses traversal objects through `DriverRemoteConnection`. A different endpoint will not preserve behavior.

PostgreSQL is the recommended Azure baseline, not a requirement to migrate AWS away from DynamoDB/Neptune. Keep execution and knowledge repositories semantically separate even if they share a physical Azure database. Do not make application behavior depend on a new cross-repository SQL transaction unavailable on AWS.

If Cosmos is an organizational requirement, record that before implementation and run a dedicated partition/query-contract feasibility study. Do not hide a storage redesign inside an SDK adapter or silently weaken atomicity. A PostgreSQL knowledge implementation likewise needs a complete query inventory and workload proof; it is not assumed to be a free graph migration.

## 5. Correctness and security requirements

| Area                | Required behavior                                                                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run ownership       | Check execution/run ID, stage attempt and mutation in the same transaction. A late worker or answer from before rewind/cancellation must not write.                                                                                                                                        |
| Delivery/retries    | Use durable idempotency records for dispatch, answers, artifact effects and provider delivery. Model at-least-once delivery; do not promise exactly-once cloud execution. Resolve ambiguous mutation outcomes instead of blindly retrying them.                                            |
| Callback delivery   | Persist accepted answers/completions and retry their durable signals through an inbox/outbox or equivalent reliable mechanism. Handle duplicates and answers arriving before the orchestrator begins waiting.                                                                              |
| Canonical state     | Process state drives scheduling. Artifact Markdown remains canonical where it is today; derived graph projections remain rebuildable. Preserve canonical entities, authored edges and history that are not projections.                                                                    |
| Identity            | Map validated `(issuer, subject)` identities to stable application users. Validate API audience, tenant/issuer, signature and expiry; Entra APIs receive API access tokens, not ID tokens or Microsoft Graph tokens. Never auto-link accounts by email alone.                              |
| Authorization       | Preserve platform-admin versus per-space roles, consistent membership reads, last-owner/deletion protections and current scope checks on edits and gates. Hiding controls is not authorization.                                                                                            |
| Copilot credentials | Hosted authentication must use a supported, organization-approved user or service identity flow. Do not copy the developer's `copilot-home`, reuse repository OAuth implicitly, or bake tokens into images. Application Entra sign-in is separate from Copilot entitlement/authentication. |
| Runtime trust       | Isolate agent workloads from control-plane identities and data access. Preserve signed grants scoped to space/intent/execution/stage/attempt and revocation checks. A grant is not an independent sandbox boundary or protection from code that can already read it.                       |
| Ephemeral compute   | Custom-container sessions are destroyed on expiry/stop. Checkpoint the workspace and conversation before reporting a parked/completed state; restore into a fresh isolated session and verify conversation continuity. Do not assume AgentCore warm-session storage behavior.              |
| Native workspaces   | Validate full filesystem/conversation persistence for the native engine. Blob snapshots may cover an initial subset; persistent-volume-dependent features require a compatible runtime/storage profile before being advertised.                                                            |
| Realtime            | Persist first; events remain refresh hints, not the source of truth. Preserve token refresh, reconnect, scoped subscriptions, viewer restrictions and fenced Yjs ownership. Recover document state before accepting edits.                                                                 |
| Costs               | Keep Copilot credits/usage separate from Bedrock or Azure model pricing and infrastructure costs. Unknown costs stay unknown. Quotas, timeouts and soft caps are not hard spending guarantees.                                                                                             |

## 6. Implementation sequence

Each milestone is reviewable independently. Dependencies below express real prerequisites, not a request to launch parallel agents or create pull requests now. These are target exit conditions, not completed milestones.

| Milestone                                 | Work and main locations                                                                                                                                                                                                                                         | Dependency and exit condition                                                                                                                                                                                                                     |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M0 - Compatibility decisions**          | Inventory all cloud call sites and semantic graph queries. Confirm PostgreSQL schema/locking and graph-query approach; prove the Azure replay and sandbox/session model; select hosted Copilot authentication, identity tenant type, region and network policy. | First. Written decisions and bounded proofs resolve storage, replay, identity and runtime risks before broad extraction. Any live-cloud proof requires separate authorization/budget.                                                             |
| **M1 - Contracts and AWS compatibility**  | Add composition/capabilities and shared contracts. Wrap current process/membership/blob/secret/runtime/realtime owners; normalize HTTP identity; extract shared orchestration decisions. Preserve current exports and AWS infrastructure addresses.             | M0. AWS behavior and existing replay histories remain supported; conformance tests cover ownership and error contracts. Local proof and shared UI still work.                                                                                     |
| **M2 - Azure foundation and persistence** | Add a separate Azure Terraform root/state; networking, identities, PostgreSQL, Blob, Key Vault and host scaffolding. Implement execution, membership, catalog and knowledge repositories. Migrate REST graph queries as well as engine-data operations.         | M1. Existing API contracts can create/read spaces, intents and artifacts under real Entra authorization without any required AWS service.                                                                                                         |
| **M3 - Real Azure execution slice**       | Implement Azure workflow/runtime hosts, checkpoint restore, worker callback delivery and production Copilot driver/auth/output handling. Reuse `run-stage`, broker contracts and engine-owned Git operations.                                                   | M2. A real goal runs through plan, human approval, isolated implementation, artifact/output and review; worker destruction and control-plane restart do not lose the parked conversation. This is a pilot slice, not full-platform completion.    |
| **M4 - Full dashboard and collaboration** | Wire the existing production React app to provider-neutral auth/API/realtime services. Port Yjs leases/checkpoints, discussions, attachments, permissions and user/admin surfaces. Keep provider capabilities explicit for externally managed user lifecycle.   | M2; integrate the M3 execution slice. Two independently authenticated users can collaborate and review with persistent history; viewers cannot mutate; no preview participants or fake context providers.                                         |
| **M5 - Remaining platform parity**        | Complete multi-lane/multi-repository workflows, rewind/cancel/recovery, Git/tracker delivery, native methodology, immutable environments/tools, scoped custom MCP/broker access, notifications/maintenance, audits and operational telemetry.                   | M3 and M4. A feature matrix has verified support, an approved equivalent, or an explicitly unsupported optional integration. Native Copilot requires its own lifecycle implementation/qualification; governed-stage support alone does not count. |
| **M6 - Migration and resilience**         | Add versioned export/import, identity mapping, source-bound execution handling, backup/restore, fault injection, capacity checks and AWS regression checks.                                                                                                     | M5. Restore/migration rehearsal and replay/concurrency/security acceptance pass. No automatic movement of active executions across workflow engines.                                                                                              |
| **M7 - Controlled Azure release**         | Publish deployment/operations guides, supported versions/capabilities and cost/retention controls. Roll out to a separately approved Azure environment, validate, then broaden access.                                                                          | M6. Full Azure acceptance is demonstrated with no required AWS resources, and rollback has been rehearsed.                                                                                                                                        |

### Delivery boundaries

Keep the current AWS Terraform root and resource addresses unchanged during initial extraction. Add an Azure root with its own remote state and provider lockfiles; do not put both clouds into one large conditional resource tree. Reuse artifact/image interfaces rather than cloud-specific resource IDs.

Use separate deployment jobs and workload-identity federation for Azure automation. Restrict destructive infrastructure steps to explicit operator approval. Pin SDKs, API versions and runtime image digests; do not rely on an undocumented preview capability as a production requirement.

Keep the existing dashboard as the only full application UI. The local task panel and collaboration preview remain clearly marked development surfaces and stay out of production bundles.

## 7. Acceptance matrix

The same domain contract tests should run against AWS and Azure adapters where applicable. Local PostgreSQL, DynamoDB Local, Gremlin and Azurite can exercise subsets, but do not prove Entra, durable replay, cloud IAM, hosted isolation or managed realtime parity.

| Acceptance area         | Required evidence                                                                                                                                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS compatibility       | Existing targeted suites and AWS replay/upgrade fixtures remain valid; no destructive infrastructure rename; older executions stay on their original host/version.                                                           |
| Atomicity               | Races between rewind/cancel and worker writes fail safely; concurrent last-owner removals cannot orphan a space; membership/audit changes commit together.                                                                   |
| Durable workflow        | Kill/restart hosts during dispatch, before/after gate completion and during retries. Duplicate, stale and early signals do not cause duplicate work or unauthorized transitions.                                             |
| Runtime recovery        | Destroy a worker after parking, rotate its credentials, restore into a new session and resume the same conversation with its correct workspace and pinned configuration.                                                     |
| Identity and isolation  | Wrong tenant/audience, expired tokens, cross-space IDs, viewer writes, retired grants and removed credentials are denied. No credentials enter logs, browser responses, snapshots or published artifacts.                    |
| Collaboration           | Two real browser identities edit concurrently, reconnect and recover persisted content; permission revocation and ownership transfer do not admit stale writes or duplicate document initialization.                         |
| Artifacts and uploads   | Large allowed uploads, scoped download expiry, version conflicts, duplicate object events, orphan cleanup and authored/derived graph round trips behave correctly.                                                           |
| Actual development work | Supported repositories run the normal production toolchain in isolated workers, with engine-produced diff/check evidence. Unsupported tools and limits are rejected before approval, not discovered after a misleading plan. |
| Managed environments    | Build/scan/qualification failures block publication; existing intents stay pinned when newer environments are published.                                                                                                     |
| Usage and operations    | Provider-specific usage remains honest; durable waits release active compute as intended; logs correlate by execution/stage/attempt; backup restoration is demonstrated.                                                     |
| Azure-only operation    | Test deployment has no AWS credentials and required flows succeed with AWS endpoints denied. Explicitly enabled external AWS integrations are separately identified, not hidden exceptions.                                  |

Use existing Vitest/frontend/tooling suites and introduce focused adapter contract suites alongside them. Add real-cloud acceptance only for behavior that local substitutes cannot establish. Security review and deployment threat-model review are release gates, not claims that planning has validated isolation.

## 8. Migration, compatibility and rollback

Start with a fresh Azure environment; deploying a new backend and migrating existing data are separate activities.

Export/import manifests must be versioned and preserve stable application IDs, timestamps, authored content, provenance, audit history, pinned workflow/environment versions and object checksums. Rebuild only documented projections. Reauthorize identity/provider/model connections and rotate grants; never export plaintext credentials or copy a local credential home.

Do not transfer live durable histories between Lambda and Azure. Existing runs remain bound to their original provider/host; drain or cancel them explicitly before a cutover. Historical local runs can be imported as historical records, not fabricated resumable Azure executions.

Keep AWS deployments available during a pilot. Route only new, explicitly selected work to Azure. Rollback redirects new work and drains or stops Azure work deliberately; it does not silently replay Azure jobs on AWS or dual-write state between clouds.

Retain snapshots/backups and treat worktree/volume cleanup as a separate user-approved operation. A failed migration must leave the source deployment and local work intact.

## 9. Resolved decisions and deployment prerequisites

The user previously approved code implementation, the single-tenant workforce identity profile and per-user Copilot authorization. The recommended PostgreSQL design is the implementation baseline, subject to the M0 technical compatibility proofs.

The user has deferred cloud qualification. The following configuration and operational approvals remain necessary if live provisioning or validation is authorized later:

- Azure tenant, subscription, region, environment ownership, budget and private-network/egress requirements.
- Entra application registrations, API audience/scopes, invited-guest onboarding and administrator-approved role mappings.
- GitHub application configuration and organization approval for the selected supported per-user Copilot flow. Each user must authorize their account; no organization-level identity or existing local credential home is substituted.
- Any newly identified organizational database mandate that conflicts with PostgreSQL; surface it before changing the approved architecture.
- Whether Azure-hosted model inference is also required. The initial agent is Copilot; Azure infrastructure support does not itself require another inference provider.
- Required native-methodology/agent combinations, runtime isolation level, workspace retention and recovery objectives.
- Required managed-environment scanning policy and licensing, customer MCP integrations, and which optional AWS-only integrations must remain available.
- Whether existing data must migrate in the initial rollout; full AWS-to-Azure live-execution migration is not assumed.

The planning phase performed no Azure provisioning, application code edits, dependency installation, inference, or existing-service restart. The decision to resume local implementation leaves the deployment prerequisites and approval gates above in place.

## 10. References and evidence

Repository evidence links below refer to the original inspected baseline. The published code checkpoint also contains the local Copilot/UI and Azure adapter work; use [HANDOFF.md](HANDOFF.md) and the [implementation guide](docs/development/azure-platform.md) for its actual status.

- [Architecture](https://github.com/aws-samples/sample-collaborative-ai-dlc/blob/ce3749d42e444f812ddf6dd10670e773d1fbee42/docs/concepts/architecture.md) and [AWS service inventory](https://github.com/aws-samples/sample-collaborative-ai-dlc/blob/ce3749d42e444f812ddf6dd10670e773d1fbee42/docs/concepts/aws-services.md).
- [Durable orchestrator](https://github.com/aws-samples/sample-collaborative-ai-dlc/blob/ce3749d42e444f812ddf6dd10670e773d1fbee42/lambda/v2-orchestrator/index.js), [process store](https://github.com/aws-samples/sample-collaborative-ai-dlc/blob/ce3749d42e444f812ddf6dd10670e773d1fbee42/lambda/shared/v2-process-store.js), [membership transactions](https://github.com/aws-samples/sample-collaborative-ai-dlc/blob/ce3749d42e444f812ddf6dd10670e773d1fbee42/lambda/shared/space-membership.js), and [engine-data semantic operations](https://github.com/aws-samples/sample-collaborative-ai-dlc/blob/ce3749d42e444f812ddf6dd10670e773d1fbee42/lambda/shared/engine-data-ops.js).
- [Azure Cosmos transactional-batch scope](https://learn.microsoft.com/en-us/azure/cosmos-db/transactional-batch) and [Gremlin compatibility/unsupported features](https://learn.microsoft.com/en-us/azure/cosmos-db/gremlin/support).
- [Azure Database for PostgreSQL](https://learn.microsoft.com/en-us/azure/postgresql/overview).
- [Durable orchestrator constraints](https://learn.microsoft.com/en-us/azure/durable-task/common/durable-task-code-constraints) and [external events](https://learn.microsoft.com/en-us/azure/durable-task/common/durable-task-external-events).
- [Container Apps dynamic sessions](https://learn.microsoft.com/en-us/azure/container-apps/sessions) and [custom-container lifecycle](https://learn.microsoft.com/en-us/azure/container-apps/sessions-custom-container).
- [Entra access-token validation](https://learn.microsoft.com/en-us/entra/identity-platform/access-tokens) and [Copilot authentication options](https://github.com/github/copilot-sdk/blob/main/docs/auth/authenticate.md). SDK authentication support must be checked against the selected CLI/SDK version before implementation.
- [Azure Web PubSub](https://learn.microsoft.com/en-us/azure/azure-web-pubsub/overview) and [Application Gateway WebSocket behavior](https://learn.microsoft.com/en-us/azure/application-gateway/application-gateway-websocket). WebSocket content is not inspected by WAF after upgrade.
