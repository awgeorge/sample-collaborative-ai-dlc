mock_provider "azurerm" {}

variables {
  subscription_id          = "11111111-1111-1111-1111-111111111111"
  tenant_id                = "22222222-2222-2222-2222-222222222222"
  deployer_client_id       = "33333333-3333-3333-3333-333333333333"
  deployer_object_id       = "55555555-5555-5555-5555-555555555555"
  location                 = "test-region"
  name                     = "aidlctest"
  postgres_admin_object_id = "44444444-4444-4444-4444-444444444444"
  postgres_admin_name      = "test-bootstrap"
  postgres_admin_type      = "ServicePrincipal"
  address_space            = "10.240.0.0/20"
  tags                     = { environment = "test", owner = "fixture" }
  postgres_sku             = "GP_Standard_D2s_v3"
  postgres_storage_mb      = 32768
  backup_retention_days    = 14
}

run "foundation_is_private_and_passwordless" {
  command = plan
  assert {
    condition = (
      azurerm_postgresql_flexible_server.platform.public_network_access_enabled == false &&
      azurerm_postgresql_flexible_server.platform.authentication[0].password_auth_enabled == false &&
      azurerm_postgresql_flexible_server.platform.authentication[0].active_directory_auth_enabled == true
    )
    error_message = "PostgreSQL must be private and Entra-only."
  }
  assert {
    condition = (
      azurerm_storage_account.artifacts.public_network_access == "Disabled" &&
      azurerm_storage_account.artifacts.shared_access_key_enabled == false &&
      azurerm_storage_account.artifacts.allow_nested_items_to_be_public == false &&
      azurerm_storage_account.artifacts.blob_properties[0].versioning_enabled == true &&
      azurerm_storage_account.artifacts.blob_properties[0].delete_retention_policy[0].days == var.backup_retention_days &&
      azurerm_storage_account.artifacts.blob_properties[0].delete_retention_policy[0].permanent_delete_enabled == false &&
      azurerm_storage_account.artifacts.blob_properties[0].container_delete_retention_policy[0].days == var.backup_retention_days
    )
    error_message = "Artifact storage must be private, versioned and use identity rather than account keys."
  }
  assert {
    condition = (
      azurerm_key_vault.broker.public_network_access_enabled == false &&
      azurerm_key_vault.broker.purge_protection_enabled == true &&
      azurerm_key_vault.broker.rbac_authorization_enabled == true
    )
    error_message = "Broker secrets require private, purge-protected RBAC storage."
  }
  assert {
    condition     = length(azurerm_management_lock.foundation) == 1
    error_message = "Foundation deletion protection must default on."
  }
  assert {
    condition = (
      azurerm_key_vault_key.gateway.key_type == "EC" &&
      azurerm_key_vault_key.gateway.curve == "P-256" &&
      azurerm_role_assignment.broker_verifier.role_definition_name == "Key Vault Reader"
    )
    error_message = "Grant signing must match ES256 and the broker must only verify, not sign."
  }
  assert {
    condition = (
      azurerm_container_registry.runtime.admin_enabled == false &&
      azurerm_container_registry.runtime.public_network_access_enabled == false
    )
    error_message = "The image registry must not expose admin passwords or public access."
  }
}

run "quorum_is_absent_by_default" {
  command = plan
  assert {
    condition = (
      length(azurerm_resource_group_template_deployment.quorum) == 0 &&
      length(azurerm_user_assigned_identity.quorum) == 0 &&
      length(azurerm_user_assigned_identity.quorum_pull) == 0 &&
      length(azurerm_role_assignment.quorum_publisher) == 0 &&
      length(azurerm_role_assignment.quorum_release_reader) == 0 &&
      length(azurerm_storage_container.quorum_releases) == 0 &&
      length(azurerm_role_definition.quorum_journal) == 0 &&
      length(azurerm_role_assignment.quorum_releases) == 0 &&
      length(azurerm_role_assignment.quorum_drain_queues) == 0 &&
      length(azurerm_role_assignment.quorum_drain_instances) == 0 &&
      length(azurerm_role_assignment.quorum_drain_sessions) == 0 &&
      output.quorum_activation == null &&
      length(azurerm_storage_queue.quorum) == 0 &&
      length(azurerm_storage_table.quorum_instances) == 0 &&
      output.quorum_drain == null &&
      output.quorum_worker_publication == null &&
      length(azurerm_container_app_environment.quorum) == 0 &&
      length(azurerm_key_vault_key.quorum) == 0 &&
      length(azurerm_function_app_flex_consumption.quorum) == 0 &&
      length(azurerm_storage_account.quorum) == 0 &&
      length(azurerm_key_vault.quorum_tokens) == 0 &&
      output.quorum_controller_settings == null && output.quorum_consent_settings == null
    )
    error_message = "The default foundation must contain no Quorum sessions or identities."
  }
}

run "quorum_qualification" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("worker-fixture")}", max_sessions = 3 }
  }

  assert {
    condition = (
      azurerm_container_app_environment.quorum["private"].internal_load_balancer_enabled &&
      azurerm_container_app_environment.quorum["private"].public_network_access == "Disabled" &&
      !azurerm_subnet.quorum_pool["private"].default_outbound_access_enabled &&
      length(azurerm_firewall.quorum) == 0 &&
      length(azurerm_public_ip.quorum_firewall) == 0 &&
      length(azurerm_subnet_route_table_association.quorum) == 0 &&
      length(azurerm_subnet_network_security_group_association.quorum) == 0 &&
      azurerm_key_vault_key.quorum["private"].curve == "P-256" &&
      azurerm_key_vault_key.quorum["private"].name != azurerm_key_vault_key.gateway.name &&
      azurerm_role_assignment.quorum_executor["private"].role_definition_name == "Azure ContainerApps Session Executor" &&
      azurerm_role_assignment.quorum_pull["private"].role_definition_name == "AcrPull"
    )
    error_message = "Keep the pool internal with a dedicated signing key, pull and executor roles."
  }

  assert {
    condition = alltrue([for pool in jsondecode(azurerm_resource_group_template_deployment.quorum["private"].template_content).resources : (
      pool.type == "Microsoft.App/sessionPools" &&
      pool.identity.type == "UserAssigned" &&
      keys(pool.identity.userAssignedIdentities) == ["[parameters('pullIdentity')]"] &&
      pool.properties.managedIdentitySettings[0].lifecycle == "None" &&
      pool.properties.managedIdentitySettings[0].identity == pool.properties.customContainerTemplate.registryCredentials.identity &&
      pool.properties.sessionNetworkConfiguration.status == "EgressDisabled" &&
      pool.properties.dynamicPoolConfiguration.lifecycleConfiguration.cooldownPeriodInSeconds == 600 &&
      pool.properties.scaleConfiguration.maxConcurrentSessions == 3 &&
      pool.properties.scaleConfiguration.readySessionInstances == 0 &&
      !can(pool.properties.secrets) &&
      pool.properties.customContainerTemplate.ingress.targetPort == 8080 &&
      length(pool.properties.customContainerTemplate.containers) == 1 &&
      pool.properties.customContainerTemplate.containers[0].env == [{ name = "QUORUM_SESSION_PUBLIC_KEY", value = "[parameters('publicKey')]" }] &&
      strcontains(pool.properties.customContainerTemplate.containers[0].image, "/quorum-worker@${var.quorum.worker_digest}")
    )])
    error_message = "The pool must run only the pinned worker with a public key and no worker identity or outbound traffic."
  }
}

run "quorum_rejects_mutable_image" {
  command = plan
  variables {
    quorum = { worker_digest = "latest", max_sessions = 1 }
  }
  expect_failures = [var.quorum]
}

run "host_needs_a_pool" {
  command = plan
  variables {
    quorum_host = {
      hub_name         = "QuorumEditV1"
      model_audience   = "66666666-6666-6666-6666-666666666666"
      api_audience     = "77777777-7777-7777-7777-777777777777"
      api_scope        = "access"
      admin_role       = "admin"
      oauth_client_id  = "fixture"
      workflow_version = "test"
      runtime_profile  = "quorum-v1"
      max_instances    = 40
    }
  }
  expect_failures = [var.quorum_host]
}

run "quorum_rejects_excess_partitions" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("worker-fixture")}", max_sessions = 3 }
    quorum_host = {
      hub_name         = "QuorumEditV1"
      partition_count  = 17
      model_audience   = "66666666-6666-6666-6666-666666666666"
      api_audience     = "77777777-7777-7777-7777-777777777777"
      api_scope        = "access"
      admin_role       = "admin"
      oauth_client_id  = "fixture"
      workflow_version = "test"
      runtime_profile  = "quorum-v1"
      max_instances    = 40
    }
  }
  expect_failures = [var.quorum_host]
}

run "quorum_model_only" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("worker-fixture")}", max_sessions = 3 }
    quorum_host = {
      hub_name         = "QuorumEditV1"
      partition_count  = 16
      model_audience   = "66666666-6666-6666-6666-666666666666"
      api_audience     = "77777777-7777-7777-7777-777777777777"
      api_scope        = "access"
      admin_role       = "admin"
      oauth_client_id  = "fixture"
      workflow_version = "test"
      runtime_profile  = "quorum-v1"
      max_instances    = 40
    }
  }
  assert {
    condition = (
      output.quorum_controller_settings["AzureFunctionsJobHost__extensions__durableTask__storageProvider__partitionCount"] == "16" &&
      length(azurerm_function_app_flex_consumption.quorum) == 1 &&
      length(azurerm_storage_account.quorum) == 2 &&
      length(azurerm_subnet_route_table_association.quorum_host) == 0 &&
      length(azurerm_private_endpoint.quorum_host) == 6 &&
      length(azurerm_private_endpoint.quorum_model) == 1 &&
      length(azurerm_function_app_flex_consumption.applications) == 0 &&
      output.quorum_deployment == null
    )
    error_message = "Existing private host plans must not create any additional applications."
  }
}

run "quorum_applications_require_host" {
  command = plan
  variables {
    quorum_applications = {
      application_origin   = "https://app.example.org"
      oauth_secret_name    = "oauth-client"
      oauth_secret_version = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  }
  expect_failures = [var.quorum_applications]
}

run "reject_unbound_quorum_activation" {
  command = plan
  variables { quorum_activation = {} }
  expect_failures = [var.quorum_activation]
}

run "quorum_private_host" {
  command = plan
  variables {
    quorum_activation = { initialize_hub = true }
    telemetry         = { collector_host = "otel.internal.example", environment = "test", sample_ratio = 0.25 }
    quorum_drain_verifier = {
      client_id = "99999999-7777-0000-0000-000000000001"
      object_id = "99999999-7777-0000-0000-000000000002"
    }
    quorum_worker_publisher = {
      client_id = "88888888-0000-0000-0000-000000000001"
      object_id = "88888888-0000-0000-0000-000000000002"
    }
    quorum = {
      worker_digest        = "sha256:${sha256("base-worker")}"
      max_sessions         = 2
      additional_workers   = { "sha256:${sha256("worker-fixture")}" = 3 }
      active_worker_digest = "sha256:${sha256("worker-fixture")}"
    }
    quorum_host = {
      hub_name         = "QuorumEditV1"
      model_audience   = "66666666-6666-6666-6666-666666666666"
      api_audience     = "77777777-7777-7777-7777-777777777777"
      api_scope        = "access"
      admin_role       = "admin"
      oauth_client_id  = "fixture"
      workflow_version = "test"
      runtime_profile  = "quorum-v1"
      max_instances    = 40
    }
    quorum_applications = {
      application_origin   = "https://app.example.org"
      oauth_secret_name    = "oauth-client"
      oauth_secret_version = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  }
  override_resource {
    target          = azurerm_resource_group.platform
    override_during = plan
    values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform" }
  }
  override_resource {
    target          = azurerm_function_app_flex_consumption.applications["api"]
    override_during = plan
    values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Web/sites/aidlctest-api", default_hostname = "aidlctest-api.region.azurewebsites.net" }
  }
  override_resource {
    target          = azurerm_function_app_flex_consumption.applications["broker"]
    override_during = plan
    values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Web/sites/aidlctest-broker", default_hostname = "aidlctest-broker.region.azurewebsites.net" }
  }
  override_resource {
    target          = azurerm_key_vault.broker
    override_during = plan
    values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.KeyVault/vaults/aidlctest-broker", vault_uri = "https://aidlctest-broker.vault.azure.net/" }
  }
  override_resource {
    target          = azurerm_postgresql_flexible_server.platform
    override_during = plan
    values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.DBforPostgreSQL/flexibleServers/aidlctest-postgres", fqdn = "aidlctest-postgres.postgres.database.azure.com" }
  }
  override_resource {
    target          = azurerm_role_definition.quorum_journal[0]
    override_during = plan
    values          = { role_definition_resource_id = "/subscriptions/11111111-1111-1111-1111-111111111111/providers/Microsoft.Authorization/roleDefinitions/88888888-0000-0000-0000-000000000099" }
  }
  override_resource {
    target          = azurerm_storage_container.quorum_releases[0]
    override_during = plan
    values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Storage/storageAccounts/aidlctestobjects/blobServices/default/containers/quorum-releases" }
  }
  override_resource {
    target          = azurerm_storage_account.artifacts
    override_during = plan
    values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Storage/storageAccounts/aidlctestobjects", primary_blob_endpoint = "https://aidlctestobjects.blob.core.windows.net/" }
  }
  override_resource {
    target          = azurerm_container_app_environment.quorum["private"]
    override_during = plan
    values = {
      id                = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.App/managedEnvironments/aidlctest-quorum"
      default_domain    = "fixture.region.azurecontainerapps.io"
      static_ip_address = "10.240.4.10"
    }
  }
  override_resource {
    target          = azurerm_user_assigned_identity.quorum_pull["private"]
    override_during = plan
    values = {
      id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-quorum-pull"
      client_id    = "00000000-0000-0000-0000-000000000004"
      principal_id = "99999999-0000-0000-0000-000000000004"
    }
  }
  override_resource {
    target          = azurerm_container_registry.runtime
    override_during = plan
    values = {
      id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ContainerRegistry/registries/aidlctestimages"
      login_server = "aidlctestimages.azurecr.io"
    }
  }
  override_resource {
    target          = azurerm_user_assigned_identity.control
    override_during = plan
    values = {
      id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-control"
      client_id    = "00000000-0000-0000-0000-000000000001"
      principal_id = "99999999-0000-0000-0000-000000000001"
    }
  }
  override_resource {
    target          = azurerm_user_assigned_identity.broker
    override_during = plan
    values = {
      id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-broker"
      client_id    = "00000000-0000-0000-0000-000000000002"
      principal_id = "99999999-0000-0000-0000-000000000002"
    }
  }
  override_resource {
    target          = azurerm_user_assigned_identity.quorum["private"]
    override_during = plan
    values = {
      id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-quorum"
      client_id    = "00000000-0000-0000-0000-000000000003"
      principal_id = "99999999-0000-0000-0000-000000000003"
    }
  }
  override_resource {
    target          = azurerm_storage_account.quorum["jobs"]
    override_during = plan
    values = {
      id                     = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Storage/storageAccounts/aidlctestqjobs"
      primary_blob_endpoint  = "https://aidlctestqjobs.blob.core.windows.net/"
      primary_queue_endpoint = "https://aidlctestqjobs.queue.core.windows.net/"
      primary_table_endpoint = "https://aidlctestqjobs.table.core.windows.net/"
    }
  }
  override_resource {
    target          = azurerm_key_vault_key.quorum["private"]
    override_during = plan
    values = {
      id                      = "https://aidlctest-broker.vault.azure.net/keys/quorum-sessions/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      public_key_pem          = "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2uulZhsLYrvFMkxAjaR0HqfzLff4\nZWN57bAZWzwbA/WSfBdPsB5nkuUtU+/lXJdZmT8Y1dswpahATbK6ah3uPA==\n-----END PUBLIC KEY-----\n"
      resource_versionless_id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.KeyVault/vaults/aidlctest-broker/keys/quorum-sessions"
    }
  }
  override_resource {
    target          = azurerm_key_vault.quorum_tokens["private"]
    override_during = plan
    values = {
      id        = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.KeyVault/vaults/aidlctest-tokens"
      vault_uri = "https://aidlctest-tokens.vault.azure.net/"
    }
  }
  override_resource {
    target          = azurerm_resource_group_template_deployment.quorum["sha256:4ade06f924a4931043b4c62b7214f2469606d1fbbfef34cba46fdb6b636202a5"]
    override_during = plan
    values          = { output_content = "{\"endpoint\":{\"value\":\"https://aidlctestquorum4ade06f924a4931043b4c62b7214f2469606d1fb.fixture.region.azurecontainerapps.io/\"}}" }
  }
  override_resource {
    target          = azurerm_function_app_flex_consumption.quorum["private"]
    override_during = plan
    values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Web/sites/aidlctest-quorum", default_hostname = "aidlctest-quorum.region.azurewebsites.net" }
  }
  assert {
    condition = (
      alltrue([for app in merge(azurerm_function_app_flex_consumption.applications, azurerm_function_app_flex_consumption.quorum) : (
        app.app_settings["AIDLC_OTEL_ENABLED"] == "true" &&
        app.app_settings["AIDLC_OTEL_ENVIRONMENT"] == "test" &&
        app.app_settings["OTEL_EXPORTER_OTLP_ENDPOINT"] == "https://otel.internal.example" &&
        app.app_settings["OTEL_TRACES_SAMPLER_ARG"] == "0.25"
      )]) &&
      alltrue([for pool in azurerm_resource_group_template_deployment.quorum : !strcontains(pool.template_content, "OTEL")])
    )
    error_message = "Only the trusted Functions sites should receive the collector configuration."
  }
  assert {
    condition = (
      output.quorum_activation.drain_client_id == var.quorum_drain_verifier.client_id &&
      output.quorum_activation.route_sha256 == output.quorum_deployment.pool_settings.route_sha256 &&
      length(output.quorum_activation.sites) == 3 &&
      azurerm_storage_table.quorum_instances[0].name == "QuorumEditV1Instances" &&
      length(azurerm_storage_queue.quorum) == 5 &&
      azurerm_storage_queue.quorum["control-03"].name == "quorumeditv1-control-03" &&
      azurerm_storage_queue.quorum["workitems"].name == "quorumeditv1-workitems" &&
      output.quorum_drain.client_id == var.quorum_drain_verifier.client_id &&
      output.quorum_drain.database_user == "aidlctest-quorum-drain" &&
      output.quorum_drain.hub_name == var.quorum_host.hub_name &&
      output.quorum_drain.partition_count == 4 &&
      !contains(keys(output.quorum_controller_settings), "AzureFunctionsJobHost__extensions__durableTask__storageProvider__partitionCount") &&
      azurerm_role_assignment.quorum_drain_queues[0].role_definition_name == "Reader" &&
      azurerm_role_assignment.quorum_drain_queues[0].scope == "${azurerm_storage_account.quorum["jobs"].id}/queueServices/default" &&
      azurerm_role_assignment.quorum_drain_queues[0].principal_id == var.quorum_drain_verifier.object_id &&
      azurerm_role_assignment.quorum_drain_instances[0].role_definition_name == "Storage Table Data Reader" &&
      azurerm_role_assignment.quorum_drain_instances[0].principal_id == var.quorum_drain_verifier.object_id &&
      azurerm_role_assignment.quorum_drain_instances[0].scope == "${azurerm_storage_account.quorum["jobs"].id}/tableServices/default/tables/QuorumEditV1Instances" &&
      length(azurerm_role_assignment.quorum_drain_sessions) == 2 &&
      alltrue([for key, role in azurerm_role_assignment.quorum_drain_sessions :
        role.role_definition_name == "Azure ContainerApps Session Executor" &&
        role.principal_id == var.quorum_drain_verifier.object_id &&
        role.scope == azurerm_role_assignment.quorum_executor[key].scope
      ])
    )
    error_message = "Limit the dedicated drain verifier to the hub instance table, queue metadata and configured sessions."
  }
  assert {
    condition = (
      output.quorum_deployment.journal_url == "https://aidlctestobjects.blob.core.windows.net/quorum-releases/applications.json" &&
      azurerm_storage_container.quorum_releases[0].container_access_type == "private" &&
      azurerm_storage_container.quorum_releases[0].storage_account_id == azurerm_storage_account.artifacts.id &&
      azurerm_role_assignment.quorum_releases[0].principal_id == var.deployer_object_id &&
      azurerm_role_assignment.quorum_releases[0].role_definition_id == azurerm_role_definition.quorum_journal[0].role_definition_resource_id &&
      azurerm_role_definition.quorum_journal[0].scope == azurerm_resource_group.platform.id &&
      length(azurerm_role_definition.quorum_journal[0].permissions) == 1 &&
      length(azurerm_role_definition.quorum_journal[0].permissions[0].actions) == 0 &&
      azurerm_role_definition.quorum_journal[0].permissions[0].data_actions == toset([
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write",
      ]) &&
      azurerm_role_assignment.quorum_releases[0].scope == azurerm_storage_container.quorum_releases[0].id &&
      !contains(keys(azurerm_role_assignment.control_blobs), "quorum-releases") &&
      !contains(keys(output.quorum_worker_publication), "journal_url")
    )
    error_message = "Only the application deployer gets release checkpoints, isolated from runtime data and image publication."
  }
  assert {
    condition = (
      length(azurerm_resource_group_template_deployment.quorum) == 2 &&
      length(azurerm_role_assignment.quorum_executor) == 2 &&
      length(azurerm_container_app_environment.quorum) == 1 &&
      azurerm_resource_group_template_deployment.quorum["private"].name == "aidlctestquorum${substr(sha256("base-worker"), 0, 40)}" &&
      output.quorum_deployment.worker_digest == var.quorum.active_worker_digest &&
      output.quorum_deployment.pool_settings.max_sessions == 3 &&
      output.quorum_deployment.pool_settings.copilot_egress == "disabled" &&
      length(output.quorum_deployment.pool_settings.route_sha256) == 64 &&
      output.quorum_deployment.pool_origin == azurerm_function_app_flex_consumption.quorum["private"].app_settings["QUORUM_SESSION_POOL_ORIGIN"] &&
      output.quorum_deployment.pool_origin == output.quorum_controller_settings.QUORUM_SESSION_POOL_ORIGIN &&
      output.quorum_deployment.client_id != output.quorum_worker_publication.client_id &&
      output.quorum_worker_publication.registry_id == output.quorum_deployment.registry_id &&
      azurerm_role_assignment.quorum_release_reader[0].role_definition_name == "AcrPull" &&
      azurerm_role_assignment.quorum_release_reader[0].principal_id == var.deployer_object_id &&
      azurerm_role_assignment.quorum_publisher["AcrPush"].scope == azurerm_container_registry.runtime.id
    )
    error_message = "Use the pinned pool and registry while keeping application deployment separate from image publication."
  }
  assert {
    condition = (
      length(azurerm_function_app_flex_consumption.applications) == 2 &&
      length(azurerm_storage_account.quorum) == 4 &&
      length(azurerm_subnet.quorum_host) == 3 &&
      alltrue([for key, app in azurerm_function_app_flex_consumption.applications : (
        !app.enabled && !app.public_network_access_enabled && app.https_only &&
        !app.webdeploy_publish_basic_authentication_enabled &&
        app.storage_authentication_type == "UserAssignedIdentity" &&
        app.storage_user_assigned_identity_id == one(one(app.identity).identity_ids) &&
        app.app_settings["AzureWebJobsStorage__accountName"] == "aidlctestq${key}" &&
        app.app_settings["AzureWebJobsStorage__credential"] == "managedidentity" &&
        output.quorum_deployment.sites["azure-${key}"] == app.id
      )]) &&
      output.quorum_deployment.sites["azure-quorum"] == azurerm_function_app_flex_consumption.quorum["private"].id
    )
    error_message = "Each stopped app needs private storage, its own identity and a matching deployment target."
  }
  assert {
    condition = (
      azurerm_role_assignment.quorum_storage["api_blob"].principal_id == azurerm_user_assigned_identity.control.principal_id &&
      azurerm_role_assignment.quorum_storage["broker_blob"].principal_id == azurerm_user_assigned_identity.broker.principal_id &&
      azurerm_function_app_flex_consumption.applications["api"].storage_user_assigned_identity_id == azurerm_user_assigned_identity.control.id &&
      azurerm_function_app_flex_consumption.applications["broker"].storage_user_assigned_identity_id == azurerm_user_assigned_identity.broker.id &&
      azurerm_function_app_flex_consumption.applications["api"].app_settings["AZURE_QUORUM_ENABLED"] == "false" &&
      !contains(keys(azurerm_function_app_flex_consumption.applications["api"].app_settings), "AZURE_COPILOT_TOKEN_VAULT_URL") &&
      !contains(keys(azurerm_function_app_flex_consumption.applications["broker"].app_settings), "QuorumStorage__clientId") &&
      !contains(keys(azurerm_function_app_flex_consumption.applications["broker"].app_settings), "QUORUM_SESSION_SIGNING_KEY_ID") &&
      azurerm_function_app_flex_consumption.applications["broker"].app_settings["COPILOT_OAUTH_REDIRECT_URI"] == "https://app.example.org/auth/copilot/callback"
    )
    error_message = "Keep consent, controller tasks and model signing with their respective owners."
  }
  assert {
    condition = (
      !azurerm_function_app_flex_consumption.quorum["private"].enabled &&
      !azurerm_function_app_flex_consumption.quorum["private"].public_network_access_enabled &&
      !azurerm_function_app_flex_consumption.quorum["private"].webdeploy_publish_basic_authentication_enabled &&
      azurerm_function_app_flex_consumption.quorum["private"].https_only &&
      azurerm_function_app_flex_consumption.quorum["private"].storage_authentication_type == "UserAssignedIdentity" &&
      azurerm_function_app_flex_consumption.quorum["private"].runtime_name == "node" &&
      azurerm_function_app_flex_consumption.quorum["private"].app_settings["AZURE_QUORUM_ENABLED"] == "false" &&
      !contains(keys(azurerm_function_app_flex_consumption.quorum["private"].app_settings), "QuorumStorage__clientId") &&
      !contains(keys(azurerm_function_app_flex_consumption.quorum["private"].app_settings), "AZURE_KEY_VAULT_URL")
    )
    error_message = "The private app must stay stopped with identity-only storage and no consent vault or Durable bindings."
  }
  assert {
    condition = (
      output.quorum_controller_settings["AZURE_QUORUM_ENABLED"] == "false" &&
      output.quorum_controller_settings["QUORUM_MODEL_ORIGIN"] == "https://aidlctest-quorum.region.azurewebsites.net" &&
      output.quorum_controller_settings["QUORUM_SESSION_POOL_ORIGIN"] == "https://aidlctestquorum4ade06f924a4931043b4c62b7214f2469606d1fb.fixture.region.azurecontainerapps.io" &&
      output.quorum_controller_settings["AzureFunctionsJobHost__extensions__durableTask__hubName"] == azurerm_function_app_flex_consumption.quorum["private"].app_settings["QUORUM_HUB_NAME"] &&
      !contains(keys(output.quorum_controller_settings), "AZURE_COPILOT_TOKEN_VAULT_URL")
    )
    error_message = "The controller must share the hosted route with no token-vault access."
  }
  assert {
    condition = (
      azurerm_role_assignment.quorum_executor["private"].principal_id == azurerm_user_assigned_identity.quorum["private"].principal_id &&
      azurerm_role_assignment.quorum_sign["private"].principal_id == azurerm_user_assigned_identity.quorum["private"].principal_id &&
      azurerm_role_assignment.quorum_token_writer["private"].principal_id == azurerm_user_assigned_identity.broker.principal_id &&
      azurerm_role_assignment.quorum_token_reader["private"].principal_id == azurerm_user_assigned_identity.quorum["private"].principal_id &&
      azurerm_role_assignment.quorum_token_reader["private"].scope == azurerm_key_vault.quorum_tokens["private"].id &&
      azurerm_role_assignment.quorum_storage["jobs_queue"].principal_id == azurerm_user_assigned_identity.control.principal_id &&
      azurerm_role_assignment.quorum_storage["host_blob"].principal_id == azurerm_user_assigned_identity.quorum["private"].principal_id &&
      output.quorum_consent_settings["AZURE_COPILOT_TOKEN_VAULT_URL"] == azurerm_function_app_flex_consumption.quorum["private"].app_settings["AZURE_COPILOT_TOKEN_VAULT_URL"]
    )
    error_message = "The model host, consent writer and task hub must use their own identities and scopes."
  }
  assert {
    condition = (
      length(azurerm_private_endpoint.quorum_host) == 10 &&
      length(azurerm_private_endpoint.quorum_model) == 3 &&
      alltrue([for account in azurerm_storage_account.quorum : account.public_network_access == "Disabled" && !account.shared_access_key_enabled]) &&
      !azurerm_key_vault.quorum_tokens["private"].public_network_access_enabled &&
      azurerm_role_assignment.quorum_token_reader["private"].role_definition_name == "Key Vault Secrets User" &&
      azurerm_role_assignment.quorum_token_writer["private"].role_definition_name == "Key Vault Secrets Officer" &&
      azurerm_role_assignment.quorum_documents["private"].role_definition_name == "Storage Blob Data Reader"
    )
    error_message = "The host needs private dependencies with read-only access to user tokens and artifact bodies."
  }
}

run "quorum_rejects_another_pool" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("worker-fixture")}", max_sessions = 3 }
  }
  override_resource {
    target          = azurerm_container_app_environment.quorum["private"]
    override_during = plan
    values = {
      id                = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.App/managedEnvironments/aidlctest-quorum"
      default_domain    = "fixture.region.azurecontainerapps.io"
      static_ip_address = "10.240.4.10"
    }
  }
  override_resource {
    target          = azurerm_resource_group_template_deployment.quorum["private"]
    override_during = plan
    values          = { output_content = "{\"endpoint\":{\"value\":\"https://other.fixture.region.azurecontainerapps.io\"}}" }
  }
  expect_failures = [azurerm_resource_group_template_deployment.quorum]
}

run "quorum_rejects_custom_egress" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("worker-fixture")}", max_sessions = 1, copilot_egress = "*.example.org" }
  }
  expect_failures = [var.quorum]
}

run "quorum_business_egress" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("worker-fixture")}", max_sessions = 1, copilot_egress = "business" }
  }
  override_resource {
    target          = azurerm_private_endpoint.services["registry"]
    override_during = plan
    values = {
      private_dns_zone_configs = [{
        record_sets = [
          { type = "A", ip_addresses = ["10.240.0.8"] },
          { type = "A", ip_addresses = ["10.240.0.9"] },
        ]
      }]
    }
  }
  override_resource {
    target          = azurerm_subnet.quorum_pool["private"]
    override_during = plan
    values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Network/virtualNetworks/aidlctest/subnets/quorum-pool" }
  }
  assert {
    condition = (
      { for pair in jsondecode(azurerm_resource_group_template_deployment.quorum["private"].template_content).resources[0].properties.customContainerTemplate.containers[0].env : pair.name => pair.value } == {
        QUORUM_SESSION_PUBLIC_KEY = "[parameters('publicKey')]"
        WORKER_NETWORK_PROFILE    = "aidlctest:business"
      } &&
      jsondecode(azurerm_resource_group_template_deployment.quorum["private"].template_content).resources[0].properties.sessionNetworkConfiguration.status == "EgressEnabled" &&
      azurerm_resource_group_template_deployment.quorum["private"].name != "aidlctestquorum4ade06f924a4931043b4c62b7214f2469606d1fb" &&
      !azurerm_route_table.quorum["private"].bgp_route_propagation_enabled &&
      one(azurerm_route_table.quorum["private"].route).address_prefix == "0.0.0.0/0" &&
      one(azurerm_route_table.quorum["private"].route).next_hop_type == "VirtualAppliance" &&
      azurerm_subnet_route_table_association.quorum["private"].subnet_id == azurerm_subnet.quorum_pool["private"].id &&
      azurerm_subnet_network_security_group_association.quorum["private"].subnet_id == azurerm_subnet.quorum_pool["private"].id
    )
    error_message = "Restricted sessions must use a distinct origin and route through the appliance on the pool subnet."
  }
  assert {
    condition = (
      length(azurerm_firewall_policy_rule_collection_group.quorum["private"].network_rule_collection) == 0 &&
      length(azurerm_firewall_policy_rule_collection_group.quorum["private"].application_rule_collection) == 2 &&
      alltrue([for collection in azurerm_firewall_policy_rule_collection_group.quorum["private"].application_rule_collection :
        collection.action == "Allow" ? (
          collection.priority == 100 && length(collection.rule) == 2 &&
          alltrue([for rule in collection.rule : (
            one(rule.source_addresses) == "10.240.4.0/23" &&
            one(rule.protocols).type == "Https" && one(rule.protocols).port == 443 &&
            toset(rule.destination_fqdns) == toset(rule.name == "copilot" ? ["api.github.com", "api.business.githubcopilot.com"] : [
              "mcr.microsoft.com", "*.data.mcr.microsoft.com", "packages.aks.azure.com", "acs-mirror.azureedge.net",
              "login.microsoft.com", "login.microsoftonline.com", "*.identity.azure.net", "*.login.microsoftonline.com", "*.login.microsoft.com"
            ])
          )])
        ) : collection.priority == 200 && one(one(collection.rule).destination_fqdns) == "*"
      ])
    )
    error_message = "Allow only the selected GitHub and platform HTTPS destinations before the explicit deny."
  }
  assert {
    condition = (
      length(azurerm_network_security_group.quorum["private"].security_rule) == 5 &&
      alltrue([for rule in azurerm_network_security_group.quorum["private"].security_rule : rule.direction == "Outbound" && (
        rule.name == "private-registry" ? rule.access == "Allow" && rule.destination_port_range == "443" && toset(rule.destination_address_prefixes) == toset(["10.240.0.8", "10.240.0.9"]) :
        rule.name == "environment" ? rule.destination_address_prefix == "10.240.4.0/23" :
        rule.name == "routed-https" ? rule.destination_address_prefix == "Internet" && rule.protocol == "Tcp" && rule.destination_port_range == "443" :
        rule.name == "deny-imds" ? rule.access == "Deny" && rule.destination_address_prefix == "AzurePlatformIMDS" :
        rule.access == "Deny" && rule.destination_address_prefix == "*" && rule.priority < 65000
      )])
    )
    error_message = "Block metadata and private service bypasses while retaining same-subnet traffic and private ACR pulls."
  }
}

run "quorum_enterprise_host_egress" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("worker-fixture")}", max_sessions = 3, copilot_egress = "enterprise" }
    quorum_host = {
      hub_name         = "QuorumEditV1"
      model_audience   = "66666666-6666-6666-6666-666666666666"
      api_audience     = "77777777-7777-7777-7777-777777777777"
      api_scope        = "access"
      admin_role       = "admin"
      oauth_client_id  = "fixture"
      workflow_version = "test"
      runtime_profile  = "quorum-v1"
      max_instances    = 40
    }
    quorum_applications = {
      application_origin   = "https://app.example.org"
      oauth_secret_name    = "oauth-client"
      oauth_secret_version = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  }
  assert {
    condition = (
      length(azurerm_subnet_route_table_association.quorum_host) == 3 &&
      !azurerm_function_app_flex_consumption.quorum["private"].enabled &&
      azurerm_function_app_flex_consumption.applications["api"].app_settings["AZURE_QUORUM_ENABLED"] == "false" &&
      alltrue([for collection in azurerm_firewall_policy_rule_collection_group.quorum["private"].application_rule_collection :
        collection.action != "Allow" || (
          length(collection.rule) == 5 &&
          alltrue([for rule in collection.rule : (
            one(rule.protocols).type == "Https" && one(rule.protocols).port == 443 &&
            one(rule.source_addresses) == lookup({
              copilot = "10.240.4.0/23", infrastructure = "10.240.4.0/23",
              quorum  = "10.240.6.0/23", api = "10.240.10.0/23", broker = "10.240.12.0/23"
              }, rule.name, "") && (
              rule.name == "infrastructure" ? !contains(rule.destination_fqdns, "github.com") :
              rule.name == "copilot" ? toset(rule.destination_fqdns) == toset(["api.github.com", "api.enterprise.githubcopilot.com"]) :
              toset(rule.destination_fqdns) == toset(concat(["login.microsoftonline.com", "cdn.functions.azure.com"],
              rule.name == "broker" ? ["github.com", "api.github.com"] : []))
            )
          )])
        )
      ])
    )
    error_message = "Route each host independently. Only the broker may exchange OAuth codes and only sessions may call Copilot."
  }
}

run "quorum_publisher_before_pool" {
  command = plan
  variables {
    quorum_worker_publisher = {
      client_id = "88888888-0000-0000-0000-000000000001"
      object_id = "88888888-0000-0000-0000-000000000002"
    }
  }
  assert {
    condition = (
      length(azurerm_resource_group_template_deployment.quorum) == 0 &&
      length(azurerm_role_assignment.quorum_release_reader) == 0 &&
      length(azurerm_storage_container.quorum_releases) == 0 &&
      length(azurerm_role_definition.quorum_journal) == 0 &&
      length(azurerm_role_assignment.quorum_releases) == 0 &&
      output.quorum_worker_publication.client_id == var.quorum_worker_publisher.client_id &&
      toset([for role in azurerm_role_assignment.quorum_publisher : role.role_definition_name]) == toset(["AcrPush", "Reader"]) &&
      alltrue([for role in azurerm_role_assignment.quorum_publisher : role.principal_id == var.quorum_worker_publisher.object_id])
    )
    error_message = "A dedicated principal can publish the initial image before any session exists."
  }
}

run "quorum_publisher_rejects_deployer" {
  command = plan
  variables {
    quorum_worker_publisher = {
      client_id = "33333333-3333-3333-3333-333333333333"
      object_id = "55555555-5555-5555-5555-555555555555"
    }
  }
  expect_failures = [var.quorum_worker_publisher]
}

run "quorum_publisher_rejects_runtime" {
  command = plan
  variables {
    quorum_worker_publisher = {
      client_id = "88888888-0000-0000-0000-000000000001"
      object_id = "88888888-0000-0000-0000-000000000002"
    }
  }
  override_resource {
    target          = azurerm_user_assigned_identity.broker
    override_during = plan
    values = {
      id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-broker"
      client_id    = "88888888-0000-0000-0000-000000000001"
      principal_id = "88888888-0000-0000-0000-000000000002"
    }
  }
  expect_failures = [azurerm_role_assignment.quorum_publisher]
}


run "quorum_release_journal_rejects_runtime" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("worker-fixture")}", max_sessions = 3 }
    quorum_host = {
      hub_name         = "QuorumEditV1"
      model_audience   = "66666666-6666-6666-6666-666666666666"
      api_audience     = "77777777-7777-7777-7777-777777777777"
      api_scope        = "access"
      admin_role       = "admin"
      oauth_client_id  = "fixture"
      workflow_version = "test"
      runtime_profile  = "quorum-v1"
      max_instances    = 40
    }
    quorum_applications = {
      application_origin   = "https://app.example.org"
      oauth_secret_name    = "oauth-client"
      oauth_secret_version = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  }
  override_resource {
    target          = azurerm_user_assigned_identity.control
    override_during = plan
    values = {
      id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-control"
      client_id    = "00000000-0000-0000-0000-000000000001"
      principal_id = "55555555-5555-5555-5555-555555555555"
    }
  }
  expect_failures = [azurerm_role_assignment.quorum_releases]
}

run "quorum_rejects_unconfigured_worker" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("base")}", max_sessions = 2, active_worker_digest = "sha256:${sha256("absent")}" }
  }
  expect_failures = [var.quorum]
}

run "quorum_rejects_colliding_worker_routes" {
  command = plan
  variables {
    quorum = {
      worker_digest      = "sha256:${sha256("base")}"
      max_sessions       = 2
      additional_workers = { "sha256:${substr(sha256("base"), 0, 40)}000000000000000000000000" = 1 }
    }
  }
  expect_failures = [var.quorum]
}

run "quorum_retain_with_egress" {
  command = plan
  variables {
    quorum = {
      worker_digest        = "sha256:${sha256("base")}"
      max_sessions         = 2
      copilot_egress       = "business"
      additional_workers   = { "sha256:${sha256("candidate")}" = 5 }
      active_worker_digest = "sha256:${sha256("base")}"
    }
  }
  assert {
    condition = (
      local.quorum_active_key == "private" &&
      length(azurerm_firewall.quorum) == 1 &&
      length(distinct(values(local.quorum_pool_names))) == 2 &&
      alltrue([for key, deployment in azurerm_resource_group_template_deployment.quorum : (
        jsondecode(deployment.template_content).resources[0].properties.sessionNetworkConfiguration.status == "EgressEnabled" &&
        jsondecode(deployment.template_content).resources[0].properties.scaleConfiguration.maxConcurrentSessions == (key == "private" ? 2 : 5)
      )])
    )
    error_message = "Restoring the base worker preserves the alternate pool and shared egress policy."
  }
}


run "quorum_rejects_deployer_as_drain_verifier" {
  command = plan
  variables {
    quorum_drain_verifier = {
      client_id = "33333333-3333-3333-3333-333333333333"
      object_id = "55555555-5555-5555-5555-555555555555"
    }
    quorum = {
      worker_digest        = "sha256:${sha256("base-worker")}"
      max_sessions         = 2
      additional_workers   = { "sha256:${sha256("worker-fixture")}" = 3 }
      active_worker_digest = "sha256:${sha256("worker-fixture")}"
    }
    quorum_host = {
      hub_name         = "QuorumEditV1"
      model_audience   = "66666666-6666-6666-6666-666666666666"
      api_audience     = "77777777-7777-7777-7777-777777777777"
      api_scope        = "access"
      admin_role       = "admin"
      oauth_client_id  = "fixture"
      workflow_version = "test"
      runtime_profile  = "quorum-v1"
      max_instances    = 40
    }
    quorum_applications = {
      application_origin   = "https://app.example.org"
      oauth_secret_name    = "oauth-client"
      oauth_secret_version = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  }
  expect_failures = [var.quorum_drain_verifier]
}

run "intent_routes_absent_by_default" {
  command = plan
  assert {
    condition     = length(azurerm_private_endpoint.intent) == 0 && length(azurerm_private_dns_zone.quorum_host) == 0 && output.intent_endpoint_settings == null
    error_message = "Default installations must leave intent networking off."
  }
}

run "private_intent_routes_without_quorum" {
  command = plan
  variables {
    intent_private_endpoints = {
      gateway = "aidlctest-intent-gateway-abcdef.region.azurewebsites.net"
      broker  = "aidlctest-intent-broker.azurewebsites.net"
    }
  }
  override_resource {
    target          = azurerm_private_endpoint.intent["broker"]
    override_during = plan
    values = {
      private_service_connection = { status = "Approved", private_ip_address = "10.240.0.9" }
      private_dns_zone_configs = [{
        record_sets = [{ type = "A", fqdn = "aidlctest-intent-broker.privatelink.azurewebsites.net.", ip_addresses = ["10.240.0.9"] }]
      }]
    }
  }
  override_resource {
    target          = azurerm_private_endpoint.intent["gateway"]
    override_during = plan
    values = {
      private_service_connection = { status = "Approved", private_ip_address = "10.240.0.8" }
      private_dns_zone_configs = [{
        record_sets = [{ type = "A", fqdn = "aidlctest-intent-gateway-abcdef.region.privatelink.azurewebsites.net.", ip_addresses = ["10.240.0.8"] }]
      }]
    }
  }
  assert {
    condition = (
      length(azurerm_private_endpoint.intent) == 2 &&
      length(azurerm_private_dns_zone.quorum_host) == 1 &&
      azurerm_private_dns_zone.quorum_host["sites"].name == "privatelink.azurewebsites.net" &&
      length(azurerm_private_dns_zone_virtual_network_link.quorum_host) == 1 &&
      length(azurerm_private_endpoint.quorum_model) == 0 &&
      alltrue([for role, endpoint in azurerm_private_endpoint.intent :
        endpoint.private_service_connection[0].subresource_names[0] == "sites" &&
        !endpoint.private_service_connection[0].is_manual_connection &&
        endpoint.private_service_connection[0].name == "intent-${role}" &&
        output.intent_endpoint_settings["INTENT_${upper(role)}_ORIGIN"] == "https://${var.intent_private_endpoints[role]}"
      ])
    )
    error_message = "Intent routing needs two separate site endpoints and one shared DNS zone."
  }
}

run "reject_mixed_intent_roles" {
  command = plan
  variables {
    intent_private_endpoints = {
      gateway = "aidlctest-intent-broker.azurewebsites.net"
      broker  = "aidlctest-intent-broker.azurewebsites.net"
    }
  }
  expect_failures = [var.intent_private_endpoints]
}

run "reject_wrong_site_dns" {
  command = plan
  variables {
    intent_private_endpoints = {
      gateway = "aidlctest-intent-gateway.azurewebsites.net"
      broker  = "aidlctest-intent-broker.azurewebsites.net"
    }
  }
  override_resource {
    target          = azurerm_private_endpoint.intent["gateway"]
    override_during = plan
    values = {
      private_service_connection = { status = "Approved", private_ip_address = "10.240.0.8" }
      private_dns_zone_configs = [{
        record_sets = [{ type = "A", fqdn = "aidlctest-intent-gateway.privatelink.azurewebsites.net.", ip_addresses = ["10.240.0.9"] }]
      }]
    }
  }
  expect_failures = [azurerm_private_endpoint.intent["gateway"]]
}

run "reject_publishing_endpoint_as_worker_route" {
  command = plan
  variables {
    intent_private_endpoints = {
      gateway = "aidlctest-intent-gateway.scm.azurewebsites.net"
      broker  = "aidlctest-intent-broker.azurewebsites.net"
    }
  }
  expect_failures = [var.intent_private_endpoints]
}

run "reject_collector_with_credentials" {
  command = plan
  variables {
    telemetry = { collector_host = "user@otel.internal.example", environment = "test" }
  }
  expect_failures = [var.telemetry]
}

run "reject_invalid_trace_sample_ratio" {
  command = plan
  variables {
    telemetry = { collector_host = "otel.internal.example", environment = "test", sample_ratio = 1.5 }
  }
  expect_failures = [var.telemetry]
}

run "reject_public_network" {
  command = plan
  variables {
    address_space = "203.0.112.0/22"
  }
  expect_failures = [var.address_space]
}

run "reject_misaligned_network" {
  command = plan
  variables {
    address_space = "10.240.0.1/20"
  }
  expect_failures = [var.address_space]
}

run "reject_undersized_network" {
  command = plan
  variables {
    address_space = "10.240.0.0/23"
  }
  expect_failures = [var.address_space]
}

run "reject_private_network_overflow" {
  command = plan
  variables {
    address_space = "172.16.0.0/11"
  }
  expect_failures = [var.address_space]
}

run "reject_missing_foundation_settings" {
  command = plan
  variables {
    location              = " "
    tags                  = {}
    postgres_admin_name   = ""
    postgres_sku          = ""
    postgres_storage_mb   = 0
    backup_retention_days = 14.5
  }
  expect_failures = [var.location, var.tags, var.postgres_admin_name, var.postgres_sku, var.postgres_storage_mb, var.backup_retention_days]
}

run "reject_invalid_foundation_ids" {
  command = plan
  variables {
    subscription_id          = "------------------------------------"
    tenant_id                = "------------------------------------"
    deployer_client_id       = "bad"
    deployer_object_id       = "bad"
    postgres_admin_object_id = "bad"
  }
  expect_failures = [var.subscription_id, var.tenant_id, var.deployer_client_id, var.deployer_object_id, var.postgres_admin_object_id]
}
