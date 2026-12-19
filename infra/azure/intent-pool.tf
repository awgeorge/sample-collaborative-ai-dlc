variable "intent_pool" {
  description = "Opt-in isolated Copilot intent worker. Pin the OCI image and runtime from the same release."
  type = object({
    worker_digest        = string
    runtime_version      = string
    max_sessions         = number
    copilot_egress       = optional(string, "disabled")
    additional_workers   = optional(map(object({ runtime_version = string, max_sessions = number })), {})
    active_worker_digest = optional(string)
  })
  default = null
  validation {
    condition = var.intent_pool == null ? true : (
      var.intent_private_endpoints != null &&
      (var.intent_pool.active_worker_digest == null || var.intent_pool.active_worker_digest == var.intent_pool.worker_digest || contains(keys(var.intent_pool.additional_workers), var.intent_pool.active_worker_digest)) &&
      alltrue([for digest, worker in var.intent_pool.additional_workers : try(
        digest != var.intent_pool.worker_digest && can(regex("^sha256:[a-f0-9]{64}$", digest)) &&
      can(regex("^[a-f0-9]{64}$", worker.runtime_version)) && worker.max_sessions >= 1 && floor(worker.max_sessions) == worker.max_sessions, false)]) &&
      can(regex("^sha256:[a-f0-9]{64}$", var.intent_pool.worker_digest)) &&
      can(regex("^[a-f0-9]{64}$", var.intent_pool.runtime_version)) &&
      try(var.intent_pool.max_sessions >= 1 && floor(var.intent_pool.max_sessions) == var.intent_pool.max_sessions, false) &&
      contains(["disabled", "standard", "business", "enterprise", "individual"], var.intent_pool.copilot_egress)
    )
    error_message = "Configure both private intent sites, an immutable worker digest, runtime SHA-256, positive integer capacity and a supported Copilot plan."
  }
}

locals {
  intent = var.intent_pool == null || var.intent_private_endpoints == null ? {} : { private = var.intent_pool }
  intent_origins = { for role, hostname in coalesce(var.intent_private_endpoints, {}) :
    "INTENT_${upper(role)}_ORIGIN" => "https://${hostname}"
  }
  intent_public_key = one([for key in azurerm_key_vault_key.intent : replace(key.public_key_pem, "/-----[A-Z ]+-----|\\s/", "")])
  # The original pool retains its resource key when a release adds workers.
  intent_workers = merge(local.intent, length(local.intent) == 0 ? {} : {
    for digest, worker in var.intent_pool.additional_workers : digest => merge(worker, { worker_digest = digest, copilot_egress = var.intent_pool.copilot_egress })
  })
  intent_active_key = try(contains(keys(var.intent_pool.additional_workers), var.intent_pool.active_worker_digest) ? var.intent_pool.active_worker_digest : "private", "private")
  intent_pool_names = { for key, pool in local.intent_workers : key => "${var.name}intent${substr(sha256(jsonencode([
    pool.worker_digest, pool.runtime_version, local.intent_origins, local.intent_public_key,
    pool.copilot_egress, local.intent_copilot_hosts, local.quorum_platform_hosts
  ])), 0, 40)}" }
}

# Site identities are owned by the separately provisioned private Functions apps.
# Look them up by fixed names in this resource group, never by caller-supplied ID.
data "azurerm_user_assigned_identity" "intent_host" {
  for_each            = length(local.intent) == 0 || var.intent_host != null ? toset([]) : toset(["controller", "gateway", "broker"])
  name                = "${var.name}-intent-${each.key}"
  resource_group_name = local.platform_group_name
}

resource "azurerm_user_assigned_identity" "intent_pull" {
  for_each            = local.intent
  name                = "${var.name}-intent-pull"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  tags                = var.tags
}

resource "azurerm_role_assignment" "intent_pull" {
  for_each             = local.intent
  scope                = azurerm_container_registry.runtime.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.intent_pull[each.key].principal_id
}

resource "azurerm_key_vault_key" "intent" {
  for_each     = local.intent
  name         = "intent-sessions"
  key_vault_id = azurerm_key_vault.broker.id
  key_type     = "EC"
  curve        = "P-256"
  key_opts     = ["sign", "verify"]
  tags         = var.tags
  depends_on   = [azurerm_role_assignment.deployer_key_admin, azurerm_private_endpoint.services]
}

resource "azurerm_role_assignment" "intent_key" {
  for_each             = { for role, identity in local.intent_identities : role => identity if length(local.intent) > 0 }
  scope                = azurerm_key_vault_key.intent["private"].resource_versionless_id
  role_definition_name = each.key == "controller" ? "Key Vault Crypto User" : "Key Vault Reader"
  principal_id         = each.value.principal_id
}

# The last eighth of the platform VNet is reserved for the intent environment.
resource "azurerm_subnet" "intent_pool" {
  for_each                        = local.intent
  name                            = "intent-pool"
  resource_group_name             = azurerm_resource_group.platform.name
  virtual_network_name            = azurerm_virtual_network.platform.name
  address_prefixes                = [cidrsubnet(var.address_space, 3, 7)]
  default_outbound_access_enabled = false
  delegation {
    name = "sessions"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_container_app_environment" "intent" {
  for_each                       = local.intent
  name                           = "${var.name}-intent"
  location                       = var.location
  resource_group_name            = azurerm_resource_group.platform.name
  infrastructure_subnet_id       = azurerm_subnet.intent_pool[each.key].id
  internal_load_balancer_enabled = true
  public_network_access          = "Disabled"
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
  tags       = var.tags
  depends_on = [azurerm_subnet_route_table_association.intent, azurerm_subnet_network_security_group_association.intent]
}

resource "azurerm_private_dns_zone" "intent_pool" {
  for_each            = local.intent
  name                = azurerm_container_app_environment.intent[each.key].default_domain
  resource_group_name = azurerm_resource_group.platform.name
  tags                = var.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "intent_pool" {
  for_each            = local.intent
  name                = "intent-pool"
  private_dns_zone_id = azurerm_private_dns_zone.intent_pool[each.key].id
  virtual_network_id  = azurerm_virtual_network.platform.id
}

resource "azurerm_private_dns_a_record" "intent_pool" {
  for_each            = local.intent
  name                = "*"
  private_dns_zone_id = azurerm_private_dns_zone.intent_pool[each.key].id
  ttl                 = 60
  records             = [azurerm_container_app_environment.intent[each.key].static_ip_address]
  tags                = var.tags
}

resource "azurerm_resource_group_template_deployment" "intent" {
  for_each            = local.intent_workers
  name                = local.intent_pool_names[each.key]
  resource_group_name = azurerm_resource_group.platform.name
  deployment_mode     = "Incremental"
  tags                = var.tags
  parameters_content = jsonencode({
    environment  = { value = azurerm_container_app_environment.intent["private"].id }
    registry     = { value = azurerm_container_registry.runtime.login_server }
    pullIdentity = { value = azurerm_user_assigned_identity.intent_pull["private"].id }
    publicKey    = { value = local.intent_public_key }
  })
  template_content = jsonencode({
    "$schema"      = "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#"
    contentVersion = "1.0.0.0"
    parameters     = { for name in ["environment", "registry", "pullIdentity", "publicKey"] : name => { type = "string" } }
    resources = [{
      type       = "Microsoft.App/sessionPools"
      apiVersion = "2026-01-01"
      name       = local.intent_pool_names[each.key]
      location   = var.location
      tags       = var.tags
      identity = {
        type                   = "UserAssigned"
        userAssignedIdentities = { "[parameters('pullIdentity')]" = {} }
      }
      properties = {
        environmentId               = "[parameters('environment')]"
        containerType               = "CustomContainer"
        poolManagementType          = "Dynamic"
        managedIdentitySettings     = [{ identity = "[parameters('pullIdentity')]", lifecycle = "None" }]
        sessionNetworkConfiguration = { status = length(local.intent_egress) > 0 ? "EgressEnabled" : "EgressDisabled" }
        scaleConfiguration          = { maxConcurrentSessions = each.value.max_sessions, readySessionInstances = 0 }
        dynamicPoolConfiguration = {
          lifecycleConfiguration = { lifecycleType = "Timed", cooldownPeriodInSeconds = 600 }
        }
        customContainerTemplate = {
          registryCredentials = { server = "[parameters('registry')]", identity = "[parameters('pullIdentity')]" }
          ingress             = { targetPort = 8080 }
          containers = [{
            name      = "intent"
            image     = "[concat(parameters('registry'), '/intent-worker@${each.value.worker_digest}')]"
            resources = { cpu = 1, memory = "2Gi" }
            env = [for name, value in merge(local.intent_origins, {
              INTENT_SESSION_PUBLIC_KEY = "[parameters('publicKey')]"
              }, each.value.copilot_egress == "disabled" ? {} : {
              WORKER_NETWORK_PROFILE = "${var.name}:${each.value.copilot_egress}"
            }) : { name = name, value = value }]
            probes = [for kind in ["Startup", "Liveness"] : {
              type             = kind
              httpGet          = { port = 8080, path = "/health" }
              failureThreshold = 3
              periodSeconds    = 10
            }]
          }]
        }
      }
    }]
    outputs = {
      endpoint = {
        type  = "string"
        value = "[reference(resourceId('Microsoft.App/sessionPools', '${local.intent_pool_names[each.key]}'), '2026-01-01').poolManagementEndpoint]"
      }
    }
  })
  lifecycle {
    postcondition {
      condition     = trimsuffix(jsondecode(self.output_content).endpoint.value, "/") == "https://${local.intent_pool_names[each.key]}.${azurerm_container_app_environment.intent["private"].default_domain}"
      error_message = "Intent dispatch requires the expected private session pool endpoint."
    }
  }
  depends_on = [
    azurerm_role_assignment.intent_pull, azurerm_private_endpoint.services, azurerm_private_endpoint.intent,
    azurerm_private_dns_a_record.intent_pool, azurerm_private_dns_zone_virtual_network_link.intent_pool,
    azurerm_private_dns_zone_virtual_network_link.quorum_host
  ]
}

resource "azurerm_role_assignment" "intent_executor" {
  for_each             = local.intent_workers
  scope                = "${azurerm_resource_group.platform.id}/providers/Microsoft.App/sessionPools/${local.intent_pool_names[each.key]}"
  role_definition_name = "Azure ContainerApps Session Executor"
  principal_id         = local.intent_identities["controller"].principal_id
  depends_on           = [azurerm_resource_group_template_deployment.intent]
}

locals {
  intent_controller_settings = one([for key, pool in local.intent : merge(local.intent_origins, {
    for role, identity in local.intent_identities : "AZURE_INTENT_${upper(role)}_CLIENT_ID" => identity.client_id
    }, {
    AZURE_INTENT_CONTROLLER_ENABLED = "false"
    AZURE_CONTROL_CLIENT_ID         = azurerm_user_assigned_identity.control.client_id
    AZURE_BROKER_CLIENT_ID          = azurerm_user_assigned_identity.broker.client_id
    INTENT_SESSION_POOL_ORIGIN      = trimsuffix(jsondecode(azurerm_resource_group_template_deployment.intent[local.intent_active_key].output_content).endpoint.value, "/")
    INTENT_RUNTIME_VERSION          = local.intent_workers[local.intent_active_key].runtime_version
    INTENT_SESSION_SIGNING_KEY_ID   = azurerm_key_vault_key.intent[key].id
  })])
}

output "intent_controller_settings" {
  value      = local.intent_controller_settings
  depends_on = [azurerm_role_assignment.intent_executor, azurerm_role_assignment.intent_key]
}
