variable "intent_private_endpoints" {
  description = "Generated default hostnames of separately provisioned private intent gateway and broker apps in this platform resource group. No schemes or paths."
  type = object({
    gateway = string
    broker  = string
  })
  default = null
  validation {
    condition = var.intent_private_endpoints == null ? true : alltrue([
      for role, hostname in var.intent_private_endpoints :
      !can(regex("[.](scm|privatelink)[.]azurewebsites[.]net$", hostname)) &&
      can(regex("^${var.name}-intent-${role}(-[a-z0-9]+)?([.][a-z0-9-]+)?[.]azurewebsites[.]net$", hostname))
    ])
    error_message = "Use the generated hostname for each dedicated <name>-intent-gateway and <name>-intent-broker site."
  }
}

# Only these two apps receive worker traffic. Referencing their resource IDs
# directly avoids importing app settings or publishing credentials into state.
resource "azurerm_private_endpoint" "intent" {
  for_each            = var.intent_private_endpoints == null ? {} : var.intent_private_endpoints
  name                = "${var.name}-intent-${each.key}"
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
  subnet_id           = azurerm_subnet.private_endpoints.id
  tags                = var.tags
  private_service_connection {
    name                           = "intent-${each.key}"
    private_connection_resource_id = "${azurerm_resource_group.platform.id}/providers/Microsoft.Web/sites/${var.name}-intent-${each.key}"
    subresource_names              = ["sites"]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = "sites"
    private_dns_zone_ids = [azurerm_private_dns_zone.quorum_host["sites"].id]
  }
  lifecycle {
    postcondition {
      condition = self.private_service_connection[0].status == "Approved" && anytrue(flatten([
        for zone in self.private_dns_zone_configs : [
          for record in zone.record_sets :
          record.type == "A" &&
          trimsuffix(lower(record.fqdn), ".") == replace(each.value, ".azurewebsites.net", ".privatelink.azurewebsites.net") &&
          contains(record.ip_addresses, self.private_service_connection[0].private_ip_address)
        ]
      ]))
      error_message = "The intent endpoint must be approved and its own private address must match the site's exact DNS record."
    }
  }
}

output "intent_endpoint_settings" {
  description = "Private worker routes for the intent controller, gateway, broker and isolated session pool."
  value = var.intent_private_endpoints == null ? null : {
    for role, host in var.intent_private_endpoints : "INTENT_${upper(role)}_ORIGIN" => "https://${host}"
  }
  depends_on = [azurerm_private_endpoint.intent, azurerm_private_dns_zone_virtual_network_link.quorum_host]
}
