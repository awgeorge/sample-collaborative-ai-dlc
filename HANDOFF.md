# Azure adapter migration handoff

**Paused at the user's request on 2026-12-17 to conserve credits. Do not auto-resume.**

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
revision. The checkout includes the new adapter modules and additive PostgreSQL
migrations through `019-user-retirement.sql`; cloning does not apply migrations
or start services.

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

- Provider composition/capabilities and immutable execution-provider binding,
  retaining legacy AWS interpretation and avoiding fallback to AWS.
- PostgreSQL execution ownership/attempt fences, human-answer persistence,
  outbox/receipt/usage/conversation records, membership/audits and scoped data.
- Existing dashboard APIs for spaces, drafts, settings, discussions, files,
  artifacts/history/editing, stored execution detail/transcripts/audits, directory,
  access requests and supported member/account lifecycle.
- Artifact, code-file, question/steering, discussion and captured-delivery graph
  evidence with source/revision/lane identities; project knowledge and learning
  rules; bounded projections and inactive historical transfer.
- Catalog authoring, immutable pins, release registry/channels/custom-fork
  decisions and loopback-only reviewed-bundle publication tooling.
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
not delete an Entra identity; stored PR history is not live delivery integration.

## Unfinished code versus deferred cloud checks

**Missing or incomplete code:**

- Azure durable workflow host, production isolated-worker bootstrap/dispatch,
  workspace checkpoint/recovery and end-to-end hosted agent execution.
- Remaining worker blob/realtime namespaces, runtime MCP/assist,
  derivation/enrichment and controller-wide graph mutations.
- Canonical gate-answer/Quorum paths and durable signal integration.
- Execution-integrated release selection, upstream import/build orchestration
  and hosted release publication.
- Intent/gate attachments and remaining lifecycle/API parity.
- Managed environments, native methodology, complete multi-lane/Git/tracker
  delivery/recovery and associated operational controls.
- AWS extraction, complete data/identity migration, operational backup/restore,
  resilience/capacity rehearsals and full deployment/release wiring.

**Implemented components still needing actual configuration/qualification:**

Entra browser/API identity, per-user OAuth/Copilot entitlement, Key Vault,
Blob/Web PubSub and network behavior, infrastructure and managed service
integration. Local tests and mocked Terraform plans do not establish this.

The runtime isolation proof is particularly important: pool-wide management
credentials must not reach agent workers, worker identity/egress must meet the
intended boundary, and checkpoint/resume must survive worker destruction.

## First unresolved architecture decision

**The user has not selected an option. No permission expansion is approved.**

Current `lambda/shared/gateway-grant.js::normalizeGatewayScope` forbids
`orchestratorRunId` on execution-mode grants. PostgreSQL controller mutations
need authority bound to the captured run. Reading whichever run is current and
substituting that ID would let a stale worker act with newer authority.

The implementation agent proposed:

- A new, explicitly versioned run-scoped execution grant with limited
  operations, atomic run checks and legacy AWS compatibility; or
- Keeping controller-only mutations in trusted workflow activities rather
  than exposing them to the worker endpoint.

Resolve this with the owner before extending those writes. Keep unsupported
mutations fail-closed in the meantime. Do not weaken existing AWS grant rules.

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

Latest reports before the stop:

| Scope | Last reported result |
|---|---|
| Platform contract suite | 188 passed |
| Focused AWS/runtime/question regression suite | 264 passed |
| Earlier complete backend run | 12,187 passed; 5 skipped; 2 todo |
| Release/tooling run | 418 passed |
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

When the next owner authorizes work, first inspect the published checkpoint and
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

Implementation has been explicitly stopped. A successor must obtain a fresh
instruction before resuming; handoff does not authorize spending another
person's credits or automatically switching accounts.
