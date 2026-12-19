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
  intent_private_endpoints = {
    gateway = "aidlctest-intent-gateway.azurewebsites.net"
    broker  = "aidlctest-intent-broker.azurewebsites.net"
  }
  intent_pool = { worker_digest = "sha256:${sha256("intent")}", runtime_version = sha256("runtime"), max_sessions = 4, copilot_egress = "business" }
}

override_resource {
  target          = azurerm_resource_group.platform
  override_during = plan
  values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform" }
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
  target          = azurerm_container_app_environment.intent["private"]
  override_during = plan
  values = {
    id                = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.App/managedEnvironments/aidlctest-intent"
    default_domain    = "fixture.region.azurecontainerapps.io"
    static_ip_address = "10.240.14.10"
  }
}
override_resource {
  target          = azurerm_key_vault_key.intent["private"]
  override_during = plan
  values = {
    id                      = "https://aidlctest-broker.vault.azure.net/keys/intent-sessions/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    public_key_pem          = "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2uulZhsLYrvFMkxAjaR0HqfzLff4\nZWN57bAZWzwbA/WSfBdPsB5nkuUtU+/lXJdZmT8Y1dswpahATbK6ah3uPA==\n-----END PUBLIC KEY-----\n"
    resource_versionless_id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.KeyVault/vaults/aidlctest-broker/keys/intent-sessions"
  }
}
override_data {
  target          = data.azurerm_user_assigned_identity.intent_host["controller"]
  override_during = plan
  values = {
    client_id    = "00000000-0000-0000-0000-000000000005"
    principal_id = "99999999-0000-0000-0000-000000000005"
  }
}
override_data {
  target          = data.azurerm_user_assigned_identity.intent_host["gateway"]
  override_during = plan
  values = {
    client_id    = "00000000-0000-0000-0000-000000000006"
    principal_id = "99999999-0000-0000-0000-000000000006"
  }
}
override_data {
  target          = data.azurerm_user_assigned_identity.intent_host["broker"]
  override_during = plan
  values = {
    client_id    = "00000000-0000-0000-0000-000000000007"
    principal_id = "99999999-0000-0000-0000-000000000007"
  }
}
override_resource {
  target          = azurerm_user_assigned_identity.intent_host["controller"]
  override_during = plan
  values = {
    id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-intent-controller"
    client_id    = "00000000-0000-0000-0000-000000000005"
    principal_id = "99999999-0000-0000-0000-000000000005"
  }
}
override_resource {
  target          = azurerm_user_assigned_identity.intent_host["gateway"]
  override_during = plan
  values = {
    id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-intent-gateway"
    client_id    = "00000000-0000-0000-0000-000000000006"
    principal_id = "99999999-0000-0000-0000-000000000006"
  }
}
override_resource {
  target          = azurerm_user_assigned_identity.intent_host["broker"]
  override_during = plan
  values = {
    id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-intent-broker"
    client_id    = "00000000-0000-0000-0000-000000000007"
    principal_id = "99999999-0000-0000-0000-000000000007"
  }
}

override_resource {
  target          = azurerm_storage_account.intent["ctrl"]
  override_during = plan
  values = {
    id                     = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Storage/storageAccounts/aidlctestictrl"
    primary_blob_endpoint  = "https://aidlctestictrl.blob.core.windows.net/"
    primary_queue_endpoint = "https://aidlctestictrl.queue.core.windows.net/"
    primary_table_endpoint = "https://aidlctestictrl.table.core.windows.net/"
  }
}

override_resource {
  target          = azurerm_storage_account.intent["gateway"]
  override_during = plan
  values = {
    id                     = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Storage/storageAccounts/aidlctestigateway"
    primary_blob_endpoint  = "https://aidlctestigateway.blob.core.windows.net/"
    primary_queue_endpoint = "https://aidlctestigateway.queue.core.windows.net/"
    primary_table_endpoint = "https://aidlctestigateway.table.core.windows.net/"
  }
}

override_resource {
  target          = azurerm_storage_account.intent["broker"]
  override_during = plan
  values = {
    id                     = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Storage/storageAccounts/aidlctestibroker"
    primary_blob_endpoint  = "https://aidlctestibroker.blob.core.windows.net/"
    primary_queue_endpoint = "https://aidlctestibroker.queue.core.windows.net/"
    primary_table_endpoint = "https://aidlctestibroker.table.core.windows.net/"
  }
}

override_resource {
  target          = azurerm_storage_account.intent["jobs"]
  override_during = plan
  values = {
    id                     = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Storage/storageAccounts/aidlctestijobs"
    primary_blob_endpoint  = "https://aidlctestijobs.blob.core.windows.net/"
    primary_queue_endpoint = "https://aidlctestijobs.queue.core.windows.net/"
    primary_table_endpoint = "https://aidlctestijobs.table.core.windows.net/"
  }
}
override_resource {
  target          = azurerm_private_endpoint.intent["gateway"]
  override_during = plan
  values = {
    private_service_connection = { status = "Approved", private_ip_address = "10.240.0.6" }
    private_dns_zone_configs   = [{ record_sets = [{ type = "A", fqdn = "aidlctest-intent-gateway.privatelink.azurewebsites.net.", ip_addresses = ["10.240.0.6"] }, { type = "A", fqdn = "aidlctest-intent-gateway.scm.privatelink.azurewebsites.net.", ip_addresses = ["10.240.0.6"] }] }]
  }
}
override_resource {
  target          = azurerm_private_endpoint.intent["broker"]
  override_during = plan
  values = {
    private_service_connection = { status = "Approved", private_ip_address = "10.240.0.7" }
    private_dns_zone_configs   = [{ record_sets = [{ type = "A", fqdn = "aidlctest-intent-broker.privatelink.azurewebsites.net.", ip_addresses = ["10.240.0.7"] }, { type = "A", fqdn = "aidlctest-intent-broker.scm.privatelink.azurewebsites.net.", ip_addresses = ["10.240.0.7"] }] }]
  }
}
override_resource {
  target          = azurerm_private_endpoint.services["registry"]
  override_during = plan
  values = {
    private_dns_zone_configs = [{ record_sets = [{ type = "A", ip_addresses = ["10.240.0.8", "10.240.0.9"] }] }]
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
  target          = azurerm_function_app_flex_consumption.intent["gateway"]
  override_during = plan
  values = {
    id               = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Web/sites/aidlctest-intent-gateway"
    default_hostname = "aidlctest-intent-gateway.azurewebsites.net"
  }
}

override_resource {
  target          = azurerm_function_app_flex_consumption.intent["broker"]
  override_during = plan
  values = {
    id               = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Web/sites/aidlctest-intent-broker"
    default_hostname = "aidlctest-intent-broker.azurewebsites.net"
  }
}

override_resource {
  target          = azurerm_function_app_flex_consumption.intent["controller"]
  override_during = plan
  values = {
    id               = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Web/sites/aidlctest-intent-controller"
    default_hostname = "aidlctest-intent-controller.azurewebsites.net"
  }
}

run "intent_pool_defaults_to_no_egress" {
  command = plan
  variables {
    intent_pool = { worker_digest = "sha256:${sha256("intent")}", runtime_version = sha256("runtime"), max_sessions = 4 }
  }
  assert {
    condition = (
      length(azurerm_storage_account.intent) == 0 &&
      length(azurerm_user_assigned_identity.intent_host) == 0 &&
      length(data.azurerm_user_assigned_identity.intent_host) == 3 &&
      length(azurerm_firewall.quorum) == 0 &&
      length(azurerm_subnet_route_table_association.intent) == 0 &&
      length(azurerm_resource_group_template_deployment.quorum) == 0 &&
      length(azurerm_web_pubsub.events) == 0 && length(azurerm_user_assigned_identity.documents) == 0 &&
      azurerm_container_app_environment.intent["private"].public_network_access == "Disabled" &&
      azurerm_container_app_environment.intent["private"].internal_load_balancer_enabled &&
      !azurerm_subnet.intent_pool["private"].default_outbound_access_enabled &&
      jsondecode(azurerm_resource_group_template_deployment.intent["private"].template_content).resources[0].properties.sessionNetworkConfiguration.status == "EgressDisabled"
    )
    error_message = "Intent qualification must remain private without implicitly enabling public egress or Quorum."
  }
}

run "intent_private_pool" {
  command = plan
  assert {
    condition = (
      azurerm_role_assignment.intent_executor["private"].principal_id == data.azurerm_user_assigned_identity.intent_host["controller"].principal_id &&
      azurerm_role_assignment.intent_pull["private"].role_definition_name == "AcrPull" &&
      azurerm_key_vault_key.intent["private"].curve == "P-256" &&
      alltrue([for role, grant in azurerm_role_assignment.intent_key : grant.role_definition_name == (role == "controller" ? "Key Vault Crypto User" : "Key Vault Reader")]) &&
      alltrue([for props in [jsondecode(azurerm_resource_group_template_deployment.intent["private"].template_content).resources[0].properties] : (
        props.managedIdentitySettings[0].lifecycle == "None" &&
        props.scaleConfiguration.maxConcurrentSessions == 4 && props.scaleConfiguration.readySessionInstances == 0 &&
        props.sessionNetworkConfiguration.status == "EgressEnabled" &&
        props.customContainerTemplate.ingress.targetPort == 8080 &&
        strcontains(props.customContainerTemplate.containers[0].image, "/intent-worker@${var.intent_pool.worker_digest}") &&
        { for pair in props.customContainerTemplate.containers[0].env : pair.name => pair.value } == merge(output.intent_endpoint_settings, { INTENT_SESSION_PUBLIC_KEY = "[parameters('publicKey')]", WORKER_NETWORK_PROFILE = "aidlctest:business" })
      )])
    )
    error_message = "Only the controller can sign and execute. Pin the image, expose only public inputs and suppress runtime identity."
  }
  assert {
    condition = (
      length(azurerm_subnet_route_table_association.intent) == 1 &&
      length(azurerm_subnet_network_security_group_association.intent) == 1 &&
      !azurerm_route_table.quorum["private"].bgp_route_propagation_enabled &&
      one(azurerm_route_table.quorum["private"].route).next_hop_type == "VirtualAppliance" &&
      length(azurerm_network_security_group.quorum["intent"].security_rule) == 6 &&
      alltrue([for rule in azurerm_network_security_group.quorum["intent"].security_rule : rule.direction == "Outbound" && (
        rule.name == "private-intent" ? rule.protocol == "Tcp" && rule.destination_port_range == "443" && toset(rule.destination_address_prefixes) == toset(["10.240.0.6", "10.240.0.7"]) :
        rule.name == "private-registry" ? toset(rule.destination_address_prefixes) == toset(["10.240.0.8", "10.240.0.9"]) :
        rule.name == "environment" ? rule.destination_address_prefix == "10.240.14.0/23" :
        rule.name == "routed-https" ? rule.destination_address_prefix == "Internet" && rule.destination_port_range == "443" :
        rule.name == "deny-imds" ? rule.access == "Deny" && rule.destination_address_prefix == "AzurePlatformIMDS" :
        rule.access == "Deny" && rule.destination_address_prefix == "*"
      )])
    )
    error_message = "Require filtered HTTPS and block access to metadata, unrelated services and other private networks."
  }
}

run "separate_plans_on_one_firewall" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("quorum")}", max_sessions = 3, copilot_egress = "enterprise" }
  }
  assert {
    condition = (
      length(azurerm_firewall.quorum) == 1 && length(azurerm_network_security_group.quorum) == 2 &&
      alltrue([for group in azurerm_firewall_policy_rule_collection_group.quorum["private"].application_rule_collection : group.action == "Deny" ? one(one(group.rule).destination_fqdns) == "*" :
        length(group.rule) == 4 && alltrue([for rule in group.rule :
          one(rule.protocols).port == 443 && one(rule.protocols).type == "Https" &&
          one(rule.source_addresses) == (startswith(rule.name, "intent-") ? "10.240.14.0/23" : "10.240.4.0/23") &&
          toset(rule.destination_fqdns) == toset(endswith(rule.name, "infrastructure") ? local.quorum_platform_hosts :
          ["api.github.com", rule.name == "copilot" ? "api.enterprise.githubcopilot.com" : "api.business.githubcopilot.com"])
        ])
      ])
    )
    error_message = "Intent workers must never inherit Quorum destinations or share their subnet."
  }
}

run "reject_unpinned_intent" {
  command = plan
  variables { intent_pool = { worker_digest = "latest", runtime_version = sha256("runtime"), max_sessions = 1 } }
  expect_failures = [var.intent_pool]
}
run "reject_open_intent_egress" {
  command = plan
  variables { intent_pool = { worker_digest = "sha256:${sha256("intent")}", runtime_version = sha256("runtime"), max_sessions = 1, copilot_egress = "*" } }
  expect_failures = [var.intent_pool]
}
run "require_private_sites" {
  command = plan
  variables { intent_private_endpoints = null }
  expect_failures = [var.intent_pool]
}

run "intent_release_requires_registry_publisher" {
  command = plan
  variables { intent_publication = true }
  expect_failures = [var.intent_publication]
}

run "intent_publish_before_pool" {
  command = plan
  variables {
    intent_pool              = null
    intent_private_endpoints = null
    intent_publication       = true
    quorum_worker_publisher  = { client_id = "88888888-0000-0000-0000-000000000001", object_id = "88888888-0000-0000-0000-000000000002" }
  }
  assert {
    condition     = output.intent_worker_publication.kind == "intent-worker" && length(azurerm_role_assignment.quorum_publisher) == 2 && length(azurerm_resource_group_template_deployment.intent) == 0 && output.intent_deployment == null
    error_message = "Publish an initial image without creating a pool or deploying any site."
  }
}

override_resource {
  target          = azurerm_storage_account.artifacts
  override_during = plan
  values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Storage/storageAccounts/aidlctestobjects", primary_blob_endpoint = "https://aidlctestobjects.blob.core.windows.net/" }
}
override_resource {
  target          = azurerm_role_definition.quorum_journal[0]
  override_during = plan
  values          = { role_definition_resource_id = "/subscriptions/11111111-1111-1111-1111-111111111111/providers/Microsoft.Authorization/roleDefinitions/88888888-0000-0000-0000-000000000099" }
}
override_resource {
  target          = azurerm_storage_container.intent_releases["private"]
  override_during = plan
  values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.Storage/storageAccounts/aidlctestobjects/blobServices/default/containers/intent-releases" }
}
override_resource {
  target          = azurerm_user_assigned_identity.intent_pull["private"]
  override_during = plan
  values = {
    id           = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-intent-pull"
    client_id    = "00000000-0000-0000-0000-000000000004"
    principal_id = "99999999-0000-0000-0000-000000000004"
  }
}
override_resource {
  target          = azurerm_postgresql_flexible_server.platform
  override_during = plan
  values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.DBforPostgreSQL/flexibleServers/aidlctest-postgres", fqdn = "aidlctest-postgres.postgres.database.azure.com" }
}
override_resource {
  target          = azurerm_key_vault.broker
  override_during = plan
  values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.KeyVault/vaults/aidlctest-broker", vault_uri = "https://aidlctest-broker.vault.azure.net/" }
}
override_resource {
  target          = azurerm_private_endpoint.intent["controller"]
  override_during = plan
  values = {
    private_service_connection = { status = "Approved", private_ip_address = "10.240.0.10" }
    private_dns_zone_configs   = [{ record_sets = [{ type = "A", fqdn = "aidlctest-intent-controller.privatelink.azurewebsites.net.", ip_addresses = ["10.240.0.10"] }, { type = "A", fqdn = "aidlctest-intent-controller.scm.privatelink.azurewebsites.net.", ip_addresses = ["10.240.0.10"] }] }]
  }
}
run "intent_private_release" {
  command = plan
  variables {
    intent_publication      = true
    quorum_worker_publisher = { client_id = "88888888-0000-0000-0000-000000000001", object_id = "88888888-0000-0000-0000-000000000002" }
    intent_applications = {
      controller_hostname = "aidlctest-intent-controller.azurewebsites.net"
      hub_name            = "IntentRunV1"
      storage_account     = "aidlctestijobs"
      workflow_version    = "test"
      runtime_profile     = "intent-copilot"
      oauth_client_id     = "fixture"
    }
  }
  override_resource {
    target          = azurerm_resource_group_template_deployment.intent["private"]
    override_during = plan
    values          = { output_content = "{\"endpoint\":{\"value\":\"https://aidlctestintent3f349124f910df5255ed0d5ab26bab30d01f8814.fixture.region.azurecontainerapps.io/\"}}" }
  }
  assert {
    condition = (
      output.intent_deployment.kind == "intent-applications" &&
      length(output.intent_github_api_settings) == 0 &&
      !contains(keys(output.intent_deployment.settings["azure-intent-controller"]), "INTENT_GITHUB_REPOSITORIES") &&
      output.intent_deployment.client_id != output.intent_worker_publication.client_id &&
      length(output.intent_deployment.sites) == 3 &&
      length(azurerm_private_endpoint.intent) == 3 &&
      length(azurerm_role_assignment.quorum_release_reader) == 1 &&
      output.intent_deployment.journal_url == "https://aidlctestobjects.blob.core.windows.net/intent-releases/applications.json" &&
      azurerm_role_assignment.intent_releases["private"].scope == azurerm_storage_container.intent_releases["private"].id &&
      alltrue([for rule in azurerm_network_security_group.quorum["intent"].security_rule : rule.name != "private-intent" || toset(rule.destination_address_prefixes) == toset(["10.240.0.6", "10.240.0.7"])])
    )
    error_message = "Deploy only to private sites with a separate journal and no worker route to controller."
  }
}

run "private_intent_storage" {
  command = plan
  variables {
    intent_pool              = null
    intent_private_endpoints = null
    intent_host              = { integration_address_space = "10.241.0.0/24", max_instances = 8 }
  }
  assert {
    condition = (
      toset(azurerm_virtual_network.platform.address_space) == toset([var.address_space, "10.241.0.0/24"]) &&
      length(azurerm_subnet.intent_host) == 3 &&
      alltrue([for role, subnet in azurerm_subnet.intent_host :
        !subnet.default_outbound_access_enabled && one(subnet.address_prefixes) == {
          controller = "10.241.0.0/26", gateway = "10.241.0.64/26", broker = "10.241.0.128/26"
        }[role] && one(one(subnet.delegation).service_delegation).name == "Microsoft.App/environments"
      ]) &&
      length(azurerm_storage_account.intent) == 4 &&
      alltrue([for name, account in azurerm_storage_account.intent :
        account.public_network_access == "Disabled" && !account.shared_access_key_enabled &&
        account.default_to_oauth_authentication && !account.allow_nested_items_to_be_public &&
        account.https_traffic_only_enabled && account.name == "aidlctesti${name}"
      ]) &&
      length(azurerm_private_endpoint.intent_storage) == 9 &&
      alltrue([for key, ep in azurerm_private_endpoint.intent_storage :
        one(ep.private_service_connection).private_connection_resource_id == azurerm_storage_account.intent[split("_", key)[0]].id &&
        one(one(ep.private_service_connection).subresource_names) == split("_", key)[1] &&
        one(ep.private_dns_zone_group).name == split("_", key)[1]
      ])
    )
    error_message = "Require three isolated Flex subnets and private identity-only storage for each host and Durable."
  }
  assert {
    condition = (
      length(data.azurerm_user_assigned_identity.intent_host) == 0 &&
      length(azurerm_user_assigned_identity.intent_host) == 3 &&
      length(output.intent_database_principals) == 3 &&
      output.intent_host_bootstrap.controller_hostname == "aidlctest-intent-controller.azurewebsites.net" &&
      output.intent_host_bootstrap.intent_private_endpoints.gateway == "aidlctest-intent-gateway.azurewebsites.net" &&
      output.intent_host_bootstrap.storage_account == "aidlctestijobs" &&
      length(azurerm_function_app_flex_consumption.intent) == 3 &&
      alltrue([for role, site in azurerm_function_app_flex_consumption.intent :
        !site.enabled && !site.public_network_access_enabled && site.app_settings["AZURE_INTENT_${upper(role)}_ENABLED"] == "false" &&
        !contains(keys(site.app_settings), "INTENT_SESSION_POOL_ORIGIN")
      ]) &&
      toset(keys(azurerm_role_assignment.intent_storage)) == toset(["jobs_queue", "jobs_table", "jobs_blob", "ctrl_blob", "ctrl_table", "gateway_blob", "gateway_table", "broker_blob", "broker_table"]) &&
      alltrue([for name, grant in azurerm_role_assignment.intent_storage :
        grant.scope == azurerm_storage_account.intent[split("_", name)[0]].id &&
        grant.principal_id == azurerm_user_assigned_identity.intent_host[lookup({ jobs = "controller", ctrl = "controller" }, split("_", name)[0], split("_", name)[0])].principal_id &&
        grant.role_definition_name == { blob = name == "jobs_blob" ? "Storage Blob Data Contributor" : "Storage Blob Data Owner", queue = "Storage Queue Data Contributor", table = "Storage Table Data Contributor" }[split("_", name)[1]]
      ]) &&
      length(azurerm_role_assignment.intent_executor) == 0 && length(azurerm_role_assignment.intent_key) == 0 &&
      output.intent_deployment == null
    )
    error_message = "Only the controller owns task hub data. Bootstrap must not grant pool access or allow publication."
  }
}

run "reject_intent_host_overlap" {
  command = plan
  variables {
    intent_private_endpoints = null
    intent_pool              = null
    intent_host              = { integration_address_space = "10.240.10.0/24", max_instances = 8, partition_count = 4 }
  }
  expect_failures = [var.intent_host]
}

run "reject_intent_host_public" {
  command = plan
  variables {
    intent_private_endpoints = null
    intent_pool              = null
    intent_host              = { integration_address_space = "203.0.113.0/24", max_instances = 8, partition_count = 4 }
  }
  expect_failures = [var.intent_host]
}

run "reject_intent_host_misaligned" {
  command = plan
  variables {
    intent_private_endpoints = null
    intent_pool              = null
    intent_host              = { integration_address_space = "10.241.0.1/24", max_instances = 8, partition_count = 4 }
  }
  expect_failures = [var.intent_host]
}

run "reject_intent_host_scale" {
  command = plan
  variables {
    intent_private_endpoints = null
    intent_pool              = null
    intent_host              = { integration_address_space = "10.241.0.0/24", max_instances = 0, partition_count = 4 }
  }
  expect_failures = [var.intent_host]
}

run "reject_intent_host_partitions" {
  command = plan
  variables {
    intent_private_endpoints = null
    intent_pool              = null
    intent_host              = { integration_address_space = "10.241.0.0/24", max_instances = 8, partition_count = 17 }
  }
  expect_failures = [var.intent_host]
}

run "reject_unversioned_github_key" {
  command = plan
  variables {
    intent_publication      = true
    quorum_worker_publisher = { client_id = "88888888-0000-0000-0000-000000000001", object_id = "88888888-0000-0000-0000-000000000002" }
    intent_applications = {
      controller_hostname = "aidlctest-intent-controller.azurewebsites.net"
      hub_name            = "IntentRunV1"
      storage_account     = "aidlctestijobs"
      workflow_version    = "test"
      runtime_profile     = "intent-copilot"
      oauth_client_id     = "fixture"
      github = {
        app_id     = "12345"
        app_key_id = "https://aidlctest-git.vault.azure.net/keys/github"
        repositories = [{
          projectId = "project", repo = "example/app", repositoryId = 33, installationId = 41, baseBranch = "main"
        }]
      }
    }
  }
  expect_failures = [var.intent_applications]
}

run "managed_intent_release" {
  command = plan
  variables {
    platform_bootstrap = {
      admin_client_id = "77777777-8888-0000-0000-000000000000"
      publisher       = { client_id = "77777777-8888-0000-0000-000000000001", object_id = "77777777-8888-0000-0000-000000000002" }
    }
    telemetry               = { collector_host = "otel.internal.example", environment = "test", sample_ratio = 0.25 }
    intent_drain_verifier   = { client_id = "99999999-8888-0000-0000-000000000001", object_id = "99999999-8888-0000-0000-000000000002" }
    intent_host             = { integration_address_space = "10.241.0.0/24", max_instances = 8, partition_count = 6 }
    intent_publication      = true
    quorum_worker_publisher = { client_id = "88888888-0000-0000-0000-000000000001", object_id = "88888888-0000-0000-0000-000000000002" }
    intent_applications = {
      controller_hostname = "aidlctest-intent-controller.azurewebsites.net"
      hub_name            = "IntentRunV1"
      storage_account     = "aidlctestijobs"
      workflow_version    = "test"
      runtime_profile     = "intent-copilot"
      oauth_client_id     = "fixture"
      github = {
        app_id     = "12345"
        app_key_id = "https://aidlctest-git.vault.azure.net/keys/github/0123456789abcdef0123456789abcdef"
        repositories = [{
          projectId = "project", repo = "example/app", repositoryId = 33, installationId = 41, baseBranch = "main"
        }]
      }
    }
  }
  override_resource {
    target          = azurerm_resource_group_template_deployment.intent["private"]
    override_during = plan
    values          = { output_content = "{\"endpoint\":{\"value\":\"https://aidlctestintent3f349124f910df5255ed0d5ab26bab30d01f8814.fixture.region.azurecontainerapps.io/\"}}" }
  }

  assert {
    condition = (
      length(output.intent_github_api_settings) == 1 &&
      output.intent_github_api_settings.INTENT_GITHUB_REPOSITORIES == output.intent_deployment.settings["azure-intent-controller"].INTENT_GITHUB_REPOSITORIES &&
      output.intent_deployment.settings["azure-intent-controller"].INTENT_GITHUB_APP_ID == "12345" &&
      output.intent_deployment.settings["azure-intent-controller"].INTENT_GITHUB_APP_KEY_ID == var.intent_applications.github.app_key_id &&
      alltrue([for role in ["broker", "gateway"] : alltrue([for name in keys(output.intent_deployment.settings["azure-intent-${role}"]) : !startswith(name, "INTENT_GITHUB_")])])
    )
    error_message = "Only the controller may receive the GitHub publisher binding. The API must share its repository map."
  }
  assert {
    condition = (
      alltrue([for app in azurerm_function_app_flex_consumption.intent : (
        app.app_settings["AIDLC_OTEL_ENABLED"] == "true" &&
        app.app_settings["AIDLC_OTEL_ENVIRONMENT"] == "test" &&
        app.app_settings["OTEL_EXPORTER_OTLP_ENDPOINT"] == "https://otel.internal.example" &&
        app.app_settings["OTEL_TRACES_SAMPLER_ARG"] == "0.25"
      )]) &&
      alltrue([for pool in azurerm_resource_group_template_deployment.intent : !strcontains(pool.template_content, "OTEL")])
    )
    error_message = "Only the trusted Functions sites should receive the collector configuration."
  }
  assert {
    condition = (
      output.intent_drain.client_id == output.intent_deployment.drain_client_id &&
      output.intent_drain.hub_name == "IntentRunV1" && output.intent_drain.partition_count == 6 &&
      azurerm_storage_table.intent_instances[0].name == "IntentRunV1Instances" &&
      length(azurerm_storage_queue.intent) == 7 &&
      azurerm_storage_queue.intent["control-05"].name == "intentrunv1-control-05" &&
      azurerm_storage_queue.intent["workitems"].name == "intentrunv1-workitems" &&
      azurerm_role_assignment.intent_drain_queues[0].role_definition_name == "Reader" &&
      endswith(azurerm_role_assignment.intent_drain_queues[0].scope, "/aidlctestijobs/queueServices/default") &&
      azurerm_role_assignment.intent_drain_instances[0].role_definition_name == "Storage Table Data Reader" &&
      azurerm_role_assignment.intent_drain_sessions["private"].scope == azurerm_role_assignment.intent_executor["private"].scope
    )
    error_message = "A distinct verifier requires the complete hub inventory and only the approved pools."
  }
  assert {
    condition = (
      length(azurerm_service_plan.intent) == 3 &&
      alltrue([for plan in azurerm_service_plan.intent : plan.sku_name == "FC1" && plan.os_type == "Linux"]) &&
      length(azurerm_function_app_flex_consumption.intent) == 3 &&
      alltrue([for role, site in azurerm_function_app_flex_consumption.intent :
        site.id == output.intent_deployment.sites["azure-intent-${role}"] &&
        site.default_hostname == output.intent_deployment.hostnames[role] &&
        !site.enabled && !site.public_network_access_enabled && site.https_only &&
        !site.webdeploy_publish_basic_authentication_enabled &&
        site.runtime_name == "node" && site.runtime_version == "22" && site.maximum_instance_count == 8 &&
        site.site_config[0].minimum_tls_version == "1.2" && site.site_config[0].scm_minimum_tls_version == "1.2" &&
        !site.site_config[0].remote_debugging_enabled &&
        site.identity[0].type == "UserAssigned" && one(site.identity[0].identity_ids) == azurerm_user_assigned_identity.intent_host[role].id &&
        site.storage_authentication_type == "UserAssignedIdentity" && site.storage_user_assigned_identity_id == azurerm_user_assigned_identity.intent_host[role].id &&
        site.storage_container_endpoint == "https://${site.app_settings.AzureWebJobsStorage__accountName}.blob.core.windows.net/${role}-package" &&
        azurerm_storage_container.intent_package[role].container_access_type == "private" &&
        site.app_settings["AZURE_INTENT_${upper(role)}_ENABLED"] == "false" &&
        site.app_settings.AzureWebJobsStorage__clientId == azurerm_user_assigned_identity.intent_host[role].client_id &&
        !contains(keys(site.app_settings), "AzureWebJobsStorage") &&
        (role == "controller" || alltrue([for name in keys(site.app_settings) : !startswith(name, "IntentStorage") && !startswith(name, "AzureFunctionsJobHost")]))
      ])
    )
    error_message = "Only private stopped Flex sites with their own host storage, identity and approved release binding may receive code."
  }
  assert {
    condition = (
      length(azurerm_role_assignment.intent_tokens) == 1 &&
      azurerm_role_assignment.intent_tokens["private"].principal_id == azurerm_user_assigned_identity.intent_host["broker"].principal_id &&
      azurerm_role_assignment.intent_tokens["private"].scope == azurerm_key_vault.quorum_tokens["private"].id &&
      azurerm_role_assignment.intent_tokens["private"].role_definition_name == "Key Vault Secrets User" &&
      length(azurerm_role_assignment.quorum_token_writer) == 0 &&
      length(azurerm_role_assignment.intent_artifacts) == 2 &&
      azurerm_role_assignment.intent_artifacts["controller"].role_definition_name == "Storage Blob Data Contributor" &&
      azurerm_role_assignment.intent_artifacts["gateway"].role_definition_name == "Storage Blob Data Reader" &&
      length(azurerm_subnet_route_table_association.intent_host) == 3 &&
      alltrue([for group in azurerm_firewall_policy_rule_collection_group.quorum["private"].application_rule_collection : group.action == "Deny" ? contains(one(group.rule).source_addresses, "10.241.0.0/24") :
        length(group.rule) == 5 && alltrue([for rule in group.rule : !contains(["intent-controller", "intent-broker", "intent-gateway"], rule.name) ||
          toset(rule.destination_fqdns) == toset(concat(["login.microsoftonline.com", "cdn.functions.azure.com"], rule.name == "intent-controller" ? ["api.github.com"] : []))
        ])
      ])
    )
    error_message = "Keep controller checkpoints, gateway reads, broker token reads and host egress separate from worker access."
  }
}

run "reject_managed_wrong_hub" {
  command = plan
  variables {
    intent_host             = { integration_address_space = "10.241.0.0/24", max_instances = 8, partition_count = 6 }
    intent_publication      = true
    quorum_worker_publisher = { client_id = "88888888-0000-0000-0000-000000000001", object_id = "88888888-0000-0000-0000-000000000002" }
    intent_applications = {
      controller_hostname = "aidlctest-intent-controller.azurewebsites.net"
      hub_name            = "IntentRunV1"
      storage_account     = "unrelatedstorage"
      workflow_version    = "test"
      runtime_profile     = "intent-copilot"
      oauth_client_id     = "fixture"
    }
  }
  override_resource {
    target          = azurerm_resource_group_template_deployment.intent["private"]
    override_during = plan
    values          = { output_content = "{\"endpoint\":{\"value\":\"https://aidlctestintent3f349124f910df5255ed0d5ab26bab30d01f8814.fixture.region.azurecontainerapps.io/\"}}" }
  }
  expect_failures = [var.intent_host]
}

run "reject_managed_wrong_site" {
  command = plan
  variables {
    intent_host             = { integration_address_space = "10.241.0.0/24", max_instances = 8, partition_count = 6 }
    intent_publication      = true
    quorum_worker_publisher = { client_id = "88888888-0000-0000-0000-000000000001", object_id = "88888888-0000-0000-0000-000000000002" }
    intent_applications = {
      controller_hostname = "aidlctest-intent-controller.azurewebsites.net"
      hub_name            = "IntentRunV1"
      storage_account     = "aidlctestijobs"
      workflow_version    = "test"
      runtime_profile     = "intent-copilot"
      oauth_client_id     = "fixture"
    }
  }
  override_resource {
    target          = azurerm_resource_group_template_deployment.intent["private"]
    override_during = plan
    values          = { output_content = "{\"endpoint\":{\"value\":\"https://aidlctestintent3f349124f910df5255ed0d5ab26bab30d01f8814.fixture.region.azurecontainerapps.io/\"}}" }
  }
  override_resource {
    target          = azurerm_function_app_flex_consumption.intent["gateway"]
    override_during = plan
    values          = { default_hostname = "aidlctest-intent-gateway-other.azurewebsites.net" }
  }
  expect_failures = [azurerm_function_app_flex_consumption.intent["gateway"]]
}

run "reject_managed_missing_scm" {
  command = plan
  variables {
    intent_host             = { integration_address_space = "10.241.0.0/24", max_instances = 8, partition_count = 6 }
    intent_publication      = true
    quorum_worker_publisher = { client_id = "88888888-0000-0000-0000-000000000001", object_id = "88888888-0000-0000-0000-000000000002" }
    intent_applications = {
      controller_hostname = "aidlctest-intent-controller.azurewebsites.net"
      hub_name            = "IntentRunV1"
      storage_account     = "aidlctestijobs"
      workflow_version    = "test"
      runtime_profile     = "intent-copilot"
      oauth_client_id     = "fixture"
    }
  }
  override_resource {
    target          = azurerm_resource_group_template_deployment.intent["private"]
    override_during = plan
    values          = { output_content = "{\"endpoint\":{\"value\":\"https://aidlctestintent3f349124f910df5255ed0d5ab26bab30d01f8814.fixture.region.azurecontainerapps.io/\"}}" }
  }
  override_resource {
    target          = azurerm_private_endpoint.intent["controller"]
    override_during = plan
    values = {
      private_service_connection = { status = "Approved", private_ip_address = "10.240.0.10" }
      private_dns_zone_configs   = [{ record_sets = [{ type = "A", fqdn = "aidlctest-intent-controller.privatelink.azurewebsites.net.", ip_addresses = ["10.240.0.10"] }] }]
    }
  }
  expect_failures = [azurerm_private_endpoint.intent["controller"]]
}

run "reject_partial_managed_binding" {
  command = plan
  variables {
    intent_host = { integration_address_space = "10.241.0.0/24", max_instances = 8 }
  }
  expect_failures = [var.intent_host]
}

run "reject_missing_hub_queue_dns" {
  command = plan
  variables {
    intent_pool              = null
    intent_private_endpoints = null
    intent_host              = { integration_address_space = "10.241.0.0/24", max_instances = 8 }
  }
  override_resource {
    target          = azurerm_private_endpoint.intent_storage["jobs_queue"]
    override_during = plan
    values = {
      private_service_connection = { status = "Approved", private_ip_address = "10.240.0.12" }
      private_dns_zone_configs   = [{ record_sets = [{ type = "A", fqdn = "aidlctestqjobs.privatelink.queue.core.windows.net.", ip_addresses = ["10.240.0.12"] }] }]
    }
  }
  expect_failures = [azurerm_private_endpoint.intent_storage["jobs_queue"]]
}

run "managed_hosts_alongside_quorum" {
  command = plan
  variables {
    intent_pool              = null
    intent_private_endpoints = null
    intent_host              = { integration_address_space = "10.241.0.0/24", max_instances = 8 }
    collaboration = {
      browser_client_id         = "00000000-1111-2222-3333-444444444444"
      integration_address_space = "10.242.0.0/23"
    }
    quorum = { worker_digest = "sha256:${sha256("quorum")}", max_sessions = 3, copilot_egress = "enterprise" }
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
      output.collaboration_deployment == null && length(azurerm_container_app.documents) == 0 &&
      output.collaboration_bootstrap.secret_name == "yjs-signing" &&
      !contains(keys(azurerm_function_app_flex_consumption.applications["api"].app_settings), "YJS_TOKEN_SECRET_VERSION") &&
      length(azurerm_key_vault.quorum_tokens) == 1 && length(azurerm_role_assignment.quorum_token_writer) == 1 &&
      azurerm_role_assignment.quorum_token_writer["private"].principal_id == azurerm_user_assigned_identity.broker.principal_id &&
      azurerm_role_assignment.intent_tokens["private"].scope == azurerm_role_assignment.quorum_token_reader["private"].scope &&
      azurerm_storage_account.quorum["jobs"].name != azurerm_storage_account.intent["jobs"].name &&
      length(azurerm_private_dns_zone.quorum_host) == 3 &&
      length(azurerm_subnet.quorum_host) == 3 && length(azurerm_subnet.intent_host) == 3 &&
      length(azurerm_subnet_route_table_association.quorum_host) == 3 &&
      length(azurerm_subnet_route_table_association.intent_host) == 0
    )
    error_message = "Both hosted runtimes share DNS and the token vault while retaining separate subnet, history and release ownership."
  }
}

run "reject_intent_runtime_as_verifier" {
  command = plan
  variables {
    intent_drain_verifier   = { client_id = "00000000-0000-0000-0000-000000000005", object_id = "99999999-8888-0000-0000-000000000002" }
    intent_host             = { integration_address_space = "10.241.0.0/24", max_instances = 8, partition_count = 6 }
    intent_publication      = true
    quorum_worker_publisher = { client_id = "88888888-0000-0000-0000-000000000001", object_id = "88888888-0000-0000-0000-000000000002" }
    intent_applications = {
      controller_hostname = "aidlctest-intent-controller.azurewebsites.net"
      hub_name            = "IntentRunV1"
      storage_account     = "aidlctestijobs"
      workflow_version    = "test"
      runtime_profile     = "intent-copilot"
      oauth_client_id     = "fixture"
    }
  }
  override_resource {
    target          = azurerm_resource_group_template_deployment.intent["private"]
    override_during = plan
    values          = { output_content = "{\"endpoint\":{\"value\":\"https://aidlctestintent3f349124f910df5255ed0d5ab26bab30d01f8814.fixture.region.azurecontainerapps.io/\"}}" }
  }

  expect_failures = [azurerm_role_assignment.intent_drain_instances[0]]
}

run "retain_intent_worker" {
  command = plan
  variables {
    intent_pool = {
      worker_digest        = "sha256:${sha256("intent")}"
      runtime_version      = sha256("runtime")
      max_sessions         = 4
      additional_workers   = { "sha256:${sha256("candidate")}" = { runtime_version = sha256("next"), max_sessions = 2 } }
      active_worker_digest = "sha256:${sha256("candidate")}"
    }
  }
  assert {
    condition = (
      length(azurerm_resource_group_template_deployment.intent) == 2 &&
      length(azurerm_role_assignment.intent_executor) == 2 &&
      length(azurerm_container_app_environment.intent) == 1 &&
      output.intent_controller_settings.INTENT_RUNTIME_VERSION == sha256("next") &&
      azurerm_resource_group_template_deployment.intent["private"].name != azurerm_resource_group_template_deployment.intent[var.intent_pool.active_worker_digest].name
    )
    error_message = "Keep the previous private pool when selecting a new image and runtime."
  }
}

override_resource {
  target          = azurerm_user_assigned_identity.documents["private"]
  override_during = plan
  values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-yjs", client_id = "00000000-1111-2222-3333-555555555555", principal_id = "00000000-1111-2222-3333-666666666666" }
}
override_resource {
  target          = azurerm_key_vault.documents["private"]
  override_during = plan
  values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.KeyVault/vaults/aidlctest-docs", vault_uri = "https://aidlctest-docs.vault.azure.net/" }
}
override_resource {
  target          = azurerm_web_pubsub.events["private"]
  override_during = plan
  values          = { id = "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/aidlctest-platform/providers/Microsoft.SignalRService/WebPubSub/aidlctest-events", hostname = "aidlctest-events.webpubsub.azure.com" }
}

override_resource {
  target          = azurerm_container_app.documents["private"]
  override_during = plan
  values          = { ingress = { fqdn = "aidlctest-yjs.internal.test.azurecontainerapps.io" } }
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

run "dashboard_intent_release" {
  command = plan
  variables {
    telemetry               = { collector_host = "otel.internal.example", environment = "test", sample_ratio = 0.25 }
    intent_drain_verifier   = { client_id = "99999999-8888-0000-0000-000000000001", object_id = "99999999-8888-0000-0000-000000000002" }
    intent_host             = { integration_address_space = "10.241.0.0/24", max_instances = 8, partition_count = 6 }
    intent_publication      = true
    quorum_worker_publisher = { client_id = "88888888-0000-0000-0000-000000000001", object_id = "88888888-0000-0000-0000-000000000002" }
    intent_applications = {
      controller_hostname = "aidlctest-intent-controller.azurewebsites.net"
      hub_name            = "IntentRunV1"
      storage_account     = "aidlctestijobs"
      workflow_version    = "test"
      runtime_profile     = "intent-copilot"
      oauth_client_id     = "fixture"
      github = {
        app_id     = "12345"
        app_key_id = "https://aidlctest-git.vault.azure.net/keys/github/0123456789abcdef0123456789abcdef"
        repositories = [{
          projectId = "project", repo = "example/app", repositoryId = 33, installationId = 41, issueReaderInstallationId = 42, baseBranch = "main", checks = "typescript-v1"
          }, {
          projectId = "project", repo = "example/library", repositoryId = 34, installationId = 41, baseBranch = "main", checks = "typescript-npm-v1"
        }]
      }
    }
    quorum = { worker_digest = "sha256:${sha256("quorum")}", max_sessions = 3, copilot_egress = "enterprise" }
    quorum_host = {
      hub_name         = "QuorumEditV1"
      model_audience   = "66666666-6666-6666-6666-666666666666"
      api_audience     = "77777777-7777-7777-7777-777777777777"
      api_scope        = "access"
      admin_role       = "admin"
      oauth_client_id  = "fixture"
      workflow_version = "test"
      runtime_profile  = "intent-copilot"
      max_instances    = 40
    }
    quorum_applications = {
      application_origin   = "https://app.example.org"
      oauth_secret_name    = "oauth-client"
      oauth_secret_version = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
    collaboration = {
      browser_client_id         = "00000000-1111-2222-3333-444444444444"
      integration_address_space = "10.242.0.0/23"
      release                   = { image_digest = "sha256:${sha256("documents")}", secret_version = "1234567890abcdef1234567890abcdef" }
    }
    intent_dashboard = {
      model          = "pinned-v1"
      release_sha256 = sha256("dashboard-release")
      issue_reader   = { app_id = "24680", app_key_id = "https://aidlctest-git.vault.azure.net/keys/reader/0123456789abcdef0123456789abcdef" }
    }
  }
  override_resource {
    target          = azurerm_resource_group_template_deployment.intent["private"]
    override_during = plan
    values          = { output_content = "{\"endpoint\":{\"value\":\"https://aidlctestintent3f349124f910df5255ed0d5ab26bab30d01f8814.fixture.region.azurecontainerapps.io/\"}}" }
  }

  assert {
    condition = (
      azurerm_container_app_environment.documents["private"].internal_load_balancer_enabled &&
      azurerm_container_app_environment.documents["private"].public_network_access == "Disabled" &&
      !azurerm_container_app.documents["private"].ingress[0].allow_insecure_connections &&
      azurerm_container_app.documents["private"].template[0].min_replicas == 1 &&
      azurerm_container_app.documents["private"].template[0].max_replicas == 1 &&
      !azurerm_web_pubsub.events["private"].public_network_access_enabled &&
      !azurerm_web_pubsub.events["private"].local_auth_enabled &&
      azurerm_web_pubsub.events["private"].aad_auth_enabled &&
      !azurerm_function_app_flex_consumption.applications["api"].enabled &&
      output.intent_deployment.dashboard.INTENT_COPILOT_MODEL == "pinned-v1" &&
      azurerm_function_app_flex_consumption.applications["api"].app_settings.INTENT_RELEASE_SHA256 == sha256("dashboard-release") &&
      azurerm_function_app_flex_consumption.applications["api"].app_settings.INTENT_HUB_NAME == "IntentRunV1" &&
      azurerm_function_app_flex_consumption.applications["api"].app_settings.INTENT_STORAGE_ACCOUNT == "aidlctestijobs" &&
      azurerm_function_app_flex_consumption.applications["api"].app_settings.INTENT_GITHUB_READER_APP_ID == "24680" &&
      !contains(keys(azurerm_function_app_flex_consumption.applications["api"].app_settings), "INTENT_GITHUB_APP_KEY_ID") &&
      !contains(keys(azurerm_function_app_flex_consumption.applications["broker"].app_settings), "INTENT_RELEASE_SHA256")
    )
    error_message = "The stopped API must share the exact private route and receive only reader authority."
  }
}

run "reject_unbound_dashboard" {
  command = plan
  variables {
    intent_dashboard = { release_sha256 = sha256("bad"), model = "auto" }
  }
  expect_failures = [var.intent_dashboard]
}

run "reject_collaboration_without_api" {
  command = plan
  variables {
    collaboration = {
      browser_client_id         = "00000000-1111-2222-3333-444444444444"
      integration_address_space = "10.242.0.0/23"
    }
  }
  expect_failures = [var.collaboration]
}

run "reject_collaboration_intent_overlap" {
  command = plan
  variables {
    intent_pool              = null
    intent_private_endpoints = null
    intent_host              = { integration_address_space = "10.241.1.0/24", max_instances = 8 }
    quorum                   = { worker_digest = "sha256:${sha256("quorum")}", max_sessions = 3, copilot_egress = "enterprise" }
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
    collaboration = {
      browser_client_id         = "00000000-1111-2222-3333-444444444444"
      integration_address_space = "10.241.0.0/23"
    }
  }
  expect_failures = [var.collaboration]
}

run "reject_unpinned_collaboration" {
  command = plan
  variables {
    quorum = { worker_digest = "sha256:${sha256("quorum")}", max_sessions = 3, copilot_egress = "enterprise" }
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
    collaboration = {
      browser_client_id         = "00000000-1111-2222-3333-444444444444"
      integration_address_space = "10.242.0.0/23"
      release                   = { image_digest = "latest", secret_version = "1234567890abcdef1234567890abcdef" }
    }
  }
  expect_failures = [var.collaboration]
}

run "reject_shared_catalog_publisher" {
  command = plan
  variables {
    platform_bootstrap = {
      admin_client_id = "77777777-8888-0000-0000-000000000000"
      publisher       = { client_id = "77777777-8888-0000-0000-000000000001", object_id = "99999999-0000-0000-0000-000000000001" }
    }
  }
  expect_failures = [azurerm_role_assignment.catalog_seed]
}
