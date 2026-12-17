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
    values(azurerm_user_assigned_identity.quorum_pull)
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
  count                = var.quorum_worker_publisher != null && length(local.quorum_apps) > 0 ? 1 : 0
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
}

resource "azurerm_role_assignment" "quorum_releases" {
  count                = length(azurerm_storage_container.quorum_releases)
  scope                = azurerm_storage_container.quorum_releases[0].id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = var.deployer_object_id
  principal_type       = "ServicePrincipal"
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
