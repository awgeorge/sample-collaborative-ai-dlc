variable "intent_private_endpoints" {
  description = "Generated default hostnames of private intent gateway and broker apps in this platform resource group. No schemes or paths."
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

# Only the gateway and broker receive worker traffic. Referencing their resource IDs
# directly avoids importing app settings or publishing credentials into state.
resource "azurerm_private_endpoint" "intent" {
  for_each            = local.intent_sites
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
      condition = self.private_service_connection[0].status == "Approved" && alltrue([
        # Managed sites must also support the private OneDeploy endpoint.
        for hostname in(var.intent_host == null ? [each.value] : [each.value, replace(each.value, "/^([^.]+)[.]/", "$1.scm.")]) :
        anytrue(flatten([for zone in self.private_dns_zone_configs : [
          for record in zone.record_sets :
          record.type == "A" &&
          trimsuffix(lower(record.fqdn), ".") == replace(hostname, ".azurewebsites.net", ".privatelink.azurewebsites.net") &&
          contains(record.ip_addresses, self.private_service_connection[0].private_ip_address)
        ]]))
      ])
      error_message = "An approved endpoint and matching private A records are required for each intent site and its managed SCM endpoint."
    }
  }
}

output "intent_endpoint_settings" {
  description = "Private worker routes for the intent controller, gateway, broker and isolated session pool."
  value       = var.intent_private_endpoints == null ? null : local.intent_origins
  depends_on  = [azurerm_private_endpoint.intent, azurerm_private_dns_zone_virtual_network_link.quorum_host]
}
