variable "quorum_host" {
  description = "Optional private Functions and controller settings for a Quorum pool. Creates no live dispatch route."
  type = object({
    hub_name         = string
    partition_count  = optional(number, 4)
    model_audience   = string
    api_audience     = string
    api_scope        = string
    admin_role       = string
    oauth_client_id  = string
    workflow_version = string
    runtime_profile  = string
    max_instances    = number
  })
  default = null
  validation {
    condition = var.quorum_host == null ? true : (
      var.quorum != null &&
      floor(var.quorum_host.partition_count) == var.quorum_host.partition_count &&
      var.quorum_host.partition_count >= 1 && var.quorum_host.partition_count <= 16 &&
      can(regex("^[A-Za-z][A-Za-z0-9]{2,44}$", var.quorum_host.hub_name)) &&
      can(regex("^[a-zA-Z0-9._-]+$", var.quorum_host.oauth_client_id)) &&
      can(regex("(?i)^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$", var.quorum_host.model_audience)) &&
      lower(var.quorum_host.model_audience) != lower(var.quorum_host.api_audience) &&
      alltrue([for value in [var.quorum_host.api_audience, var.quorum_host.api_scope, var.quorum_host.admin_role, var.quorum_host.workflow_version, var.quorum_host.runtime_profile] : trimspace(value) != ""]) &&
      floor(var.quorum_host.max_instances) == var.quorum_host.max_instances &&
      var.quorum_host.max_instances >= 1 && var.quorum_host.max_instances <= 1000
    )
    error_message = "Select a session pool, distinct Entra model audience, valid hub with 1-16 partitions, OAuth client, platform binding and Flex limit (1-1000)."
  }
}

locals {
  token_vault = setunion(toset(keys(local.quorum_host)), toset(keys(local.intent_host)))
  quorum_host = var.quorum_host == null || var.quorum == null ? {} : { private = var.quorum_host }
}

# User access tokens live apart from the OAuth application secret, PKCE
# verifiers and unrelated platform secrets. Only the consent broker writes.
resource "azurerm_key_vault" "quorum_tokens" {
  for_each                      = local.token_vault
  name                          = "${var.name}-tokens"
  location                      = var.location
  resource_group_name           = azurerm_resource_group.platform.name
  tenant_id                     = var.tenant_id
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  purge_protection_enabled      = true
  soft_delete_retention_days    = 90
  public_network_access_enabled = false
  tags                          = var.tags
  network_acls {
    default_action = "Deny"
    bypass         = "None"
  }
}

resource "azurerm_role_assignment" "quorum_token_writer" {
  for_each             = local.quorum_host
  scope                = azurerm_key_vault.quorum_tokens[each.key].id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = azurerm_user_assigned_identity.broker.principal_id
}

resource "azurerm_role_assignment" "quorum_token_reader" {
  for_each             = local.quorum_host
  scope                = azurerm_key_vault.quorum_tokens[each.key].id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.quorum[each.key].principal_id
}

resource "azurerm_role_assignment" "quorum_documents" {
  for_each             = local.quorum_host
  scope                = azurerm_storage_container.artifacts["artifacts"].id
  role_definition_name = "Storage Blob Data Reader"
  principal_id         = azurerm_user_assigned_identity.quorum[each.key].principal_id
}

# One host account per site. Only control owns the Durable queues and history.
locals {
  quorum_accounts = merge(
    { for key, site in local.quorum_sites : site.account => site.identity.principal_id },
    { for key, host in local.quorum_host : "jobs" => azurerm_user_assigned_identity.control.principal_id }
  )
  quorum_storage_services = merge([for account, principal in local.quorum_accounts : {
    for service in(account == "jobs" ? ["blob", "table", "queue"] : ["blob", "table"]) :
    "${account}_${service}" => { account = account, service = service, principal = principal }
  }]...)
}

resource "azurerm_storage_account" "quorum" {
  for_each                         = local.quorum_accounts
  name                             = "${var.name}q${each.key}"
  resource_group_name              = azurerm_resource_group.platform.name
  location                         = var.location
  account_tier                     = "Standard"
  account_replication_type         = "ZRS"
  min_tls_version                  = "TLS1_2"
  https_traffic_only_enabled       = true
  public_network_access            = "Disabled"
  shared_access_key_enabled        = false
  default_to_oauth_authentication  = true
  allow_nested_items_to_be_public  = false
  cross_tenant_replication_enabled = false
  tags                             = var.tags
}

resource "azurerm_storage_container" "quorum_package" {
  for_each              = local.quorum_sites
  name                  = "${each.value.name}-package"
  storage_account_id    = azurerm_storage_account.quorum[each.value.account].id
  container_access_type = "private"
  depends_on            = [azurerm_private_endpoint.quorum_host, azurerm_private_dns_zone_virtual_network_link.quorum_host]
}

resource "azurerm_role_assignment" "quorum_storage" {
  for_each = local.quorum_storage_services
  scope    = azurerm_storage_account.quorum[each.value.account].id
  role_definition_name = {
    blob  = each.value.account == "jobs" ? "Storage Blob Data Contributor" : "Storage Blob Data Owner"
    queue = "Storage Queue Data Contributor"
    table = "Storage Table Data Contributor"
  }[each.value.service]
  principal_id = each.value.principal
}

resource "azurerm_private_dns_zone" "quorum_host" {
  # Keep the existing sites zone and VNet link addresses across upgrades.
  for_each = merge(
    length(local.quorum_host) == 0 && var.intent_host == null ? {} : {
      table = "privatelink.table.core.windows.net"
      queue = "privatelink.queue.core.windows.net"
    },
    length(local.quorum_host) == 0 && var.intent_host == null && var.intent_private_endpoints == null ? {} : {
      sites = "privatelink.azurewebsites.net"
    }
  )
  name                = each.value
  resource_group_name = azurerm_resource_group.platform.name
  tags                = var.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "quorum_host" {
  for_each            = azurerm_private_dns_zone.quorum_host
  name                = "quorum-${each.key}"
  private_dns_zone_id = each.value.id
  virtual_network_id  = azurerm_virtual_network.platform.id
}

resource "azurerm_private_endpoint" "quorum_host" {
  for_each = merge(
    { for key, vault in azurerm_key_vault.documents : "documents" => { group = "vault", resource = vault.id } },
    { for key in local.token_vault : "tokens" => { group = "vault", resource = azurerm_key_vault.quorum_tokens[key].id } },
    { for key, service in local.quorum_storage_services : key => {
      group = service.service, resource = azurerm_storage_account.quorum[service.account].id
    } }
  )
  name                = "${var.name}-q-${replace(each.key, "_", "-")}"
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
  subnet_id           = azurerm_subnet.private_endpoints.id
  tags                = var.tags
  private_service_connection {
    name                           = replace(each.key, "_", "-")
    private_connection_resource_id = each.value.resource
    subresource_names              = [each.value.group]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = each.value.group
    private_dns_zone_ids = [merge(azurerm_private_dns_zone.services, azurerm_private_dns_zone.quorum_host)[each.value.group].id]
  }
}

resource "azurerm_subnet" "quorum_host" {
  for_each                        = local.quorum_sites
  name                            = "quorum-${each.value.account}"
  resource_group_name             = azurerm_resource_group.platform.name
  virtual_network_name            = azurerm_virtual_network.platform.name
  address_prefixes                = [cidrsubnet(var.address_space, 3, each.value.subnet)]
  default_outbound_access_enabled = false
  delegation {
    name = "functions"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_service_plan" "quorum" {
  for_each            = local.quorum_sites
  name                = "${var.name}-${each.value.name}"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  os_type             = "Linux"
  sku_name            = "FC1"
  tags                = var.tags
}

locals {
  # Both sides derive the dispatch fingerprint from these exact values.
  quorum_route = { for key, host in local.quorum_host : key => {
    PLATFORM_PROVIDER             = "azure"
    AZURE_QUORUM_ENABLED          = "false"
    AZURE_CONTROL_CLIENT_ID       = azurerm_user_assigned_identity.control.client_id
    AZURE_WORKFLOW_VERSION        = host.workflow_version
    AZURE_RUNTIME_PROFILE         = host.runtime_profile
    AZURE_BLOB_ENDPOINT           = azurerm_storage_account.artifacts.primary_blob_endpoint
    ENTRA_TENANT_ID               = var.tenant_id
    ENTRA_API_AUDIENCE            = host.api_audience
    ENTRA_API_SCOPE               = host.api_scope
    ENTRA_PLATFORM_ADMIN_ROLE     = host.admin_role
    COPILOT_OAUTH_CLIENT_ID       = host.oauth_client_id
    QUORUM_MODEL_AUDIENCE         = host.model_audience
    QUORUM_SESSION_POOL_ORIGIN    = trimsuffix(jsondecode(azurerm_resource_group_template_deployment.quorum[local.quorum_active_key].output_content).endpoint.value, "/")
    QUORUM_SESSION_SIGNING_KEY_ID = azurerm_key_vault_key.quorum[key].id
  } }
}

resource "azurerm_function_app_flex_consumption" "quorum" {
  for_each                  = local.quorum_host
  name                      = "${var.name}-quorum"
  resource_group_name       = azurerm_resource_group.platform.name
  location                  = var.location
  service_plan_id           = azurerm_service_plan.quorum[each.key].id
  virtual_network_subnet_id = azurerm_subnet.quorum_host[each.key].id
  # No code deployment or runtime activation in the qualification plan.
  enabled                                        = false
  public_network_access_enabled                  = false
  https_only                                     = true
  webdeploy_publish_basic_authentication_enabled = false
  runtime_name                                   = "node"
  runtime_version                                = "22"
  maximum_instance_count                         = each.value.max_instances
  instance_memory_in_mb                          = 2048
  storage_container_type                         = "blobContainer"
  storage_container_endpoint                     = "${azurerm_storage_account.quorum["host"].primary_blob_endpoint}${azurerm_storage_container.quorum_package[each.key].name}"
  storage_authentication_type                    = "UserAssignedIdentity"
  storage_user_assigned_identity_id              = azurerm_user_assigned_identity.quorum[each.key].id
  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.quorum[each.key].id]
  }
  site_config {
    minimum_tls_version      = "1.2"
    scm_minimum_tls_version  = "1.2"
    remote_debugging_enabled = false
  }
  app_settings = merge(local.telemetry_settings, local.quorum_route[each.key], {
    AZURE_BROKER_CLIENT_ID           = azurerm_user_assigned_identity.broker.client_id
    AZURE_QUORUM_CLIENT_ID           = azurerm_user_assigned_identity.quorum[each.key].client_id
    AZURE_COPILOT_TOKEN_VAULT_URL    = azurerm_key_vault.quorum_tokens[each.key].vault_uri
    AZURE_POSTGRES_URL               = "postgres://${azurerm_user_assigned_identity.quorum[each.key].name}@${azurerm_postgresql_flexible_server.platform.fqdn}/${azurerm_postgresql_flexible_server_database.platform.name}"
    QUORUM_HUB_NAME                  = each.value.hub_name
    QUORUM_STORAGE_ACCOUNT           = azurerm_storage_account.quorum["jobs"].name
    AzureWebJobsStorage__accountName = azurerm_storage_account.quorum["host"].name
    AzureWebJobsStorage__credential  = "managedidentity"
    AzureWebJobsStorage__clientId    = azurerm_user_assigned_identity.quorum[each.key].client_id
  })
  tags = var.tags
  depends_on = [
    azurerm_subnet_route_table_association.quorum_host,
    azurerm_role_assignment.quorum_storage,
    azurerm_role_assignment.quorum_executor,
    azurerm_role_assignment.quorum_sign,
    azurerm_role_assignment.quorum_token_reader,
    azurerm_role_assignment.quorum_documents,
  ]
}

# The storage endpoints must exist before the deployment container and app.
# The site's own endpoint can only be created after the app exists.
resource "azurerm_private_endpoint" "quorum_model" {
  for_each            = local.quorum_site_ids
  name                = "${var.name}-q-${each.key == "private" ? "model" : each.key}"
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
  subnet_id           = azurerm_subnet.private_endpoints.id
  tags                = var.tags
  private_service_connection {
    name                           = each.key == "private" ? "model" : each.key
    private_connection_resource_id = each.value
    subresource_names              = ["sites"]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = "sites"
    private_dns_zone_ids = [azurerm_private_dns_zone.quorum_host["sites"].id]
  }
}

# Settings for separately packaged hosts. The controller owns all Durable
# bindings. Its model origin is the private app's generated default hostname.
locals {
  # Preserve the original route fingerprint for the Azure Storage default.
  quorum_controller_settings = one([for key, host in local.quorum_host : merge(local.quorum_route[key], host.partition_count == 4 ? {} : {
    AzureFunctionsJobHost__extensions__durableTask__storageProvider__partitionCount = tostring(host.partition_count)
    }, {
    QUORUM_MODEL_ORIGIN                                                             = "https://${azurerm_function_app_flex_consumption.quorum[key].default_hostname}"
    AzureFunctionsJobHost__extensions__durableTask__hubName                         = host.hub_name
    AzureFunctionsJobHost__extensions__durableTask__storageProvider__connectionName = "QuorumStorage"
    QuorumStorage__credential                                                       = "managedidentity"
    QuorumStorage__clientId                                                         = azurerm_user_assigned_identity.control.client_id
    QuorumStorage__blobServiceUri                                                   = azurerm_storage_account.quorum["jobs"].primary_blob_endpoint
    QuorumStorage__queueServiceUri                                                  = azurerm_storage_account.quorum["jobs"].primary_queue_endpoint
    QuorumStorage__tableServiceUri                                                  = azurerm_storage_account.quorum["jobs"].primary_table_endpoint
  })])
  quorum_consent_settings = one([for key, host in local.quorum_host : {
    AZURE_COPILOT_TOKEN_VAULT_URL = azurerm_key_vault.quorum_tokens[key].vault_uri
    COPILOT_OAUTH_CLIENT_ID       = host.oauth_client_id
  }])
}

output "quorum_controller_settings" {
  value = local.quorum_controller_settings
}

output "quorum_consent_settings" {
  value = local.quorum_consent_settings
}

output "quorum_database_principal" {
  value = one([for key, host in local.quorum_host : {
    name      = azurerm_user_assigned_identity.quorum[key].name
    object_id = azurerm_user_assigned_identity.quorum[key].principal_id
  }])
}
