variable "collaboration" {
  description = "Private shared editing for the dashboard. Omit release to stage the identity, subnet, event service and empty document vault first."
  type = object({
    integration_address_space = string
    browser_client_id         = string
    release = optional(object({
      image_digest   = string
      secret_version = string
    }))
  })
  default = null
  validation {
    condition = var.collaboration == null ? true : try(
      var.quorum_applications != null && var.quorum.copilot_egress != "disabled" &&
      can(regex("(?i)^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$", var.collaboration.browser_client_id)) &&
      can(regex("(?i)^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$", var.quorum_host.api_audience)) &&
      !contains([lower(var.quorum_host.api_audience), lower(var.quorum_host.model_audience)], lower(var.collaboration.browser_client_id)) &&
      can(regex("^[a-zA-Z0-9._-]+$", var.quorum_host.api_scope)) &&
      can(regex("^(10[.]|172[.](1[6-9]|2[0-9]|3[01])[.]|192[.]168[.])", var.collaboration.integration_address_space)) &&
      var.collaboration.integration_address_space == "${cidrhost(var.collaboration.integration_address_space, 0)}/23" &&
      cidrhost("${cidrhost(var.collaboration.integration_address_space, 0)}/${split("/", var.address_space)[1]}", 0) != cidrhost(var.address_space, 0) &&
      (var.intent_host == null ? true : cidrhost("${cidrhost(var.intent_host.integration_address_space, 0)}/23", 0) != cidrhost(var.collaboration.integration_address_space, 0)) &&
      (var.collaboration.release == null ? true : (
        can(regex("^sha256:[a-f0-9]{64}$", var.collaboration.release.image_digest)) &&
        can(regex("^[a-f0-9]{32}$", var.collaboration.release.secret_version))
    )), false)
    error_message = "Shared editing requires private applications with routed egress, separate Entra browser and API registrations, an unused private /23 and a pinned image and document secret for release."
  }
}

locals {
  collaboration    = { for key, host in local.quorum_egress : key => var.collaboration if var.collaboration != null && var.quorum_applications != null && var.quorum_host != null }
  document_release = { for key, host in local.collaboration : key => host.release if host.release != null }
  document_secret  = "yjs-signing"
  document_settings = { for key, release in local.document_release : key => {
    AZURE_KEY_VAULT_URL      = azurerm_key_vault.documents[key].vault_uri
    YJS_TOKEN_SECRET_NAME    = local.document_secret
    YJS_TOKEN_SECRET_VERSION = release.secret_version
  } }
  collaboration_api_settings = merge({}, [for key, settings in local.document_settings : merge(settings, {
    AZURE_WEB_PUBSUB_ENDPOINT = "https://${azurerm_web_pubsub.events[key].hostname}"
    AZURE_WEB_PUBSUB_HUB      = "aidlc"
  })]...)
}

resource "azurerm_user_assigned_identity" "documents" {
  for_each            = local.collaboration
  name                = "${var.name}-yjs"
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
  tags                = var.tags
}

# The consent broker has write access to the OAuth vault. Keep the document
# signing secret out of that trust boundary and out of Terraform state.
resource "azurerm_key_vault" "documents" {
  for_each                      = local.collaboration
  name                          = "${var.name}-docs"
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

resource "azurerm_role_assignment" "document_reader" {
  for_each = merge([for key, identity in azurerm_user_assigned_identity.documents : {
    yjs = identity.principal_id
    api = azurerm_user_assigned_identity.control.principal_id
  }]...)
  scope                = azurerm_key_vault.documents["private"].id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = each.value
}

resource "azurerm_role_assignment" "documents_pull" {
  for_each             = azurerm_user_assigned_identity.documents
  scope                = azurerm_container_registry.runtime.id
  role_definition_name = "AcrPull"
  principal_id         = each.value.principal_id
}

resource "azurerm_role_assignment" "documents_blobs" {
  for_each             = azurerm_user_assigned_identity.documents
  scope                = azurerm_storage_container.artifacts["artifacts"].id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = each.value.principal_id
}

resource "azurerm_web_pubsub" "events" {
  for_each                      = local.collaboration
  name                          = "${var.name}-events"
  resource_group_name           = azurerm_resource_group.platform.name
  location                      = var.location
  sku                           = "Standard_S1"
  capacity                      = 1
  aad_auth_enabled              = true
  local_auth_enabled            = false
  public_network_access_enabled = false
  tags                          = var.tags
}

# The API negotiates membership-scoped connections and publishes events.
# No browser, document server or session identity gets a service role.
resource "azurerm_role_assignment" "events" {
  for_each             = azurerm_web_pubsub.events
  scope                = each.value.id
  role_definition_name = "Web PubSub Service Owner"
  principal_id         = azurerm_user_assigned_identity.control.principal_id
}

resource "azurerm_subnet_route_table_association" "documents" {
  for_each       = local.collaboration
  subnet_id      = azurerm_subnet.documents[each.key].id
  route_table_id = azurerm_route_table.quorum[each.key].id
  depends_on     = [azurerm_firewall_policy_rule_collection_group.quorum]
}

resource "azurerm_subnet" "documents" {
  for_each                        = local.collaboration
  name                            = "documents"
  resource_group_name             = azurerm_resource_group.platform.name
  virtual_network_name            = azurerm_virtual_network.platform.name
  address_prefixes                = [each.value.integration_address_space]
  default_outbound_access_enabled = false
  delegation {
    name = "documents"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_container_app_environment" "documents" {
  for_each                       = local.collaboration
  name                           = "${var.name}-documents"
  location                       = var.location
  resource_group_name            = azurerm_resource_group.platform.name
  infrastructure_subnet_id       = azurerm_subnet.documents[each.key].id
  internal_load_balancer_enabled = true
  public_network_access          = "Disabled"
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
  tags       = var.tags
  depends_on = [azurerm_subnet_route_table_association.documents]
}

resource "azurerm_private_dns_zone" "documents" {
  for_each            = local.collaboration
  name                = azurerm_container_app_environment.documents[each.key].default_domain
  resource_group_name = azurerm_resource_group.platform.name
  tags                = var.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "documents" {
  for_each            = local.collaboration
  name                = "documents"
  private_dns_zone_id = azurerm_private_dns_zone.documents[each.key].id
  virtual_network_id  = azurerm_virtual_network.platform.id
}

resource "azurerm_private_dns_a_record" "documents" {
  for_each            = local.collaboration
  name                = "*"
  private_dns_zone_id = azurerm_private_dns_zone.documents[each.key].id
  ttl                 = 60
  records             = [azurerm_container_app_environment.documents[each.key].static_ip_address]
  tags                = var.tags
}


locals {
  document_environment = { for key, release in local.document_release : key => merge(
    local.telemetry_settings, local.document_settings[key], {
      for name, value in local.quorum_route[key] : name => value if contains([
        "PLATFORM_PROVIDER", "AZURE_WORKFLOW_VERSION", "AZURE_RUNTIME_PROFILE", "AZURE_BLOB_ENDPOINT",
        "ENTRA_TENANT_ID", "ENTRA_API_AUDIENCE", "ENTRA_API_SCOPE", "ENTRA_PLATFORM_ADMIN_ROLE"
      ], name)
      }, {
      AZURE_YJS_CLIENT_ID = azurerm_user_assigned_identity.documents[key].client_id
      AZURE_POSTGRES_URL  = "postgres://${azurerm_user_assigned_identity.documents[key].name}@${azurerm_postgresql_flexible_server.platform.fqdn}/${azurerm_postgresql_flexible_server_database.platform.name}"
      YJS_CLUSTER_ENABLED = "true"
      YJS_SINGLE_REPLICA  = "true"
      YJS_BIND_HOST       = "0.0.0.0"
      PORT                = "1234"
    }
  ) }
}

resource "azurerm_container_app" "documents" {
  for_each                     = local.document_release
  name                         = "${var.name}-yjs"
  container_app_environment_id = azurerm_container_app_environment.documents[each.key].id
  resource_group_name          = azurerm_resource_group.platform.name
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"
  tags                         = var.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.documents[each.key].id]
  }
  registry {
    server   = azurerm_container_registry.runtime.login_server
    identity = azurerm_user_assigned_identity.documents[each.key].id
  }
  # Reachable from the private VNet through the environment's internal LB.
  ingress {
    external_enabled           = true
    allow_insecure_connections = false
    target_port                = 1234
    transport                  = "http"
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }
  template {
    min_replicas                     = 1
    max_replicas                     = 1
    termination_grace_period_seconds = 120
    container {
      name   = "documents"
      image  = "${azurerm_container_registry.runtime.login_server}/azure-yjs@${each.value.image_digest}"
      cpu    = 0.5
      memory = "1Gi"
      dynamic "env" {
        for_each = local.document_environment[each.key]
        content {
          name  = env.key
          value = env.value
        }
      }
      readiness_probe {
        transport = "HTTP"
        port      = 1234
        path      = "/readyz"
      }
      liveness_probe {
        transport = "HTTP"
        port      = 1234
        path      = "/livez"
      }
    }
  }
  depends_on = [
    azurerm_private_endpoint.services, azurerm_private_endpoint.quorum_host,
    azurerm_role_assignment.documents_pull, azurerm_role_assignment.documents_blobs,
    azurerm_role_assignment.document_reader, azurerm_private_dns_zone_virtual_network_link.services
  ]
}

output "collaboration_bootstrap" {
  value = one([for key, identity in azurerm_user_assigned_identity.documents : {
    principal_name      = identity.name
    principal_id        = identity.principal_id
    registry_repository = "${azurerm_container_registry.runtime.login_server}/azure-yjs"
    vault_url           = azurerm_key_vault.documents[key].vault_uri
    secret_name         = local.document_secret
  }])
}

# Browser-visible build inputs only. Private origin routes preserve /api and
# must match the consent prefix before the general dashboard route.
output "collaboration_deployment" {
  value = one([for key, app in azurerm_container_app.documents : {
    frontend = {
      VITE_AUTH_PROVIDER           = "entra"
      VITE_ENTRA_CLIENT_ID         = local.collaboration[key].browser_client_id
      VITE_ENTRA_TENANT_ID         = var.tenant_id
      VITE_ENTRA_API_SCOPE         = "api://${var.quorum_host.api_audience}/${var.quorum_host.api_scope}"
      VITE_APP_ORIGIN              = var.quorum_applications.application_origin
      VITE_API_BASE_URL            = "${var.quorum_applications.application_origin}/api"
      VITE_YJS_SERVER_URL          = "wss://${app.ingress[0].fqdn}"
      VITE_REALTIME_PROVIDER       = "azure-web-pubsub"
      VITE_COPILOT_CONSENT_ENABLED = "true"
    }
    entra_redirect   = "${var.quorum_applications.application_origin}/auth/callback"
    consent_redirect = local.quorum_app_settings.broker.COPILOT_OAUTH_REDIRECT_URI
    routes = {
      "/api/agent-auth/copilot/" = "https://${azurerm_function_app_flex_consumption.applications["broker"].default_hostname}"
      "/api/"                    = "https://${azurerm_function_app_flex_consumption.applications["api"].default_hostname}"
    }
  }])
}
