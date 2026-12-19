# The optional qualification environment defaults to no outbound worker access.
# Keep the application and pool off the default foundation plan.
variable "quorum" {
  description = "Explicit Quorum qualification inputs. Omit to create no Quorum resources."
  type = object({
    worker_digest        = string
    max_sessions         = number
    copilot_egress       = optional(string, "disabled")
    additional_workers   = optional(map(number), {})
    active_worker_digest = optional(string)
  })
  default = null
  validation {
    condition = var.quorum == null ? true : (
      can(regex("^sha256:[0-9a-f]{64}$", var.quorum.worker_digest)) &&
      contains(["disabled", "standard", "business", "enterprise", "individual"], var.quorum.copilot_egress) &&
      var.quorum.max_sessions >= 1 && floor(var.quorum.max_sessions) == var.quorum.max_sessions &&
      alltrue([for digest, limit in var.quorum.additional_workers : (
        can(regex("^sha256:[0-9a-f]{64}$", digest)) && try(limit >= 1 && floor(limit) == limit, false)
      )]) &&
      length(distinct([for digest in concat([var.quorum.worker_digest], keys(var.quorum.additional_workers)) : substr(digest, 0, 47)])) == length(var.quorum.additional_workers) + 1 &&
      (var.quorum.active_worker_digest == null || var.quorum.active_worker_digest == var.quorum.worker_digest ||
      contains(keys(var.quorum.additional_workers), var.quorum.active_worker_digest))
    )
    error_message = "Pin the Linux worker by lowercase SHA-256 digest and specify a positive integer session limit. Choose disabled, standard, business, enterprise or individual egress. Additional workers need distinct digest prefixes and positive integer limits. Select only a configured worker."
  }
}

locals {
  quorum            = var.quorum == null ? {} : { private = var.quorum }
  quorum_public_key = var.quorum == null ? null : replace(azurerm_key_vault_key.quorum["private"].public_key_pem, "/-----[A-Z ]+-----|\\s/", "")
  # Keep the original deployment and role addresses stable. Additional
  # workers share the private environment, signing key and egress policy.
  quorum_pools = var.quorum == null ? {} : merge(
    { private = { worker_digest = var.quorum.worker_digest, max_sessions = var.quorum.max_sessions } },
    { for digest, limit in var.quorum.additional_workers : digest => { worker_digest = digest, max_sessions = limit } }
  )
  quorum_active_key = try(contains(keys(var.quorum.additional_workers), var.quorum.active_worker_digest), false) ? var.quorum.active_worker_digest : "private"
  quorum_pool_names = { for key, pool in local.quorum_pools : key => "${var.name}quorum${substr(
    length(local.quorum_egress) == 0 ? trimprefix(pool.worker_digest, "sha256:") :
    sha256(jsonencode([pool.worker_digest, local.quorum_copilot_hosts, local.quorum_platform_hosts])), 0, 40
  )}" }
}

resource "azurerm_user_assigned_identity" "quorum" {
  for_each            = local.quorum
  name                = "${var.name}-quorum"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  tags                = var.tags
}

resource "azurerm_user_assigned_identity" "quorum_pull" {
  for_each            = local.quorum
  name                = "${var.name}-quorum-pull"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  tags                = var.tags
}

resource "azurerm_role_assignment" "quorum_pull" {
  for_each             = local.quorum
  scope                = azurerm_container_registry.runtime.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.quorum_pull[each.key].principal_id
}

resource "azurerm_key_vault_key" "quorum" {
  for_each     = local.quorum
  name         = "quorum-sessions"
  key_vault_id = azurerm_key_vault.broker.id
  key_type     = "EC"
  curve        = "P-256"
  key_opts     = ["sign", "verify"]
  tags         = var.tags
  depends_on   = [azurerm_role_assignment.deployer_key_admin, azurerm_private_endpoint.services]
}

resource "azurerm_role_assignment" "quorum_sign" {
  for_each             = local.quorum
  scope                = azurerm_key_vault_key.quorum[each.key].resource_versionless_id
  role_definition_name = "Key Vault Crypto User"
  principal_id         = azurerm_user_assigned_identity.quorum[each.key].principal_id
}

resource "azurerm_subnet" "quorum_pool" {
  for_each                        = local.quorum
  name                            = "quorum-pool"
  resource_group_name             = azurerm_resource_group.platform.name
  virtual_network_name            = azurerm_virtual_network.platform.name
  address_prefixes                = [cidrsubnet(var.address_space, 3, 2)]
  default_outbound_access_enabled = false
  delegation {
    name = "sessions"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_container_app_environment" "quorum" {
  for_each                       = local.quorum
  name                           = "${var.name}-quorum"
  location                       = var.location
  resource_group_name            = azurerm_resource_group.platform.name
  infrastructure_subnet_id       = azurerm_subnet.quorum_pool[each.key].id
  internal_load_balancer_enabled = true
  public_network_access          = "Disabled"
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
  tags = var.tags
}

resource "azurerm_private_dns_zone" "quorum_pool" {
  for_each            = local.quorum
  name                = azurerm_container_app_environment.quorum[each.key].default_domain
  resource_group_name = azurerm_resource_group.platform.name
  tags                = var.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "quorum_pool" {
  for_each            = local.quorum
  name                = "quorum-pool"
  private_dns_zone_id = azurerm_private_dns_zone.quorum_pool[each.key].id
  virtual_network_id  = azurerm_virtual_network.platform.id
}

resource "azurerm_private_dns_a_record" "quorum_pool" {
  for_each            = local.quorum
  name                = "*"
  private_dns_zone_id = azurerm_private_dns_zone.quorum_pool[each.key].id
  ttl                 = 60
  records             = [azurerm_container_app_environment.quorum[each.key].static_ip_address]
  tags                = var.tags
}

# AzureRM 5.16 has no sessionPools resource. Pass only public configuration
# into ARM. The pull identity is unavailable during the container lifecycle.
resource "azurerm_resource_group_template_deployment" "quorum" {
  for_each            = local.quorum_pools
  name                = local.quorum_pool_names[each.key]
  resource_group_name = azurerm_resource_group.platform.name
  deployment_mode     = "Incremental"
  tags                = var.tags
  parameters_content = jsonencode({
    environment  = { value = azurerm_container_app_environment.quorum["private"].id }
    registry     = { value = azurerm_container_registry.runtime.login_server }
    pullIdentity = { value = azurerm_user_assigned_identity.quorum_pull["private"].id }
    publicKey    = { value = local.quorum_public_key }
  })
  template_content = jsonencode({
    "$schema"      = "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#"
    contentVersion = "1.0.0.0"
    parameters     = { for name in ["environment", "registry", "pullIdentity", "publicKey"] : name => { type = "string" } }
    resources = [{
      type       = "Microsoft.App/sessionPools"
      apiVersion = "2026-01-01"
      name       = local.quorum_pool_names[each.key]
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
        sessionNetworkConfiguration = { status = length(local.quorum_egress) > 0 ? "EgressEnabled" : "EgressDisabled" }
        scaleConfiguration          = { maxConcurrentSessions = each.value.max_sessions, readySessionInstances = 0 }
        dynamicPoolConfiguration = {
          lifecycleConfiguration = { lifecycleType = "Timed", cooldownPeriodInSeconds = 600 }
        }
        customContainerTemplate = {
          registryCredentials = { server = "[parameters('registry')]", identity = "[parameters('pullIdentity')]" }
          ingress             = { targetPort = 8080 }
          containers = [{
            name      = "quorum"
            image     = "[concat(parameters('registry'), '/quorum-worker@${each.value.worker_digest}')]"
            resources = { cpu = 1, memory = "2Gi" }
            env = concat(
              [{ name = "QUORUM_SESSION_PUBLIC_KEY", value = "[parameters('publicKey')]" }],
              length(local.quorum_egress) == 0 ? [] : [{ name = "WORKER_NETWORK_PROFILE", value = "${var.name}:${var.quorum.copilot_egress}" }]
            )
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
        value = "[reference(resourceId('Microsoft.App/sessionPools', '${local.quorum_pool_names[each.key]}'), '2026-01-01').poolManagementEndpoint]"
      }
    }
  })
  lifecycle {
    postcondition {
      condition     = trimsuffix(jsondecode(self.output_content).endpoint.value, "/") == "https://${local.quorum_pool_names[each.key]}.${azurerm_container_app_environment.quorum["private"].default_domain}"
      error_message = "The session endpoint must match the image-specific pool and its private DNS domain."
    }
  }
  depends_on = [
    azurerm_role_assignment.quorum_pull, azurerm_private_endpoint.services,
    azurerm_subnet_route_table_association.quorum,
    azurerm_subnet_network_security_group_association.quorum,
  ]
}

resource "azurerm_role_assignment" "quorum_executor" {
  for_each             = local.quorum_pools
  scope                = "${azurerm_resource_group.platform.id}/providers/Microsoft.App/sessionPools/${local.quorum_pool_names[each.key]}"
  role_definition_name = "Azure ContainerApps Session Executor"
  principal_id         = azurerm_user_assigned_identity.quorum["private"].principal_id
  depends_on           = [azurerm_resource_group_template_deployment.quorum]
}
