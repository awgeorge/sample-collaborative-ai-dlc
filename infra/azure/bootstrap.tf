# Operator-only. No schema or data changes run during a Terraform apply.
variable "platform_bootstrap" {
  description = "Federated PostgreSQL administrator client ID and a separate methodology seed principal."
  type = object({
    admin_client_id = string
    publisher       = object({ client_id = string, object_id = string })
  })
  default = null
  validation {
    condition = var.platform_bootstrap == null ? true : (
      var.postgres_admin_type == "ServicePrincipal" &&
      can(regex("^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$", var.postgres_admin_name)) &&
      trimspace(var.postgres_admin_name) == var.postgres_admin_name &&
      alltrue([for id in concat([var.postgres_admin_object_id, var.platform_bootstrap.admin_client_id], values(var.platform_bootstrap.publisher)) :
        can(regex("(?i)^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$", id))
      ])
    )
    error_message = "Supply the federated PostgreSQL service principal and dedicated publisher IDs."
  }
}

locals {
  bootstrap = var.platform_bootstrap == null ? {} : { private = var.platform_bootstrap }
  database_principals = merge(
    { control = azurerm_user_assigned_identity.control.principal_id, broker = azurerm_user_assigned_identity.broker.principal_id },
    { for key, identity in azurerm_user_assigned_identity.quorum : "quorum" => identity.principal_id },
    { for key, identity in azurerm_user_assigned_identity.documents : "yjs" => identity.principal_id },
    { for role, identity in local.intent_identities : "intent-${role}" => identity.principal_id },
    local.intent_drain ? { intent-drain = var.intent_drain_verifier.object_id } : {},
    local.quorum_drain ? { quorum-drain = var.quorum_drain_verifier.object_id } : {}
  )
  bootstrap_operators = var.platform_bootstrap == null ? [] : [
    for id in concat([var.postgres_admin_object_id, var.platform_bootstrap.admin_client_id], values(var.platform_bootstrap.publisher)) : lower(id)
  ]
  other_identities = concat(
    [var.deployer_object_id, var.deployer_client_id],
    flatten([for identity in concat(local.quorum_runtime_identities, values(azurerm_user_assigned_identity.documents)) : [identity.principal_id, identity.client_id]]),
    try(values(var.quorum_worker_publisher), []),
    try(values(var.intent_drain_verifier), []),
    try(values(var.quorum_drain_verifier), [])
  )
  # Same virtual scope as createPostgresLibraryRepository. The publisher
  # can clean up its losing concurrent uploads only inside this prefix.
  catalog_blob_prefix = sha256(jsonencode(["platform-catalog", "immutable-objects"]))
}

resource "azurerm_role_definition" "catalog_seed" {
  for_each          = local.bootstrap
  name              = "${var.name} methodology publisher"
  scope             = azurerm_resource_group.platform.id
  assignable_scopes = [azurerm_resource_group.platform.id]
  permissions {
    actions      = []
    data_actions = [for action in ["read", "write", "delete"] : "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/${action}"]
  }
}

resource "azurerm_role_assignment" "catalog_seed" {
  for_each           = local.bootstrap
  scope              = azurerm_storage_container.artifacts["artifacts"].id
  role_definition_id = azurerm_role_definition.catalog_seed[each.key].role_definition_resource_id
  principal_id       = each.value.publisher.object_id
  principal_type     = "ServicePrincipal"
  condition_version  = "2.0"
  condition          = "(@Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path] StringLike '${local.catalog_blob_prefix}/*')"
  lifecycle {
    precondition {
      condition = (
        length(distinct(local.bootstrap_operators)) == 4 &&
        alltrue([for id in local.other_identities : !contains(local.bootstrap_operators, lower(id))])
      )
      error_message = "Keep bootstrap and seed identities distinct from each other, deployment, publication, drain and runtime."
    }
  }
}

output "platform_bootstrap" {
  value = one([for key, config in local.bootstrap : merge({
    prefix          = var.name
    tenant_id       = var.tenant_id
    subscription_id = var.subscription_id
    admin           = { name = var.postgres_admin_name, client_id = config.admin_client_id, object_id = var.postgres_admin_object_id }
    publisher       = config.publisher
    principals      = local.database_principals
  }, local.quorum_activation ? { quorum_activation = true } : {})])
  depends_on = [azurerm_role_assignment.catalog_seed, azurerm_postgresql_flexible_server_active_directory_administrator.bootstrap, azurerm_postgresql_flexible_server_database.platform]
}
