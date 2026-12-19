# Intent Release variables

Use this reference for the **Intent Release** GitHub Actions workflow
(`.github/workflows/intent-release.yml`). **Preparing a candidate requires
no custom variables or Azure credentials.** Publication and maintenance
use GitHub Actions configuration variables at two different scopes.

## Repository switches

Set these at repository scope so the workflow can evaluate them before
selecting an environment. Leave each switch unset until its stages are
authorized. Use the literal value `true` to enable it.

| Repository variable         | What it enables                                                                 |
| --------------------------- | ------------------------------------------------------------------------------- |
| `INTENT_RELEASES_ENABLED`   | All manual stages after `prepare`, subject to the two additional switches below |
| `INTENT_ACTIVATION_ENABLED` | `activate` also requires this switch and restricted worker egress               |
| `INTENT_ROLLBACK_ENABLED`   | `rollback` also requires this switch                                            |

Before enabling publication, configure the private runner with labels
`self-hosted`, `linux`, `x64` and `intent-release`. Protect each environment
below with default-branch restrictions and independent reviewers. Configure
Entra federation for the identities that use each environment. The workflow
requests an OIDC assertion at run time. Keep credentials out of variables and
bindings.

## Select a stage and target

Dispatch on the default branch. Supply `stage` and, for every stage except
`prepare`, the numeric `candidate_run_id` of the **target's successful
preparation run** from this workflow, repository and default branch. The
workflow selects the artifact for that run attempt and derives
`INTENT_CANDIDATE_REVISION` itself. A default-branch change to
the approved npm catalog also starts `prepare` automatically.

| Stage                                                                    | Protected GitHub environment | Target candidate                                                         | `INTENT_RELEASE_FROM`                                                        |
| ------------------------------------------------------------------------ | ---------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `prepare`                                                                | None                         | Builds the default-branch revision                                       | Omit                                                                         |
| `worker`                                                                 | `intent-worker`              | New release at the current default-branch revision                       | Omit                                                                         |
| `applications`                                                           | `intent-applications`        | Same candidate as `worker`                                               | `initial` for the first deployment, then the current release's manifest hash |
| `readiness`, `drain`, `smoke-stopped`, `smoke-isolation`, `smoke-active` | `intent-maintenance`         | Current committed release                                                | Current manifest hash                                                        |
| `activate`                                                               | `intent-activation`          | Current committed release                                                | Current manifest hash                                                        |
| `rollback`                                                               | `intent-rollback`            | Verified predecessor, or last completed release if an upgrade is pending | Outgoing or pending release's manifest hash                                  |

Maintenance, activation and rollback can select an earlier revision.
The workflow retains candidate artifacts for seven days. Only `drain`
can proceed after the artifact expires. It still requires the preparation
run ID and a verified journal anchor.

All [smoke checks](azure-platform.md#live-deployment-smoke-checks) require
the latest trusted journal anchor and an idle deployment. `smoke-stopped`
and [`smoke-isolation`](azure-platform.md#worker-isolation-and-restricted-egress-qualification)
require closed admission and stopped sites. Only `smoke-isolation` creates
and retires a temporary session in the restricted pool. `smoke-active`
requires the approved release to admit work and the hosts, including any
bound dashboard API, to be running. These stages leave site state and
admission unchanged.

## Protected environment variables

Set these five variables on **each protected environment** in the table.
Use the target release's
saved Terraform outputs. Copy the JSON value of the named output, for example
`terraform -chdir=infra/azure output -json intent_deployment`. Keep the
original binding with each release receipt so a later infrastructure change
cannot replace the values needed for recovery.

| Variable                 | Value and source                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `INTENT_RELEASE_BINDING` | Full `intent_worker_publication` JSON for `worker`. Full `intent_deployment` JSON for every other protected stage.                        |
| `AZURE_TENANT_ID`        | Exact `tenant_id` from that binding.                                                                                                      |
| `AZURE_SUBSCRIPTION_ID`  | Exact `subscription_id` from that binding.                                                                                                |
| `AZURE_CLIENT_ID`        | Binding's `client_id`. This is the image publisher for `worker` and the deployer for the remaining stages.                                |
| `INTENT_APPROVED_SHA256` | Independently approved SHA-256 of the target's exact `release.json` bytes. The preparation summary lists this alongside the catalog hash. |

### Additional variables by stage

| Variable                     | When required                                                                                                               | Value and source                                                                                                                                     |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INTENT_APPROVED_NPM_SHA256` | `worker` and `applications` only                                                                                            | Independently approved SHA-256 of `npm-approval.json`. Compare the preparation summary with `npm run intent:npm -- verify` on the reviewed checkout. |
| `INTENT_RELEASE_FROM`        | All protected stages except `worker`                                                                                        | Use the source value in the stage table. Keep the original source on a retry.                                                                        |
| `INTENT_DRAIN_BINDING`       | `applications` when the deployment binding includes `drain_client_id`, plus all maintenance, activation and rollback stages | Full `intent_drain` Terraform output. The workflow reads the separate verifier's client ID here. Keep `AZURE_CLIENT_ID` set to the deployer.         |
| `INTENT_JOURNAL_ANCHOR`      | Every maintenance, activation and rollback stage and each drain-verified `applications` update after the first              | Copy only the latest trusted receipt's `journal_anchor` JSON object, including `version` and `chain_sha256`. Omit for the first deployment.          |
| `INTENT_SOURCE_BINDING`      | Every `rollback` and a drain-verified `applications` upgrade that changes workers                                           | Saved `intent_deployment` JSON of the outgoing or pending release. For a same-worker ZIP upgrade the target binding suffices.                        |

Use 64 lowercase hexadecimal characters for the approval and source hashes,
without a `sha256:` prefix. The catalog hash is also recorded in the
version 2 manifest's `npm_approval_sha256` field.
The image's `worker_digest` and the worker's
`runtime_version` are separate [pool settings](azure-platform.md#private-intent-pool-and-release).
New publications require a version 2 manifest. The npm approval can stay
unchanged while the catalog bytes stay identical. Version 1 releases remain
eligible for maintenance and rollback under their original manifest and
journal checks.

If the dashboard is enabled, its [API setting](azure-platform.md#creating-and-starting-hosted-intents)
`INTENT_RELEASE_SHA256` must match the target manifest for readiness,
activation and rollback. Configure it on the API separately from the workflow approvals.

## Check settings locally

Use the [offline deployment preflight](azure-platform.md#offline-deployment-preflight)
to check a proposed environment against the approved candidate before dispatch.
For example, run `npm run azure:preflight -- intent worker /private/intent-candidate`
with the publisher's settings, then check `applications` with the deployer's
settings. The command reads local variables only. It does not change GitHub or Azure.

## Example upgrade and rollback

For a worker upgrade from **A** to **B**, save A's deployment binding and
journal anchor before changing the pool. After draining A, publish B using
B's run ID, approvals and target binding. For `applications`, set
`INTENT_RELEASE_FROM` to A's manifest hash and `INTENT_SOURCE_BINDING` to
A's deployment binding.

After a successful deployment, retain the returned anchor independently
and update the protected environments that need it. To roll back B,
select A's run ID, approved manifest hash and target binding. Use B's
manifest hash and deployment binding as the source, even if B was only
partly deployed. Save the rollback receipt and follow the
[separate activation procedure](azure-platform.md#hosted-intent-drain-activation-and-rollback).
