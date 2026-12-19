# AcrPush is registry-wide. Reuse the one dedicated publisher, with an
# independent opt-in and release binding, even before an intent pool exists.
variable "intent_publication" {
  type     = bool
  default  = false
  nullable = false
  validation {
    condition     = !var.intent_publication || var.quorum_worker_publisher != null
    error_message = "Intent publication requires the foundation's dedicated registry publisher."
  }
}

variable "intent_applications" {
  description = "Deployment binding for three stopped private intent Functions sites."
  type = object({
    controller_hostname = string
    hub_name            = string
    storage_account     = string
    workflow_version    = string
    runtime_profile     = string
    oauth_client_id     = string
    github = optional(object({
      app_id     = string
      app_key_id = string
      repositories = list(object({
        projectId                 = string
        repo                      = string
        repositoryId              = number
        installationId            = number
        baseBranch                = string
        issueReaderInstallationId = optional(number)
        checks                    = optional(string)
      }))
    }))
  })
  default = null
  validation {
    condition = var.intent_applications == null ? true : (
      var.intent_publication && var.intent_pool != null &&
      !can(regex("[.](scm|privatelink)[.]azurewebsites[.]net$", var.intent_applications.controller_hostname)) &&
      can(regex("^${var.name}-intent-controller(-[a-z0-9]+)?([.][a-z0-9-]+)?[.]azurewebsites[.]net$", var.intent_applications.controller_hostname)) &&
      can(regex("^[A-Za-z][A-Za-z0-9]{2,44}$", var.intent_applications.hub_name)) &&
      can(regex("^[a-z0-9]{3,24}$", var.intent_applications.storage_account)) &&
      !contains(["${var.name}qjobs", "${var.name}objects"], var.intent_applications.storage_account) &&
      can(regex("^[a-zA-Z0-9._-]+$", var.intent_applications.oauth_client_id)) &&
      trimspace(var.intent_applications.workflow_version) != "" && trimspace(var.intent_applications.runtime_profile) != ""
    )
    error_message = "Supply a private controller, dedicated hub storage, pinned workflow and OAuth client with an approved intent pool and publisher."
  }
  validation {
    condition = try(var.intent_applications.github, null) == null ? true : (
      can(regex("^[1-9][0-9]{0,15}$", var.intent_applications.github.app_id)) &&
      can(regex("^https://[a-z0-9-]+[.]vault[.]azure[.]net/keys/[A-Za-z0-9-]{1,127}/[a-f0-9]{32}$", var.intent_applications.github.app_key_id)) &&
      length(var.intent_applications.github.repositories) > 0 &&
      alltrue([for repo in var.intent_applications.github.repositories : repo.checks == null ? true : contains(["typescript-v1", "typescript-npm-v1"], repo.checks)])
    )
    error_message = "GitHub publication requires a numeric App ID, a versioned Key Vault key URI and repository bindings with a supported check profile."
  }
}

variable "intent_dashboard" {
  description = "Opt in the stopped dashboard API to a specific approved intent release. No worker or task hub credentials."
  type = object({
    release_sha256 = string
    model          = string
    issue_reader   = optional(object({ app_id = string, app_key_id = string }))
  })
  default = null

  validation {
    condition = var.intent_dashboard == null ? true : try(
      var.intent_host != null && var.intent_drain_verifier != null && var.quorum_applications != null &&
      var.intent_applications.workflow_version == var.quorum_host.workflow_version &&
      var.intent_applications.runtime_profile == var.quorum_host.runtime_profile &&
      var.intent_applications.oauth_client_id == var.quorum_host.oauth_client_id &&
      can(regex("^[a-f0-9]{64}$", var.intent_dashboard.release_sha256)) &&
      can(regex("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$", var.intent_dashboard.model)) &&
    lower(var.intent_dashboard.model) != "auto", false)
    error_message = "A pinned digest and model, managed intent drain and an API with matching workflow, runtime and OAuth client are required."
  }
  validation {
    condition = var.intent_dashboard == null ? true : (
      try(anytrue([for r in var.intent_applications.github.repositories : r.issueReaderInstallationId != null]), false) ?
      try(
        can(regex("^[1-9][0-9]{0,15}$", var.intent_dashboard.issue_reader.app_id)) &&
        can(regex("^https://[a-z0-9-]+[.]vault[.]azure[.]net/keys/[A-Za-z0-9-]{1,127}/[a-f0-9]{32}$", var.intent_dashboard.issue_reader.app_key_id)) &&
        var.intent_dashboard.issue_reader.app_id != var.intent_applications.github.app_id &&
        lower(dirname(var.intent_dashboard.issue_reader.app_key_id)) != lower(dirname(var.intent_applications.github.app_key_id)),
      false) : var.intent_dashboard.issue_reader == null
    )
    error_message = "Issue import needs a separate reader App and versioned signing key only when a repository has an issue reader installation."
  }
}

locals {
  # Only stable non-secret routing inputs enter the journal fingerprint.
  # The digest is verified against the actual manifest at each transition.
  intent_dashboard = var.intent_dashboard == null ? null : merge({
    APPLICATION_ORIGIN        = try(var.quorum_applications.application_origin, null)
    ENTRA_API_AUDIENCE        = try(var.quorum_host.api_audience, null)
    ENTRA_API_SCOPE           = try(var.quorum_host.api_scope, null)
    ENTRA_PLATFORM_ADMIN_ROLE = try(var.quorum_host.admin_role, null)
    INTENT_COPILOT_MODEL      = var.intent_dashboard.model
    }, var.intent_dashboard.issue_reader == null ? {} : {
    INTENT_GITHUB_READER_APP_ID = var.intent_dashboard.issue_reader.app_id
    INTENT_GITHUB_READER_KEY_ID = var.intent_dashboard.issue_reader.app_key_id
  })
  intent_launch_settings = local.intent_dashboard == null ? {} : merge(local.intent_dashboard, {
    AZURE_INTENT_START_ENABLED = "true"
    INTENT_HUB_NAME            = try(var.intent_applications.hub_name, null)
    INTENT_STORAGE_ACCOUNT     = try(var.intent_applications.storage_account, null)
    INTENT_RELEASE_SHA256      = var.intent_dashboard.release_sha256
  })
  intent_github = try(var.intent_applications.github, null)
  intent_github_api_settings = local.intent_github == null ? {} : {
    INTENT_GITHUB_REPOSITORIES = jsonencode([for repo in local.intent_github.repositories : {
      for name, value in repo : name => value if value != null
    }])
  }
  intent_github_controller_settings = local.intent_github == null ? {} : merge(local.intent_github_api_settings, {
    INTENT_GITHUB_APP_ID     = local.intent_github.app_id
    INTENT_GITHUB_APP_KEY_ID = local.intent_github.app_key_id
  })
  intent_apps  = var.intent_applications == null || length(local.intent) == 0 || !var.intent_publication ? {} : { private = var.intent_applications }
  intent_sites = merge(coalesce(var.intent_private_endpoints, {}), { for key, app in local.intent_apps : "controller" => app.controller_hostname })
  intent_publisher = var.intent_publication && var.quorum_worker_publisher != null ? merge(local.quorum_registry, {
    kind      = "intent-worker"
    client_id = var.quorum_worker_publisher.client_id
  }) : null
}

output "intent_worker_publication" {
  value      = local.intent_publisher
  depends_on = [azurerm_role_assignment.quorum_publisher, azurerm_private_endpoint.services]
}

# Keep OneDeploy receipts separate from the runtime and Quorum journals.
resource "azurerm_storage_container" "intent_releases" {
  for_each              = local.intent_apps
  name                  = "intent-releases"
  storage_account_id    = azurerm_storage_account.artifacts.id
  container_access_type = "private"
  lifecycle { prevent_destroy = true }
}

resource "azurerm_role_assignment" "intent_releases" {
  for_each           = local.intent_apps
  scope              = azurerm_storage_container.intent_releases[each.key].id
  role_definition_id = azurerm_role_definition.quorum_journal[0].role_definition_resource_id
  principal_id       = var.deployer_object_id
  principal_type     = "ServicePrincipal"
  lifecycle {
    precondition {
      condition = (
        !contains([for identity in local.quorum_runtime_identities : lower(identity.principal_id)], lower(var.deployer_object_id)) &&
        !contains([for identity in local.quorum_runtime_identities : lower(identity.client_id)], lower(var.deployer_client_id))
      )
      error_message = "Deployment and journal access must be separate from runtime identities."
    }
  }
}

locals {
  intent_settings = one([for key, app in local.intent_apps : {
    for role, identity in local.intent_identities : "azure-intent-${role}" => merge(local.telemetry_settings, {
      for name, value in local.intent_controller_settings : name => value
      if !contains(["AZURE_INTENT_CONTROLLER_ENABLED", "INTENT_SESSION_POOL_ORIGIN", "INTENT_RUNTIME_VERSION"], name)
      }, {
      AZURE_WORKFLOW_VERSION = app.workflow_version
      AZURE_RUNTIME_PROFILE  = app.runtime_profile
      AZURE_POSTGRES_URL     = "postgres://${identity.name}@${azurerm_postgresql_flexible_server.platform.fqdn}/${azurerm_postgresql_flexible_server_database.platform.name}"
      }, local.intent_bootstrap[role], role == "controller" ? local.intent_github_controller_settings : {}, role == "broker" ? {
      AZURE_KEY_VAULT_URL           = azurerm_key_vault.broker.vault_uri
      AZURE_COPILOT_TOKEN_VAULT_URL = var.intent_host == null ? "https://${var.name}-tokens.vault.azure.net/" : azurerm_key_vault.quorum_tokens[key].vault_uri
      } : {
      AZURE_BLOB_ENDPOINT = azurerm_storage_account.artifacts.primary_blob_endpoint
      }, role == "controller" ? {
      INTENT_SESSION_POOL_ORIGIN                                                      = local.intent_controller_settings.INTENT_SESSION_POOL_ORIGIN
      INTENT_RUNTIME_VERSION                                                          = local.intent_workers[local.intent_active_key].runtime_version
      AzureFunctionsJobHost__extensions__durableTask__hubName                         = app.hub_name
      AzureFunctionsJobHost__extensions__durableTask__storageProvider__connectionName = "IntentStorage"
      IntentStorage__credential                                                       = "managedidentity"
      IntentStorage__clientId                                                         = identity.client_id
      } : { COPILOT_OAUTH_CLIENT_ID = app.oauth_client_id },
      role != "controller" ? {} : var.intent_host == null ? {
        IntentStorage__blobServiceUri  = "https://${app.storage_account}.blob.core.windows.net/"
        IntentStorage__queueServiceUri = "https://${app.storage_account}.queue.core.windows.net/"
        IntentStorage__tableServiceUri = "https://${app.storage_account}.table.core.windows.net/"
        } : {
        AzureFunctionsJobHost__extensions__durableTask__storageProvider__partitionCount = tostring(var.intent_host.partition_count)
        IntentStorage__blobServiceUri                                                   = azurerm_storage_account.intent["jobs"].primary_blob_endpoint
        IntentStorage__queueServiceUri                                                  = azurerm_storage_account.intent["jobs"].primary_queue_endpoint
        IntentStorage__tableServiceUri                                                  = azurerm_storage_account.intent["jobs"].primary_table_endpoint
    })
  }])
}

output "intent_github_api_settings" {
  description = "Matching repository bindings for an independently managed dashboard API."
  value       = local.intent_github_api_settings
}

output "intent_deployment" {
  value = one([for key, app in local.intent_apps : merge(local.quorum_registry, local.intent_dashboard == null ? {} : { dashboard = local.intent_dashboard }, local.intent_drain ? { drain_client_id = var.intent_drain_verifier.client_id } : {}, {
    kind          = "intent-applications"
    client_id     = var.deployer_client_id
    publisher_id  = var.quorum_worker_publisher.client_id
    journal_url   = "${azurerm_storage_account.artifacts.primary_blob_endpoint}intent-releases/applications.json"
    sites         = { for role, host in local.intent_sites : "azure-intent-${role}" => "${azurerm_resource_group.platform.id}/providers/Microsoft.Web/sites/${var.name}-intent-${role}" }
    hostnames     = local.intent_sites
    settings      = local.intent_settings
    worker_digest = local.intent_workers[local.intent_active_key].worker_digest
    pool_origin   = local.intent_controller_settings.INTENT_SESSION_POOL_ORIGIN
    pool_settings = {
      max_sessions      = local.intent_workers[local.intent_active_key].max_sessions
      copilot_egress    = var.intent_pool.copilot_egress
      public_key_sha256 = sha256(local.intent_public_key)
      route_sha256      = sha256(local.intent_dashboard == null ? jsonencode(local.intent_settings) : jsonencode({ settings = local.intent_settings, dashboard = local.intent_dashboard }))
    }
  })])
  depends_on = [azurerm_function_app_flex_consumption.intent, azurerm_private_endpoint.intent, azurerm_role_assignment.intent_executor, azurerm_role_assignment.intent_key, azurerm_role_assignment.intent_releases, azurerm_role_assignment.quorum_release_reader]
}
