locals {
  uuid_pattern = "(?i)^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$"
}

variable "subscription_id" {
  type        = string
  description = "Explicit operator-approved Azure subscription. There is no default."
  validation {
    condition     = can(regex(local.uuid_pattern, var.subscription_id))
    error_message = "Supply an explicit subscription UUID."
  }
}

variable "tenant_id" {
  type        = string
  description = "Explicit operator-approved Entra tenant. There is no default."
  validation {
    condition     = can(regex(local.uuid_pattern, var.tenant_id))
    error_message = "Supply an explicit workforce tenant UUID."
  }
}

variable "deployer_client_id" {
  type        = string
  description = "Approved workload-federated deployment identity; no Azure CLI credential fallback."
  validation {
    condition     = can(regex(local.uuid_pattern, var.deployer_client_id))
    error_message = "Supply a valid UUID for deployer_client_id."
  }
}

variable "deployer_object_id" {
  type        = string
  description = "Object ID of the approved federated deployer, for key provisioning RBAC."
  validation {
    condition     = can(regex(local.uuid_pattern, var.deployer_object_id))
    error_message = "Supply a valid UUID for deployer_object_id."
  }
}
variable "location" {
  type        = string
  description = "Operator-approved region after service availability and budget review."
  validation {
    condition     = try(trimspace(var.location) != "" && trimspace(var.location) == var.location, false)
    error_message = "Supply a nonempty location without surrounding whitespace."
  }
}

variable "name" {
  type        = string
  description = "Globally unique lowercase prefix (6-16 alphanumeric characters)."
  validation {
    condition     = can(regex("^[a-z][a-z0-9]{5,15}$", var.name))
    error_message = "Use 6-16 lowercase alphanumeric characters, starting with a letter."
  }
}

variable "postgres_admin_object_id" {
  type        = string
  description = "Entra administrator object ID for explicit database bootstrap/migrations."
  validation {
    condition     = can(regex(local.uuid_pattern, var.postgres_admin_object_id))
    error_message = "Supply a valid UUID for postgres_admin_object_id."
  }
}

variable "postgres_admin_name" {
  type        = string
  description = "Display name of the approved PostgreSQL Entra administrator."
  validation {
    condition     = try(trimspace(var.postgres_admin_name) != "" && trimspace(var.postgres_admin_name) == var.postgres_admin_name, false)
    error_message = "Supply a nonempty postgres_admin_name without surrounding whitespace."
  }
}

variable "postgres_admin_type" {
  type        = string
  description = "Administrator principal type."
  validation {
    condition     = contains(["User", "Group", "ServicePrincipal"], var.postgres_admin_type)
    error_message = "Select User, Group or ServicePrincipal."
  }
}

variable "address_space" {
  type        = string
  description = "Approved non-overlapping private VNet CIDR, with at least /22 capacity."
  validation {
    condition = try(
      var.address_space == "${cidrhost(var.address_space, 0)}/${tonumber(split("/", var.address_space)[1])}" &&
      tonumber(split("/", var.address_space)[1]) <= 22 &&
      anytrue([for private in ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"] :
        tonumber(split("/", var.address_space)[1]) >= tonumber(split("/", private)[1]) &&
        cidrhost("${cidrhost(var.address_space, 0)}/${split("/", private)[1]}", 0) == cidrhost(private, 0)
      ]), false
    )
    error_message = "Use an aligned private IPv4 CIDR entirely within RFC 1918 space, /22 or larger."
  }
}

variable "tags" {
  type        = map(string)
  description = "Required organizational ownership, environment and cost tags."
  validation {
    condition     = try(length(var.tags) > 0 && alltrue([for key, value in var.tags : trimspace(key) != "" && trimspace(value) != ""]), false)
    error_message = "Supply nonempty organizational tags and values."
  }
}

variable "postgres_sku" {
  type        = string
  description = "Approved PostgreSQL SKU; intentionally no cost-incurring default."
  validation {
    condition     = try(trimspace(var.postgres_sku) != "" && trimspace(var.postgres_sku) == var.postgres_sku, false)
    error_message = "Supply a nonempty postgres_sku without surrounding whitespace."
  }
}

variable "postgres_storage_mb" {
  type        = number
  description = "Approved PostgreSQL storage allocation in MiB."
  validation {
    condition     = try(var.postgres_storage_mb > 0 && floor(var.postgres_storage_mb) == var.postgres_storage_mb, false)
    error_message = "Use a positive whole number of MiB for database storage."
  }
}

variable "backup_retention_days" {
  type        = number
  description = "Reviewed database and blob recovery retention, 7-35 days."
  validation {
    condition     = var.backup_retention_days >= 7 && var.backup_retention_days <= 35 && floor(var.backup_retention_days) == var.backup_retention_days
    error_message = "Retention must be between 7 and 35 whole days."
  }
}

variable "deletion_protection" {
  type        = bool
  default     = true
  description = "Protect foundation resources with an Azure CanNotDelete lock."
}

variable "telemetry" {
  description = "Optional private OTLP/HTTP collector for trusted hosts. Supply a DNS name without a scheme, path or credentials. Requires private DNS and TLS on port 443."
  type = object({
    collector_host = string
    environment    = string
    sample_ratio   = optional(number, 1)
  })
  default = null
  validation {
    condition = var.telemetry == null ? true : try(
      length(var.telemetry.collector_host) <= 253 &&
      can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z][a-z0-9-]{0,61}[a-z0-9]$", var.telemetry.collector_host)) &&
      can(regex("^[a-z][a-z0-9-]{0,31}$", var.telemetry.environment)) &&
      var.telemetry.sample_ratio >= 0 && var.telemetry.sample_ratio <= 1, false
    )
    error_message = "Use a lowercase collector FQDN, a short lowercase environment slug and a sample ratio from zero through one."
  }
}

locals {
  telemetry_settings = var.telemetry == null ? {} : {
    AIDLC_OTEL_ENABLED          = "true"
    AIDLC_OTEL_ENVIRONMENT      = var.telemetry.environment
    OTEL_EXPORTER_OTLP_ENDPOINT = "https://${var.telemetry.collector_host}"
    OTEL_TRACES_SAMPLER_ARG     = tostring(var.telemetry.sample_ratio)
  }
}
