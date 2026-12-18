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
