# Opt in separately from the existing bring-your-own sites path. Bootstrap
# without a pool, then pin the generated site names in the release inputs.
variable "intent_host" {
  description = "Manage stopped intent Functions and a dedicated Durable account. Reserve an additional, disjoint private /24 in the platform VNet."
  type = object({
    integration_address_space = string
    max_instances             = number
    partition_count           = optional(number, 4)
  })
  default = null
  validation {
    condition = var.intent_host == null ? true : try(
      can(regex("^(10[.]|172[.](1[6-9]|2[0-9]|3[01])[.]|192[.]168[.])", var.intent_host.integration_address_space)) &&
      var.intent_host.integration_address_space == "${cidrhost(var.intent_host.integration_address_space, 0)}/24" &&
      # Compare network addresses at the foundation prefix (at least /22 capacity).
      tonumber(split("/", var.address_space)[1]) <= 22 &&
      cidrhost("${cidrhost(var.intent_host.integration_address_space, 0)}/${split("/", var.address_space)[1]}", 0) != cidrhost(var.address_space, 0) &&
      floor(var.intent_host.max_instances) == var.intent_host.max_instances &&
      var.intent_host.max_instances >= 1 && var.intent_host.max_instances <= 1000 &&
      floor(var.intent_host.partition_count) == var.intent_host.partition_count &&
      var.intent_host.partition_count >= 1 && var.intent_host.partition_count <= 16,
      false
    )
    error_message = "Supply a non-overlapping RFC 1918 /24, a whole Flex instance limit (1-1000) and 1-16 task hub partitions."
  }
  validation {
    condition     = var.intent_host == null || var.intent_applications == null ? true : var.intent_applications.storage_account == "${var.name}ijobs"
    error_message = "Use the task hub storage account from the managed intent host bootstrap."
  }
  validation {
    condition = var.intent_host == null || (
      (var.intent_private_endpoints == null && var.intent_pool == null && var.intent_applications == null) ||
      (var.intent_private_endpoints != null && var.intent_pool != null && var.intent_applications != null)
    )
    error_message = "Bootstrap managed hosts without routes, then bind the approved gateway, broker, controller and pool together."
  }
}

locals {
  intent_host = var.intent_host == null ? {} : { private = var.intent_host }
  intent_roles = var.intent_host == null ? {} : {
    controller = { account = "ctrl", subnet = 0 }
    gateway    = { account = "gateway", subnet = 1 }
    broker     = { account = "broker", subnet = 2 }
  }
  intent_identities = merge(data.azurerm_user_assigned_identity.intent_host, azurerm_user_assigned_identity.intent_host)
  # Keep account names below 25 characters even for a 16-character prefix.
  intent_accounts = merge(
    { for role, site in local.intent_roles : site.account => role },
    { for key, host in local.intent_host : "jobs" => "controller" }
  )
  intent_storage_services = merge([for account, role in local.intent_accounts : {
    for service in(account == "jobs" ? ["blob", "queue", "table"] : ["blob", "table"]) :
    "${account}_${service}" => { account = account, role = role, service = service }
  }]...)
}

resource "azurerm_user_assigned_identity" "intent_host" {
  for_each            = local.intent_roles
  name                = "${var.name}-intent-${each.key}"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  tags                = var.tags
}

resource "azurerm_subnet" "intent_host" {
  for_each                        = local.intent_roles
  name                            = "intent-${each.key}"
  resource_group_name             = azurerm_resource_group.platform.name
  virtual_network_name            = azurerm_virtual_network.platform.name
  address_prefixes                = [cidrsubnet(var.intent_host.integration_address_space, 2, each.value.subnet)]
  default_outbound_access_enabled = false
  delegation {
    name = "functions"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_storage_account" "intent" {
  for_each                         = local.intent_accounts
  name                             = "${var.name}i${each.key}"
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
  # This includes the Durable history, queues and leases.
  lifecycle { prevent_destroy = true }
}

resource "azurerm_private_endpoint" "intent_storage" {
  for_each            = local.intent_storage_services
  name                = "${var.name}-i-${replace(each.key, "_", "-")}"
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
  subnet_id           = azurerm_subnet.private_endpoints.id
  tags                = var.tags
  private_service_connection {
    name                           = replace(each.key, "_", "-")
    private_connection_resource_id = azurerm_storage_account.intent[each.value.account].id
    subresource_names              = [each.value.service]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = each.value.service
    private_dns_zone_ids = [merge(azurerm_private_dns_zone.services, azurerm_private_dns_zone.quorum_host)[each.value.service].id]
  }
  lifecycle {
    postcondition {
      condition = self.private_service_connection[0].status == "Approved" && anytrue(flatten([
        for zone in self.private_dns_zone_configs : [
          for record in zone.record_sets :
          record.type == "A" &&
          trimsuffix(lower(record.fqdn), ".") == "${azurerm_storage_account.intent[each.value.account].name}.privatelink.${each.value.service}.core.windows.net" &&
          contains(record.ip_addresses, self.private_service_connection[0].private_ip_address)
        ]
      ]))
      error_message = "Each host and task hub service needs its own approved private DNS address."
    }
  }
}

resource "azurerm_role_assignment" "intent_storage" {
  for_each = local.intent_storage_services
  scope    = azurerm_storage_account.intent[each.value.account].id
  role_definition_name = {
    blob  = each.value.account == "jobs" ? "Storage Blob Data Contributor" : "Storage Blob Data Owner"
    queue = "Storage Queue Data Contributor"
    table = "Storage Table Data Contributor"
  }[each.value.service]
  principal_id = azurerm_user_assigned_identity.intent_host[each.value.role].principal_id
}

output "intent_database_principals" {
  value = { for role, identity in azurerm_user_assigned_identity.intent_host : role => { name = identity.name, object_id = identity.principal_id } }
}

# The consent broker remains the sole token writer. The intent broker can
# redeem, and neither the controller nor the gateway can read user tokens.
resource "azurerm_role_assignment" "intent_tokens" {
  for_each             = local.intent_host
  scope                = azurerm_key_vault.quorum_tokens[each.key].id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.intent_host["broker"].principal_id
}

resource "azurerm_role_assignment" "intent_artifacts" {
  for_each = var.intent_host == null ? {} : {
    controller = "Storage Blob Data Contributor"
    gateway    = "Storage Blob Data Reader"
  }
  scope                = azurerm_storage_container.artifacts["artifacts"].id
  role_definition_name = each.value
  principal_id         = azurerm_user_assigned_identity.intent_host[each.key].principal_id
}

resource "azurerm_storage_container" "intent_package" {
  for_each              = local.intent_roles
  name                  = "${each.key}-package"
  storage_account_id    = azurerm_storage_account.intent[each.value.account].id
  container_access_type = "private"
  depends_on            = [azurerm_private_endpoint.intent_storage, azurerm_private_dns_zone_virtual_network_link.services]
}

resource "azurerm_service_plan" "intent" {
  for_each            = local.intent_roles
  name                = "${var.name}-intent-${each.key}"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  os_type             = "Linux"
  sku_name            = "FC1"
  tags                = var.tags
}

locals {
  intent_bootstrap = { for role, identity in local.intent_identities : role => merge({
    PLATFORM_PROVIDER                     = "azure"
    "AZURE_INTENT_${upper(role)}_ENABLED" = "false"
    AzureWebJobsStorage__credential       = "managedidentity"
    AzureWebJobsStorage__clientId         = identity.client_id
    }, var.intent_host == null ? {} : {
    AzureWebJobsStorage__accountName = azurerm_storage_account.intent[local.intent_roles[role].account].name
  }) }
}

# Azure generates the default hostnames. Keep dispatch disabled on both
# passes and verify the approved names before exposing the release binding.
resource "azurerm_function_app_flex_consumption" "intent" {
  for_each                                       = local.intent_roles
  name                                           = "${var.name}-intent-${each.key}"
  resource_group_name                            = azurerm_resource_group.platform.name
  location                                       = var.location
  service_plan_id                                = azurerm_service_plan.intent[each.key].id
  virtual_network_subnet_id                      = azurerm_subnet.intent_host[each.key].id
  enabled                                        = false
  public_network_access_enabled                  = false
  https_only                                     = true
  webdeploy_publish_basic_authentication_enabled = false
  runtime_name                                   = "node"
  runtime_version                                = "22"
  maximum_instance_count                         = var.intent_host.max_instances
  instance_memory_in_mb                          = 2048
  storage_container_type                         = "blobContainer"
  storage_container_endpoint                     = "${azurerm_storage_account.intent[each.value.account].primary_blob_endpoint}${azurerm_storage_container.intent_package[each.key].name}"
  storage_authentication_type                    = "UserAssignedIdentity"
  storage_user_assigned_identity_id              = azurerm_user_assigned_identity.intent_host[each.key].id
  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.intent_host[each.key].id]
  }
  site_config {
    minimum_tls_version      = "1.2"
    scm_minimum_tls_version  = "1.2"
    remote_debugging_enabled = false
  }
  app_settings = local.intent_settings == null ? local.intent_bootstrap[each.key] : local.intent_settings["azure-intent-${each.key}"]
  tags         = var.tags
  lifecycle {
    postcondition {
      condition     = length(local.intent_apps) == 0 ? true : self.default_hostname == local.intent_sites[each.key]
      error_message = "Approved intent hostname does not match this site's generated default hostname."
    }
  }
  depends_on = [
    azurerm_role_assignment.intent_storage, azurerm_role_assignment.intent_artifacts, azurerm_role_assignment.intent_tokens,
    azurerm_role_assignment.intent_key, azurerm_role_assignment.intent_executor, azurerm_private_endpoint.quorum_host,
    azurerm_private_dns_zone_virtual_network_link.quorum_host, azurerm_subnet_route_table_association.intent_host,
  ]
}

output "intent_host_bootstrap" {
  description = "Nonsecret site names for the pinning pass. No host settings or publishing credentials."
  value = one([for key, host in local.intent_host : {
    intent_private_endpoints = { for role in ["gateway", "broker"] : role => azurerm_function_app_flex_consumption.intent[role].default_hostname }
    controller_hostname      = azurerm_function_app_flex_consumption.intent["controller"].default_hostname
    storage_account          = azurerm_storage_account.intent["jobs"].name
  }])
}
