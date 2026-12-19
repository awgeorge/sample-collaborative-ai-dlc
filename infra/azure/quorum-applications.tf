variable "quorum_applications" {
  description = "Optional stopped API and consent hosts for a private Quorum deployment. Provide only a Key Vault reference."
  type = object({
    application_origin   = string
    oauth_secret_name    = string
    oauth_secret_version = string
  })
  default = null
  validation {
    condition = var.quorum_applications == null ? true : (
      var.quorum_host != null &&
      can(regex("^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.quorum_applications.application_origin)) &&
      can(regex("^[a-zA-Z0-9-]{1,127}$", var.quorum_applications.oauth_secret_name)) &&
      can(regex("^[a-f0-9]{32}$", var.quorum_applications.oauth_secret_version))
    )
    error_message = "Configure a Quorum host, a bare HTTPS frontend origin and a versioned OAuth secret reference."
  }
}

locals {
  quorum_apps = var.quorum_applications == null || length(local.quorum_host) == 0 ? {} : {
    api    = { name = "api", account = "api", subnet = 5, identity = azurerm_user_assigned_identity.control }
    broker = { name = "broker", account = "broker", subnet = 6, identity = azurerm_user_assigned_identity.broker }
  }
  # Keep the original private host's resource keys and names during upgrades.
  quorum_sites = merge(local.quorum_apps, { for key, host in local.quorum_host : key => {
    name = "quorum", account = "host", subnet = 3, identity = azurerm_user_assigned_identity.quorum[key]
  } })
  quorum_site_ids = merge(
    { for key, site in azurerm_function_app_flex_consumption.quorum : key => site.id },
    { for key, site in azurerm_function_app_flex_consumption.applications : key => site.id }
  )
  quorum_app_settings = length(local.quorum_apps) == 0 ? {} : {
    api = merge(local.quorum_controller_settings, local.intent_github_api_settings, local.intent_launch_settings, local.collaboration_api_settings)
    broker = merge(local.quorum_consent_settings, {
      PLATFORM_PROVIDER            = "azure"
      AZURE_BROKER_CLIENT_ID       = azurerm_user_assigned_identity.broker.client_id
      AZURE_KEY_VAULT_URL          = azurerm_key_vault.broker.vault_uri
      ENTRA_TENANT_ID              = var.tenant_id
      ENTRA_API_AUDIENCE           = var.quorum_host.api_audience
      ENTRA_API_SCOPE              = var.quorum_host.api_scope
      ENTRA_PLATFORM_ADMIN_ROLE    = var.quorum_host.admin_role
      COPILOT_OAUTH_SECRET_NAME    = var.quorum_applications.oauth_secret_name
      COPILOT_OAUTH_SECRET_VERSION = var.quorum_applications.oauth_secret_version
      COPILOT_OAUTH_REDIRECT_URI   = "${var.quorum_applications.application_origin}/auth/copilot/callback"
    })
  }
}

# The API depends on the model site's generated hostname. Keeping the
# model app separate also prevents a host from inheriting another's settings.
resource "azurerm_function_app_flex_consumption" "applications" {
  for_each                                       = local.quorum_apps
  name                                           = "${var.name}-${each.key}"
  resource_group_name                            = azurerm_resource_group.platform.name
  location                                       = var.location
  service_plan_id                                = azurerm_service_plan.quorum[each.key].id
  virtual_network_subnet_id                      = azurerm_subnet.quorum_host[each.key].id
  enabled                                        = false
  public_network_access_enabled                  = false
  https_only                                     = true
  webdeploy_publish_basic_authentication_enabled = false
  runtime_name                                   = "node"
  runtime_version                                = "22"
  maximum_instance_count                         = var.quorum_host.max_instances
  instance_memory_in_mb                          = 2048
  storage_container_type                         = "blobContainer"
  storage_container_endpoint                     = "${azurerm_storage_account.quorum[each.key].primary_blob_endpoint}${azurerm_storage_container.quorum_package[each.key].name}"
  storage_authentication_type                    = "UserAssignedIdentity"
  storage_user_assigned_identity_id              = each.value.identity.id
  identity {
    type         = "UserAssigned"
    identity_ids = [each.value.identity.id]
  }
  site_config {
    minimum_tls_version      = "1.2"
    scm_minimum_tls_version  = "1.2"
    remote_debugging_enabled = false
  }
  app_settings = merge(local.telemetry_settings, local.quorum_app_settings[each.key], {
    APPLICATION_ORIGIN               = var.quorum_applications.application_origin
    AZURE_POSTGRES_URL               = "postgres://${each.value.identity.name}@${azurerm_postgresql_flexible_server.platform.fqdn}/${azurerm_postgresql_flexible_server_database.platform.name}"
    AzureWebJobsStorage__accountName = azurerm_storage_account.quorum[each.key].name
    AzureWebJobsStorage__credential  = "managedidentity"
    AzureWebJobsStorage__clientId    = each.value.identity.client_id
  })
  tags = var.tags
  depends_on = [
    azurerm_subnet_route_table_association.quorum_host,
    azurerm_role_assignment.quorum_storage,
    azurerm_role_assignment.quorum_token_writer,
    azurerm_role_assignment.broker_secrets,
    azurerm_role_assignment.control_blobs,
    azurerm_role_assignment.document_reader,
    azurerm_role_assignment.events,
  ]
}

locals {
  quorum_route_sha256 = local.quorum_controller_settings == null ? null : sha256(jsonencode({ for key, value in local.quorum_controller_settings : key => value if key != "QUORUM_SESSION_POOL_ORIGIN" }))
}

output "quorum_deployment" {
  description = "Non-secret identifiers for a separate federated OneDeploy release. No package is published by Terraform."
  value = length(local.quorum_apps) == 0 ? null : merge(local.quorum_registry, {
    client_id     = var.deployer_client_id
    journal_url   = "${azurerm_storage_account.artifacts.primary_blob_endpoint}${azurerm_storage_container.quorum_releases[0].name}/applications.json"
    worker_digest = local.quorum_pools[local.quorum_active_key].worker_digest
    pool_settings = {
      max_sessions      = local.quorum_pools[local.quorum_active_key].max_sessions
      copilot_egress    = var.quorum.copilot_egress
      public_key_sha256 = sha256(local.quorum_public_key)
      # Do not allow a rollback across a hub, key or runtime change.
      route_sha256 = local.quorum_route_sha256
    }
    pool_origin = local.quorum_controller_settings.QUORUM_SESSION_POOL_ORIGIN
    sites       = { for key, site in local.quorum_sites : "azure-${site.name}" => local.quorum_site_ids[key] }
  })
  depends_on = [azurerm_private_endpoint.quorum_model, azurerm_role_assignment.quorum_release_reader, azurerm_role_assignment.quorum_releases]
}
