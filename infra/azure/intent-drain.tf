# Independent release principal. Session Executor also grants execution, so
# restrict federation to the protected maintenance and activation jobs.
variable "intent_drain_verifier" {
  type    = object({ client_id = string, object_id = string })
  default = null
  validation {
    condition = var.intent_drain_verifier == null ? true : try(
      var.intent_host != null && var.intent_applications != null &&
      alltrue([for id in values(var.intent_drain_verifier) : can(regex("(?i)^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$", id))]) &&
      !contains([lower(var.deployer_client_id), lower(var.quorum_worker_publisher.client_id), try(lower(var.quorum_drain_verifier.client_id), "")], lower(var.intent_drain_verifier.client_id)) &&
    !contains([lower(var.deployer_object_id), lower(var.postgres_admin_object_id), lower(var.quorum_worker_publisher.object_id), try(lower(var.quorum_drain_verifier.object_id), "")], lower(var.intent_drain_verifier.object_id)), false)
    error_message = "Use a dedicated intent maintenance identity with a managed release, separate from administration, deployment, Quorum and publication."
  }
}

locals {
  intent_drain  = var.intent_drain_verifier != null && length(local.intent_apps) > 0 && length(local.intent_host) > 0
  intent_queues = local.intent_drain ? toset(concat(["workitems"], [for index in range(var.intent_host.partition_count) : format("control-%02d", index)])) : toset([])
}

# Establish a verifiable empty inventory before the first activation. Never
# treat a missing Azure resource or an authorization error as an empty hub.
resource "azurerm_storage_queue" "intent" {
  for_each           = local.intent_queues
  name               = "${lower(var.intent_applications.hub_name)}-${each.key}"
  storage_account_id = azurerm_storage_account.intent["jobs"].id
  lifecycle { prevent_destroy = true }
  depends_on = [azurerm_private_endpoint.intent_storage, azurerm_private_dns_zone_virtual_network_link.quorum_host]
}
resource "azurerm_storage_table" "intent_instances" {
  count              = local.intent_drain ? 1 : 0
  name               = "${var.intent_applications.hub_name}Instances"
  storage_account_id = azurerm_storage_account.intent["jobs"].id
  lifecycle { prevent_destroy = true }
  depends_on = [azurerm_private_endpoint.intent_storage, azurerm_private_dns_zone_virtual_network_link.quorum_host]
}

resource "azurerm_role_assignment" "intent_drain_instances" {
  count                = local.intent_drain ? 1 : 0
  scope                = azurerm_storage_table.intent_instances[0].resource_manager_id
  role_definition_name = "Storage Table Data Reader"
  principal_id         = var.intent_drain_verifier.object_id
  principal_type       = "ServicePrincipal"
  lifecycle {
    precondition {
      condition = (
        !contains([for identity in local.quorum_runtime_identities : lower(identity.client_id)], lower(var.intent_drain_verifier.client_id)) &&
        !contains([for identity in local.quorum_runtime_identities : lower(identity.principal_id)], lower(var.intent_drain_verifier.object_id))
      )
      error_message = "Do not grant maintenance access to a runtime or image pull identity."
    }
  }
}
resource "azurerm_role_assignment" "intent_drain_queues" {
  count                = local.intent_drain ? 1 : 0
  scope                = "${azurerm_storage_account.intent["jobs"].id}/queueServices/default"
  role_definition_name = "Reader"
  principal_id         = var.intent_drain_verifier.object_id
  principal_type       = "ServicePrincipal"
  depends_on           = [azurerm_role_assignment.intent_drain_instances, azurerm_storage_queue.intent]
}
resource "azurerm_role_assignment" "intent_drain_sessions" {
  for_each             = local.intent_drain ? azurerm_role_assignment.intent_executor : {}
  scope                = each.value.scope
  role_definition_name = "Azure ContainerApps Session Executor"
  principal_id         = var.intent_drain_verifier.object_id
  principal_type       = "ServicePrincipal"
  depends_on           = [azurerm_role_assignment.intent_drain_instances]
}
output "intent_drain" {
  value = !local.intent_drain ? null : {
    prefix          = var.name
    tenant_id       = var.tenant_id
    subscription_id = var.subscription_id
    client_id       = var.intent_drain_verifier.client_id
    storage_account = azurerm_storage_account.intent["jobs"].name
    hub_name        = var.intent_applications.hub_name
    partition_count = var.intent_host.partition_count
    database_host   = azurerm_postgresql_flexible_server.platform.fqdn
    database_name   = azurerm_postgresql_flexible_server_database.platform.name
    database_user   = "${var.name}-intent-drain"
  }
  depends_on = [azurerm_role_assignment.intent_drain_queues, azurerm_role_assignment.intent_drain_sessions]
}
