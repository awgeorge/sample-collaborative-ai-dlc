# The first image must be publishable before a pool or any Function Apps exist.
variable "quorum_worker_publisher" {
  description = "Optional dedicated federated service principal for worker image publication. Supply its application client ID and service principal object ID."
  type = object({
    client_id = string
    object_id = string
  })
  default = null
  validation {
    condition = var.quorum_worker_publisher == null ? true : (
      alltrue([for id in values(var.quorum_worker_publisher) : can(regex("(?i)^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$", id))]) &&
      lower(var.quorum_worker_publisher.client_id) != lower(var.deployer_client_id) &&
      lower(var.quorum_worker_publisher.object_id) != lower(var.deployer_object_id)
    )
    error_message = "Use valid UUIDs for a dedicated publisher distinct from the application deployer."
  }
}

locals {
  quorum_registry = {
    subscription_id = var.subscription_id
    tenant_id       = var.tenant_id
    prefix          = var.name
    registry_id     = azurerm_container_registry.runtime.id
    login_server    = azurerm_container_registry.runtime.login_server
  }
  quorum_runtime_identities = concat(
    [azurerm_user_assigned_identity.control, azurerm_user_assigned_identity.broker],
    values(azurerm_user_assigned_identity.quorum),
    values(azurerm_user_assigned_identity.quorum_pull),
    values(azurerm_user_assigned_identity.intent_pull),
    values(local.intent_identities)
  )
}

# The foundation uses legacy registry RBAC, including AcrPull on the pool.
# AcrPush is registry-wide. Only the dedicated publisher receives it.
resource "azurerm_role_assignment" "quorum_publisher" {
  for_each             = var.quorum_worker_publisher == null ? toset([]) : toset(["Reader", "AcrPush"])
  scope                = azurerm_container_registry.runtime.id
  role_definition_name = each.key
  principal_id         = var.quorum_worker_publisher.object_id
  principal_type       = "ServicePrincipal"
  lifecycle {
    precondition {
      condition = (
        !contains([for identity in local.quorum_runtime_identities : lower(identity.principal_id)], lower(var.quorum_worker_publisher.object_id)) &&
        !contains([for identity in local.quorum_runtime_identities : lower(identity.client_id)], lower(var.quorum_worker_publisher.client_id))
      )
      error_message = "The publisher must not be a runtime or image pull identity."
    }
  }
}

resource "azurerm_role_assignment" "quorum_release_reader" {
  count                = var.quorum_worker_publisher != null && (length(local.quorum_apps) > 0 || length(local.intent_apps) > 0) ? 1 : 0
  scope                = azurerm_container_registry.runtime.id
  role_definition_name = "AcrPull"
  principal_id         = var.deployer_object_id
}

output "quorum_worker_publication" {
  description = "Non-secret worker publisher binding for an independently approved release."
  value = var.quorum_worker_publisher == null ? null : merge(local.quorum_registry, {
    client_id = var.quorum_worker_publisher.client_id
  })
  depends_on = [azurerm_role_assignment.quorum_publisher, azurerm_private_endpoint.services]
}

# Keep release state outside the runtime containers covered by control_blobs.
# Journal versions share the foundation's private, keyless storage and retention.
resource "azurerm_storage_container" "quorum_releases" {
  count                 = length(local.quorum_apps) > 0 ? 1 : 0
  name                  = "quorum-releases"
  storage_account_id    = azurerm_storage_account.artifacts.id
  container_access_type = "private"

  # Disabling the hosts or replacing the account must not discard history.
  lifecycle {
    prevent_destroy = true
  }
}

# The publisher lists and reads versions and conditionally overwrites one
# blob. Storage Blob Data Contributor also grants deletion and is too broad.
resource "azurerm_role_definition" "quorum_journal" {
  count             = length(local.intent_apps) > 0 || length(local.quorum_apps) > 0 ? 1 : 0
  name              = "${var.name} Quorum journal writer"
  scope             = azurerm_resource_group.platform.id
  assignable_scopes = [azurerm_resource_group.platform.id]
  permissions {
    actions = []
    data_actions = [
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write",
    ]
  }
}

resource "azurerm_role_assignment" "quorum_releases" {
  count              = length(azurerm_storage_container.quorum_releases)
  scope              = azurerm_storage_container.quorum_releases[0].id
  role_definition_id = azurerm_role_definition.quorum_journal[0].role_definition_resource_id
  principal_id       = var.deployer_object_id
  principal_type     = "ServicePrincipal"
  lifecycle {
    precondition {
      condition = (
        !contains([for identity in local.quorum_runtime_identities : lower(identity.principal_id)], lower(var.deployer_object_id)) &&
        !contains([for identity in local.quorum_runtime_identities : lower(identity.client_id)], lower(var.deployer_client_id))
      )
      error_message = "Release history requires a deployer distinct from the runtime and pull identities."
    }
  }
}

# Configure after hub initialization or with managed first-start resources. Listing
# dynamic sessions requires pool data-plane access. Do not give that access
# to the publisher, controller or Terraform deployer.
variable "quorum_drain_verifier" {
  description = "Optional dedicated verifier for Quorum release checks and managed admission."
  type = object({
    client_id = string
    object_id = string
  })
  default = null
  validation {
    condition = var.quorum_drain_verifier == null ? true : (
      var.quorum_applications != null &&
      alltrue([for id in values(var.quorum_drain_verifier) : can(regex("(?i)^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$", id))]) &&
      lower(var.quorum_drain_verifier.client_id) != lower(var.deployer_client_id) &&
      !contains([lower(var.deployer_object_id), lower(var.postgres_admin_object_id)], lower(var.quorum_drain_verifier.object_id)) &&
      (var.quorum_worker_publisher == null ? true : (
        lower(var.quorum_worker_publisher.client_id) != lower(var.quorum_drain_verifier.client_id) &&
        lower(var.quorum_worker_publisher.object_id) != lower(var.quorum_drain_verifier.object_id)
      ))
    )
    error_message = "Use a dedicated Quorum drain verifier separate from database administration and release identities."
  }
}

locals {
  quorum_drain = var.quorum_drain_verifier != null && length(local.quorum_apps) > 0
}

variable "quorum_activation" {
  description = "Opt in to guarded Quorum activation. Initialize the hub only for a new deployment."
  type = object({
    initialize_hub = optional(bool, false)
  })
  default = null
  validation {
    condition     = var.quorum_activation == null || (var.quorum_host != null && var.quorum_applications != null && var.quorum_drain_verifier != null && var.quorum_worker_publisher != null)
    error_message = "Managed Quorum activation requires private hosts, a publisher and a dedicated drain identity."
  }
}

locals {
  quorum_activation = var.quorum_activation != null && local.quorum_drain
  quorum_initialize = local.quorum_activation && try(var.quorum_activation.initialize_hub, false)
  quorum_queues     = local.quorum_initialize ? toset(concat(["workitems"], [for index in range(var.quorum_host.partition_count) : format("control-%02d", index)])) : toset([])
}

# A missing table or queue is never evidence of an empty task hub. Existing
# deployments retain their current inventory without adopting it into state.
resource "azurerm_storage_queue" "quorum" {
  for_each           = local.quorum_queues
  name               = "${lower(var.quorum_host.hub_name)}-${each.key}"
  storage_account_id = azurerm_storage_account.quorum["jobs"].id
  lifecycle { prevent_destroy = true }
  depends_on = [azurerm_private_endpoint.quorum_host, azurerm_private_dns_zone_virtual_network_link.quorum_host]
}

resource "azurerm_storage_table" "quorum_instances" {
  count              = local.quorum_initialize ? 1 : 0
  name               = "${var.quorum_host.hub_name}Instances"
  storage_account_id = azurerm_storage_account.quorum["jobs"].id
  lifecycle { prevent_destroy = true }
  depends_on = [azurerm_private_endpoint.quorum_host, azurerm_private_dns_zone_virtual_network_link.quorum_host]
}

resource "azurerm_role_assignment" "quorum_drain_instances" {
  depends_on           = [azurerm_storage_table.quorum_instances, azurerm_storage_queue.quorum]
  count                = local.quorum_drain ? 1 : 0
  scope                = "${azurerm_storage_account.quorum["jobs"].id}/tableServices/default/tables/${var.quorum_host.hub_name}Instances"
  role_definition_name = "Storage Table Data Reader"
  principal_id         = var.quorum_drain_verifier.object_id
  principal_type       = "ServicePrincipal"
  lifecycle {
    precondition {
      condition = (
        !contains([for identity in local.quorum_runtime_identities : lower(identity.principal_id)], lower(var.quorum_drain_verifier.object_id)) &&
        !contains([for identity in local.quorum_runtime_identities : lower(identity.client_id)], lower(var.quorum_drain_verifier.client_id))
      )
      error_message = "The drain verifier must be separate from runtime and image pull identities."
    }
  }
}

# Inventory and metadata require queues/read. Scope Reader to the dedicated
# queue service. No message DataActions, storage account keys or other hosts.
resource "azurerm_role_assignment" "quorum_drain_queues" {
  count                = local.quorum_drain ? 1 : 0
  scope                = "${azurerm_storage_account.quorum["jobs"].id}/queueServices/default"
  role_definition_name = "Reader"
  principal_id         = var.quorum_drain_verifier.object_id
  principal_type       = "ServicePrincipal"
  depends_on           = [azurerm_role_assignment.quorum_drain_instances]
}

resource "azurerm_role_assignment" "quorum_drain_sessions" {
  for_each             = local.quorum_drain ? azurerm_role_assignment.quorum_executor : {}
  scope                = each.value.scope
  role_definition_name = "Azure ContainerApps Session Executor"
  principal_id         = var.quorum_drain_verifier.object_id
  principal_type       = "ServicePrincipal"
  depends_on           = [azurerm_role_assignment.quorum_drain_instances]
}

output "quorum_drain" {
  description = "Non-secret verifier binding for the Quorum deployment."
  value = !local.quorum_drain ? null : {
    prefix          = var.name
    subscription_id = var.subscription_id
    tenant_id       = var.tenant_id
    client_id       = var.quorum_drain_verifier.client_id
    hub_name        = var.quorum_host.hub_name
    partition_count = var.quorum_host.partition_count
    storage_account = azurerm_storage_account.quorum["jobs"].name
    database_host   = azurerm_postgresql_flexible_server.platform.fqdn
    database_name   = azurerm_postgresql_flexible_server_database.platform.name
    database_user   = "${var.name}-quorum-drain"
  }
  depends_on = [azurerm_role_assignment.quorum_drain_sessions, azurerm_role_assignment.quorum_drain_queues]
}

# Keep the publication binding and its historical recovery comparisons
# unchanged. Approve these stopped-site fingerprints independently.
output "quorum_activation" {
  description = "Private host and configuration pins for guarded activation and active smoke checks."
  value = !local.quorum_activation ? null : {
    drain_client_id = var.quorum_drain_verifier.client_id
    publisher_id    = var.quorum_worker_publisher.client_id
    route_sha256    = local.quorum_route_sha256
    sites = { for key, site in merge(azurerm_function_app_flex_consumption.quorum, azurerm_function_app_flex_consumption.applications) :
      "azure-${local.quorum_sites[key].name}" => {
        hostname        = site.default_hostname
        settings_sha256 = sha256(jsonencode(site.app_settings))
      }
    }
  }
  depends_on = [azurerm_role_assignment.quorum_drain_sessions, azurerm_role_assignment.quorum_drain_queues]
}
