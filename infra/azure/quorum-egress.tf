# A pool can opt into one Copilot plan. Never accept URLs or free-form
# firewall rules from a workflow, model request or Terraform caller.
locals {
  quorum_egress       = { for key, pool in local.quorum : key => pool if pool.copilot_egress != "disabled" }
  quorum_routed_sites = { for key, site in local.quorum_sites : key => site if length(local.quorum_egress) > 0 }
  quorum_copilot_hosts = length(local.quorum_egress) == 0 ? [] : [
    "api.github.com",
    var.quorum.copilot_egress == "standard" ? "api.githubcopilot.com" : "api.${var.quorum.copilot_egress}.githubcopilot.com",
  ]
  # Shared by the environment infrastructure and sessions. Private ACR
  # uses its own data endpoint, so no public Blob wildcard is required.
  quorum_platform_hosts = [
    "mcr.microsoft.com", "*.data.mcr.microsoft.com",
    "packages.aks.azure.com", "acs-mirror.azureedge.net",
    "login.microsoft.com", "login.microsoftonline.com",
    "*.identity.azure.net", "*.login.microsoftonline.com", "*.login.microsoft.com",
  ]
}

resource "azurerm_subnet" "quorum_firewall" {
  for_each                        = local.quorum_egress
  name                            = "AzureFirewallSubnet"
  resource_group_name             = azurerm_resource_group.platform.name
  virtual_network_name            = azurerm_virtual_network.platform.name
  address_prefixes                = [cidrsubnet(var.address_space, 3, 4)]
  default_outbound_access_enabled = false
}

resource "azurerm_public_ip" "quorum_firewall" {
  for_each            = local.quorum_egress
  name                = "${var.name}-quorum-egress"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  allocation_method   = "Static"
  sku                 = "Standard"
  tags                = var.tags
}

resource "azurerm_firewall_policy" "quorum" {
  for_each                 = local.quorum_egress
  name                     = "${var.name}-quorum"
  resource_group_name      = azurerm_resource_group.platform.name
  location                 = var.location
  sku                      = "Standard"
  threat_intelligence_mode = "Deny"
  tags                     = var.tags
}

resource "azurerm_firewall_policy_rule_collection_group" "quorum" {
  for_each           = local.quorum_egress
  name               = "session-egress"
  firewall_policy_id = azurerm_firewall_policy.quorum[each.key].id
  priority           = 100
  application_rule_collection {
    name     = "https"
    priority = 100
    action   = "Allow"
    dynamic "rule" {
      for_each = merge(
        { for name, hosts in { copilot = local.quorum_copilot_hosts, infrastructure = local.quorum_platform_hosts } :
          name => { sources = azurerm_subnet.quorum_pool[each.key].address_prefixes, hosts = hosts }
        },
        # Entra discovery and extension bundles are common to the hosts.
        # Only the consent app exchanges a code at github.com.
        { for key, site in local.quorum_routed_sites : site.name => {
          sources = azurerm_subnet.quorum_host[key].address_prefixes
          hosts = concat(
            ["login.microsoftonline.com", "cdn.functions.azure.com"],
            key == "broker" ? ["github.com", "api.github.com"] : []
          )
        } }
      )
      content {
        name              = rule.key
        source_addresses  = rule.value.sources
        destination_fqdns = rule.value.hosts
        protocols {
          type = "Https"
          port = 443
        }
      }
    }
  }
  # Explicitly reject other web traffic before Azure Firewall's built-in rules.
  application_rule_collection {
    name     = "deny-other"
    priority = 200
    action   = "Deny"
    rule {
      name              = "deny-other"
      source_addresses  = [var.address_space]
      destination_fqdns = ["*"]
      protocols {
        type = "Http"
        port = 80
      }
      protocols {
        type = "Https"
        port = 443
      }
    }
  }
}

resource "azurerm_firewall" "quorum" {
  for_each            = local.quorum_egress
  name                = "${var.name}-quorum"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  sku_name            = "AZFW_VNet"
  sku_tier            = "Standard"
  firewall_policy_id  = azurerm_firewall_policy.quorum[each.key].id
  tags                = var.tags
  ip_configuration {
    name                 = "outbound"
    subnet_id            = azurerm_subnet.quorum_firewall[each.key].id
    public_ip_address_id = azurerm_public_ip.quorum_firewall[each.key].id
  }
}

resource "azurerm_route_table" "quorum" {
  for_each                      = local.quorum_egress
  name                          = "${var.name}-quorum"
  resource_group_name           = azurerm_resource_group.platform.name
  location                      = var.location
  bgp_route_propagation_enabled = false
  tags                          = var.tags
  route {
    name                   = "filtered-egress"
    address_prefix         = "0.0.0.0/0"
    next_hop_type          = "VirtualAppliance"
    next_hop_in_ip_address = azurerm_firewall.quorum[each.key].ip_configuration[0].private_ip_address
  }
}

resource "azurerm_subnet_route_table_association" "quorum" {
  for_each       = local.quorum_egress
  subnet_id      = azurerm_subnet.quorum_pool[each.key].id
  route_table_id = azurerm_route_table.quorum[each.key].id
  depends_on     = [azurerm_firewall_policy_rule_collection_group.quorum]
}

resource "azurerm_subnet_route_table_association" "quorum_host" {
  for_each       = local.quorum_routed_sites
  subnet_id      = azurerm_subnet.quorum_host[each.key].id
  route_table_id = azurerm_route_table.quorum["private"].id
  depends_on     = [azurerm_firewall_policy_rule_collection_group.quorum]
}

# More-specific private routes bypass the default route. Permit only the
# environment's own subnet and the private registry login and data IPs.
resource "azurerm_network_security_group" "quorum" {
  for_each            = local.quorum_egress
  name                = "${var.name}-quorum"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  tags                = var.tags
  security_rule {
    name                       = "deny-imds"
    priority                   = 100
    direction                  = "Outbound"
    access                     = "Deny"
    protocol                   = "*"
    source_port_range          = "*"
    destination_port_range     = "*"
    source_address_prefix      = "*"
    destination_address_prefix = "AzurePlatformIMDS"
  }
  security_rule {
    name                       = "environment"
    priority                   = 110
    direction                  = "Outbound"
    access                     = "Allow"
    protocol                   = "*"
    source_port_range          = "*"
    destination_port_range     = "*"
    source_address_prefix      = "*"
    destination_address_prefix = one(azurerm_subnet.quorum_pool[each.key].address_prefixes)
  }
  security_rule {
    name                   = "private-registry"
    priority               = 120
    direction              = "Outbound"
    access                 = "Allow"
    protocol               = "Tcp"
    source_port_range      = "*"
    destination_port_range = "443"
    source_address_prefix  = "*"
    destination_address_prefixes = distinct(flatten([
      for zone in azurerm_private_endpoint.services["registry"].private_dns_zone_configs :
      [for record in zone.record_sets : record.ip_addresses if record.type == "A"]
    ]))
  }
  security_rule {
    name                       = "routed-https"
    priority                   = 130
    direction                  = "Outbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "443"
    source_address_prefix      = "*"
    destination_address_prefix = "Internet"
  }
  security_rule {
    name                       = "deny-remaining"
    priority                   = 140
    direction                  = "Outbound"
    access                     = "Deny"
    protocol                   = "*"
    source_port_range          = "*"
    destination_port_range     = "*"
    source_address_prefix      = "*"
    destination_address_prefix = "*"
  }
}

resource "azurerm_subnet_network_security_group_association" "quorum" {
  for_each                  = local.quorum_egress
  subnet_id                 = azurerm_subnet.quorum_pool[each.key].id
  network_security_group_id = azurerm_network_security_group.quorum[each.key].id
}
