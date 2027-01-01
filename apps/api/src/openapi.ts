/**
 * Breeze RMM API - OpenAPI 3.0 Specification
 *
 * This file defines the complete API documentation for the Breeze RMM platform.
 * Documentation is served via Swagger UI at /api/v1/docs
 */

import { ACTOR_TYPES, AUDIT_RESULTS } from '@breeze/shared';

/** `PolicyWindowCounts` of @breeze/shared. */
const policyWindowCountsSchema = {
  type: 'object',
  required: ['devices', 'withWindow', 'openNow', 'withoutWindow', 'suppressPatching', 'nextOpening', 'lastDeviceOpening'],
  properties: {
    devices: { type: 'integer' },
    withWindow: { type: 'integer', description: 'Devices whose window opens within 35 days, the open ones included.' },
    openNow: { type: 'integer', description: 'A part of withWindow: the window is open for at least 15 more minutes.' },
    withoutWindow: {
      type: 'object',
      required: ['none', 'opensTooLate'],
      properties: {
        none: { type: 'integer', description: 'No Configuration Policy gives the device a window.' },
        opensTooLate: { type: 'integer', description: 'The window does not open within 35 days.' }
      }
    },
    suppressPatching: { type: 'integer', description: 'The devices of withWindow whose window suppresses patching.' },
    nextOpening: {
      type: 'object',
      nullable: true,
      description: 'The first opening among the devices of withWindow whose window is not open yet.',
      required: ['at', 'timezone'],
      properties: { at: { type: 'string', format: 'date-time' }, timezone: { type: 'string' } }
    },
    lastDeviceOpening: {
      type: 'object',
      nullable: true,
      description: 'The last opening among the same devices.',
      required: ['at', 'timezone'],
      properties: { at: { type: 'string', format: 'date-time' }, timezone: { type: 'string' } }
    }
  }
} as const;

const softwareDeploymentCountsSchema = {
  type: 'object',
  description: 'How many devices are in each state. `waiting` is there only for a policy_window deployment and is a part of `pending`.',
  properties: {
    pending: { type: 'integer' }, waiting: { type: 'integer' }, inProgress: { type: 'integer' }, completed: { type: 'integer' },
    failed: { type: 'integer' }, cancelled: { type: 'integer' }, total: { type: 'integer' }
  }
} as const;

const softwareDeploymentOrgIdParam = {
  name: 'orgId', in: 'query', schema: { type: 'string', format: 'uuid' },
  description: 'The organization of the deployment. Required when the caller can access several.'
} as const;

/** The body of a deployment request for several organizations; the create also takes `requestId`. */
const deploymentRequestProperties = {
  name: { type: 'string', maxLength: 255 },
  softwareVersionId: { type: 'string', format: 'uuid', description: 'Exactly one of softwareVersionId and catalogId. The package belongs to the partner.' },
  catalogId: { type: 'string', format: 'uuid', description: 'A catalog item with package manager install methods. Windows and macOS devices of one organization give two deployments.' },
  versionMode: { type: 'string', enum: ['latest', 'exact'] },
  requestedVersion: { type: 'string', maxLength: 64 },
  deploymentType: { type: 'string', enum: ['install'] },
  partnerGroupIds: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', format: 'uuid' }, description: 'Partner-wide device groups.' },
  scheduleType: {
    type: 'string',
    enum: ['immediate', 'scheduled', 'policy_window'],
    description: '`policy_window`: each device waits for the maintenance window of its own Configuration Policy; takes no `scheduledAt`. `scheduled` needs `scheduledAt`.'
  },
  scheduledAt: { type: 'string', format: 'date-time', description: 'For `scheduled` only, and in the future.' },
  options: { type: 'object' }
} as const;
const deploymentRequestRequired = ['name', 'deploymentType', 'partnerGroupIds', 'scheduleType'] as const;

const deploymentRequestOutcomesSchema = {
  type: 'array',
  description: 'One entry per organization, by name.',
  items: {
    type: 'object',
    required: ['orgId', 'orgName', 'outcome', 'deploymentIds', 'deviceCount'],
    properties: {
      orgId: { type: 'string', format: 'uuid' },
      orgName: { type: 'string' },
      outcome: {
        type: 'string',
        enum: ['created', 'existing', 'failed', 'not_created'],
        description: '`existing`: an earlier send of this request made the deployment. `failed`: there is a deployment, and no device can install. `not_created`: nothing was made; send the same request again to make only what is missing, or a new request when `message` says so.'
      },
      deploymentIds: { type: 'array', items: { type: 'string', format: 'uuid' }, description: 'One id. With `catalogId`, an organization that has both Windows and macOS devices gets two deployments, and two ids. Empty when the outcome is `not_created`.' },
      deviceCount: { type: 'integer' },
      message: { type: 'string', description: 'Why an organization is `failed` or `not_created`.' },
      windows: { ...policyWindowCountsSchema, description: 'For `policy_window` only, and only when the outcome is `created`: the devices by the window they have now.' }
    }
  }
} as const;

export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Breeze RMM API',
    description: `
Breeze is a fast, modern Remote Monitoring and Management (RMM) platform for MSPs and internal IT teams.

## Authentication

- **Bearer Token (JWT)**: Include the token in the \`Authorization\` header as \`Bearer <token>\`.
  This is the credential for the endpoints documented here; tenancy-mutating writes additionally
  require the session to have completed MFA.
- **API Key (\`X-API-Key\`)**: organization API keys (\`brz_…\`) are **not** general-purpose API
  auth. They authenticate exactly three surfaces: \`POST /mcp/*\`, \`POST /dev/push\`, and
  \`GET\`/\`PATCH /devices/{id}/custom-fields\`. Every other endpoint rejects them with 401.
- **Partner service-principal key (\`brz_sp_…\`, also via \`X-API-Key\`)**: the machine-to-machine
  credential for the \`/partner-api/*\` export and provisioning surface (not documented in this spec).

## Multi-Tenant Architecture

Breeze uses a hierarchical multi-tenant model:

\`\`\`
Partner (MSP) → Organization (Customer) → Site (Location) → Device Group → Device
\`\`\`

API access is scoped based on your authentication context:
- **System scope**: Full access to all resources
- **Partner scope**: Access to all organizations under the partner
- **Organization scope**: Access to resources within the organization

## Rate Limiting

API requests are rate-limited to ensure fair usage. Rate limit headers are included in responses:
- \`X-RateLimit-Limit\`: Maximum requests per window
- \`X-RateLimit-Remaining\`: Remaining requests in current window
- \`X-RateLimit-Reset\`: Unix timestamp when the window resets
    `,
    version: '1.0.0',
    contact: {
      name: 'Breeze RMM Support',
      email: 'support@breezermm.com'
    },
    license: {
      name: 'Proprietary',
      url: 'https://breezermm.com/license'
    }
  },
  servers: [
    {
      url: '/api/v1',
      description: 'Current API version'
    }
  ],
  tags: [
    { name: 'Auth', description: 'Authentication and authorization' },
    { name: 'Users', description: 'User management and invitations' },
    { name: 'Organizations', description: 'Partners, organizations, and sites management' },
    { name: 'Devices', description: 'Device management and monitoring' },
    { name: 'Software', description: 'Software packages and deployments' },
    { name: 'Scripts', description: 'Script library and execution' },
    { name: 'Alerts', description: 'Alert rules, alerts, and notifications' },
    { name: 'Incidents', description: 'Security incidents: status, notes and close' },
    { name: 'Automations', description: 'Automation workflows and runs' },
    { name: 'Policies', description: 'Compliance policy definitions and evaluations' },
    { name: 'Reports', description: 'Reporting and data exports' },
    { name: 'Remote', description: 'Remote access sessions' },
    { name: 'Agents', description: 'Agent enrollment and communication' },
    { name: 'Audit', description: 'Audit logging and activity tracking' }
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'JWT access token obtained from /auth/login'
      },
      apiKeyAuth: {
        type: 'apiKey',
        in: 'header',
        name: 'X-API-Key',
        description:
          'Organization API key (brz_…). Only valid on POST /mcp/*, POST /dev/push, and ' +
          'GET/PATCH /devices/{id}/custom-fields — all other endpoints reject it with 401. ' +
          'For machine-to-machine access use a partner service-principal key (brz_sp_…) ' +
          'against the /partner-api/* surface.'
      }
    },
    schemas: {
      // Custom-field definition importer (#3257 W07)
      CustomFieldDefinitionImportRow: {
        type: 'object',
        required: ['fieldKey', 'name', 'type', 'ownerScope'],
        properties: {
          fieldKey: {
            type: 'string',
            pattern: '^[a-z][a-z0-9_]*$',
            maxLength: 100,
            description: 'Lowercase alphanumeric with underscores — the same rule POST /custom-fields enforces.'
          },
          name: { type: 'string', maxLength: 100 },
          type: { type: 'string', enum: ['text', 'number', 'boolean', 'dropdown', 'date'] },
          options: { type: 'object', nullable: true, description: 'Shared CustomFieldOptions contract (choices/min/max/…).' },
          required: { type: 'boolean' },
          deviceTypes: { type: 'array', nullable: true, items: { type: 'string', enum: ['windows', 'macos', 'linux'] } },
          ownerScope: {
            type: 'string',
            enum: ['partner', 'organization'],
            description: 'Ownership axis. Org XOR partner is enforced by custom_field_definitions_one_owner_chk.'
          },
          organizationId: { type: 'string', format: 'uuid', description: 'Required when ownerScope is "organization".' },
          sourceLabel: {
            type: 'string',
            maxLength: 120,
            description: 'The incumbent RMM\'s own name for the field (e.g. "udf7"). Recorded in the audit trail, never stored on the definition.'
          },
          expectedAnnotation: {
            type: 'string',
            description: 'COMMIT only. The annotation preview returned; the row is rejected if it has since moved.'
          },
          expectedDefinitionId: {
            type: 'string',
            format: 'uuid',
            description: 'COMMIT only. Required when expectedAnnotation is "already-exists" — pins the acknowledgement to one definition.'
          }
        }
      },
      CustomFieldDefinitionImportRequest: {
        type: 'object',
        required: ['rows'],
        properties: {
          partnerId: {
            type: 'string',
            format: 'uuid',
            description: 'System scope only may name a partner other than its own; anyone else supplying a different one gets 403.'
          },
          externalSystem: {
            type: 'string',
            maxLength: 64,
            default: 'csv',
            description: 'Which RMM the file came from (datto_rmm, ninjaone, cw_automate, n_central, csv). Recorded in the audit trail.'
          },
          rows: {
            type: 'array',
            minItems: 1,
            maxItems: 1000,
            items: { $ref: '#/components/schemas/CustomFieldDefinitionImportRow' }
          }
        }
      },
      DeviceCustomFieldImportValue: {
        type: 'object',
        required: ['target', 'value'],
        properties: {
          target: {
            oneOf: [
              {
                type: 'object',
                required: ['kind', 'fieldKey'],
                properties: {
                  kind: { type: 'string', enum: ['customField'] },
                  fieldKey: { type: 'string', minLength: 1, maxLength: 100 }
                }
              },
              {
                type: 'object',
                required: ['kind', 'field'],
                properties: {
                  kind: { type: 'string', enum: ['warranty'] },
                  field: {
                    type: 'string',
                    enum: ['warrantyStartDate', 'warrantyEndDate', 'manufacturer'],
                    description:
                      'device_warranty columns an import may write. "status" is COMPUTED from the end date and never accepted; '
                      + '"is_subscription" is never written at all — a true value suppresses expiry alerting and an import cannot know it.'
                  }
                }
              }
            ]
          },
          value: {
            nullable: true,
            oneOf: [{ type: 'string', maxLength: 10000 }, { type: 'number' }, { type: 'boolean' }],
            description: 'null is an explicit clear, not "absent".'
          }
        }
      },
      DeviceCustomFieldImportRow: {
        type: 'object',
        required: ['values'],
        description:
          'Every identifier is optional and EVERY supplied one is resolved — a row whose identifiers point at different '
          + 'devices is refused as identity-conflict rather than letting the first hit win. Resolution order: deviceId, '
          + '(externalSystem, externalId) via device_external_links, serialNumber, hostname.',
        properties: {
          organizationId: { type: 'string', format: 'uuid', nullable: true, description: 'Narrows resolution to one organization. Out of reach ⇒ org-not-found.' },
          deviceId: { type: 'string', format: 'uuid', nullable: true },
          externalSystem: { type: 'string', maxLength: 64, nullable: true },
          externalId: { type: 'string', maxLength: 255, nullable: true, description: 'Recorded as a durable device_external_links row on the first non-link match, so the next run resolves exactly.' },
          externalSourceInstance: { type: 'string', maxLength: 255, nullable: true, description: 'Reserved; always null today.' },
          serialNumber: { type: 'string', maxLength: 255, nullable: true },
          hostname: { type: 'string', maxLength: 255, nullable: true },
          values: { type: 'array', items: { $ref: '#/components/schemas/DeviceCustomFieldImportValue' } },
          expectedOutcome: {
            type: 'string',
            enum: ['matched', 'link-match', 'ambiguous', 'not-found', 'org-not-found', 'identity-conflict'],
            description: 'COMMIT only. The row outcome preview returned; the row is rejected "annotation-changed" if it has since moved.'
          },
          expectedDeviceId: {
            type: 'string',
            format: 'uuid',
            description: 'COMMIT only. REQUIRED when expectedOutcome is "ambiguous" — pins the acknowledgement to the device the operator picked.'
          }
        }
      },
      DeviceCustomFieldImportRequest: {
        type: 'object',
        required: ['rows'],
        properties: {
          partnerId: {
            type: 'string',
            format: 'uuid',
            description: 'System scope only may name a partner other than its own; anyone else supplying a different one gets 403.'
          },
          externalSystem: {
            type: 'string',
            maxLength: 64,
            default: 'csv',
            description: 'Which RMM the file came from. Used for the audit trail when a row does not name its own.'
          },
          mode: {
            type: 'string',
            enum: ['skip', 'update'],
            default: 'skip',
            description: 'What to do with a field that already holds a value. Per VALUE, not per row.'
          },
          overrideProviderWarranty: {
            type: 'boolean',
            default: false,
            description: 'Replace warranty rows whose data_source is "provider" (a manufacturer API lookup). Off by default: a vendor answer outranks a CSV.'
          },
          rows: {
            type: 'array',
            minItems: 1,
            maxItems: 1000,
            description: 'Capped at 1000 rows AND 5000 total values per request — the row cap alone does not bound the work.',
            items: { $ref: '#/components/schemas/DeviceCustomFieldImportRow' }
          }
        }
      },
      // Common schemas
      Pagination: {
        type: 'object',
        properties: {
          page: { type: 'integer', example: 1 },
          limit: { type: 'integer', example: 50 },
          total: { type: 'integer', example: 100 }
        }
      },
      Error: {
        type: 'object',
        properties: {
          error: { type: 'string', description: 'Error message' },
          message: { type: 'string', description: 'Detailed error message' }
        },
        required: ['error']
      },
      Success: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: true }
        }
      },

      // Auth schemas
      LoginRequest: {
        type: 'object',
        properties: {
          email: { type: 'string', format: 'email', example: 'user@example.com' },
          password: { type: 'string', minLength: 1 }
        },
        required: ['email', 'password']
      },
      LoginResponse: {
        type: 'object',
        properties: {
          user: { $ref: '#/components/schemas/User' },
          tokens: { $ref: '#/components/schemas/Tokens' },
          mfaRequired: { type: 'boolean' },
          tempToken: { type: 'string', description: 'Temporary token for MFA verification' },
          authenticatorRegisterGrantId: {
            type: 'string',
            description:
              'Single-use 300s grant for registering this device as an approver. Only returned on POST /auth/login and /auth/mfa/verify to clients sending X-Breeze-Mobile-Device-Id; never on /auth/register or /auth/refresh.',
          },
        }
      },
      RegisterRequest: {
        type: 'object',
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 8 },
          name: { type: 'string', minLength: 1, maxLength: 255 }
        },
        required: ['email', 'password', 'name']
      },
      Tokens: {
        type: 'object',
        properties: {
          accessToken: { type: 'string' },
          expiresInSeconds: { type: 'integer', example: 900 }
        }
      },
      MfaSetupResponse: {
        type: 'object',
        properties: {
          secret: { type: 'string' },
          otpAuthUrl: { type: 'string' },
          qrCodeDataUrl: { type: 'string' },
          recoveryCodes: { type: 'array', items: { type: 'string' } }
        }
      },

      // User schemas
      User: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          email: { type: 'string', format: 'email' },
          name: { type: 'string' },
          avatarUrl: { type: 'string', nullable: true },
          mfaEnabled: { type: 'boolean' },
          status: { type: 'string', enum: ['active', 'invited', 'disabled'] },
          lastLoginAt: { type: 'string', format: 'date-time', nullable: true },
          createdAt: { type: 'string', format: 'date-time' }
        }
      },
      InviteUserRequest: {
        type: 'object',
        properties: {
          email: { type: 'string', format: 'email' },
          name: { type: 'string', minLength: 1, maxLength: 255 },
          roleId: { type: 'string', format: 'uuid' },
          orgAccess: { type: 'string', enum: ['all', 'selected', 'none'], description: 'Partner scope only; 400 in organization scope.' },
          orgIds: { type: 'array', items: { type: 'string', format: 'uuid' }, description: 'Partner scope only, with orgAccess=selected; 400 in organization scope.' },
          siteIds: { type: 'array', items: { type: 'string', format: 'uuid' }, description: 'Organization scope only; 400 in partner scope.' },
          deviceGroupIds: { type: 'array', items: { type: 'string', format: 'uuid' }, description: 'Not supported yet: any value is rejected with 400.' }
        },
        required: ['email', 'name', 'roleId']
      },
      Role: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          description: { type: 'string', nullable: true },
          scope: { type: 'string', enum: ['partner', 'organization'] },
          isSystem: { type: 'boolean' }
        }
      },

      // Organization schemas
      Partner: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          slug: { type: 'string' },
          type: { type: 'string', enum: ['msp', 'enterprise', 'internal'] },
          plan: { type: 'string', enum: ['free', 'starter', 'community', 'pro', 'enterprise', 'unlimited'] },
          maxOrganizations: { type: 'integer', nullable: true },
          maxDevices: { type: 'integer', nullable: true },
          billingEmail: { type: 'string', format: 'email', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },
      Organization: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          partnerId: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          slug: { type: 'string' },
          type: { type: 'string', enum: ['customer', 'internal'] },
          status: { type: 'string', enum: ['active', 'suspended', 'trial', 'churned', 'offboarding'] },
          maxDevices: { type: 'integer', nullable: true },
          contractStart: { type: 'string', format: 'date-time', nullable: true },
          contractEnd: { type: 'string', format: 'date-time', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },
      Site: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          timezone: { type: 'string', example: 'America/New_York' },
          address: { type: 'object', nullable: true },
          contact: { type: 'object', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },

      // Device schemas
      Device: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          siteId: { type: 'string', format: 'uuid' },
          agentId: { type: 'string' },
          hostname: { type: 'string' },
          displayName: { type: 'string', nullable: true },
          osType: { type: 'string', enum: ['windows', 'macos', 'linux'] },
          osVersion: { type: 'string' },
          architecture: { type: 'string' },
          agentVersion: { type: 'string' },
          watchdogVersion: { type: 'string', nullable: true },
          helperVersion: { type: 'string', nullable: true },
          status: { type: 'string', enum: ['online', 'offline', 'maintenance', 'decommissioned'] },
          lastSeenAt: { type: 'string', format: 'date-time', nullable: true },
          enrolledAt: { type: 'string', format: 'date-time' },
          tags: { type: 'array', items: { type: 'string' } },
          hardware: { $ref: '#/components/schemas/DeviceHardware' }
        }
      },
      DeviceHardware: {
        type: 'object',
        properties: {
          cpuModel: { type: 'string', nullable: true },
          cpuCores: { type: 'integer', nullable: true },
          ramTotalMb: { type: 'integer', nullable: true },
          diskTotalGb: { type: 'integer', nullable: true },
          serialNumber: { type: 'string', nullable: true },
          productSku: { type: 'string', nullable: true, description: 'System SKU from SMBIOS (the HP product number); null until reported' },
          manufacturer: { type: 'string', nullable: true },
          model: { type: 'string', nullable: true },
          motherboardManufacturer: { type: 'string', nullable: true },
          motherboardProduct: { type: 'string', nullable: true },
          motherboardVersion: { type: 'string', nullable: true },
          systemUuid: { type: 'string', format: 'uuid', nullable: true, description: 'SMBIOS system UUID (canonical lower-case); a reinstall hint, null when unreported or a known placeholder' },
          memorySlotsTotal: { type: 'integer', nullable: true, description: 'Physical memory slots in system-memory arrays; null until reported' },
          memoryMaxCapacityMb: { type: 'integer', nullable: true, description: 'Maximum supported memory (MiB)' },
          memorySoldered: { type: 'boolean', nullable: true, description: 'true = on-package memory with no slot inventory (e.g. Apple Silicon)' },
          memoryObservedAt: { type: 'string', format: 'date-time', nullable: true, description: 'When slot inventory was last reported; null = never (agent needs an update)' }
        }
      },
      DeviceMemoryModule: {
        type: 'object',
        description: 'One physical memory slot, populated or empty (#5351)',
        properties: {
          id: { type: 'string', format: 'uuid' },
          slotKey: { type: 'string', description: 'Agent-computed stable slot identity' },
          slotIndex: { type: 'integer', description: 'Order as reported by the agent' },
          locator: { type: 'string', example: 'DIMM_A1' },
          bankLabel: { type: 'string', nullable: true },
          populated: { type: 'boolean' },
          capacityMb: { type: 'integer', nullable: true },
          memoryType: { type: 'string', nullable: true, example: 'DDR4' },
          formFactor: { type: 'string', nullable: true, example: 'DIMM' },
          speedMts: { type: 'integer', nullable: true, description: 'Rated speed (MT/s)' },
          configuredSpeedMts: { type: 'integer', nullable: true, description: 'Configured speed (MT/s)' },
          manufacturer: { type: 'string', nullable: true },
          partNumber: { type: 'string', nullable: true },
          serialNumber: { type: 'string', nullable: true },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },
      AgentMemoryReport: {
        type: 'object',
        description: 'Optional per-slot memory snapshot on the agent hardware report. Validated separately: an invalid block is ignored and the base hardware still saves; an absent block leaves stored memory untouched.',
        required: ['modules'],
        properties: {
          slotsTotal: { type: 'integer', minimum: 0, maximum: 256, nullable: true },
          maxCapacityMb: { type: 'integer', minimum: 0, nullable: true },
          soldered: { type: 'boolean', nullable: true },
          modules: {
            type: 'array',
            maxItems: 256,
            description: 'One entry per slot, populated or not; slotKey must be unique',
            items: {
              type: 'object',
              required: ['slotKey', 'locator', 'populated'],
              properties: {
                slotKey: { type: 'string', minLength: 1, maxLength: 160 },
                locator: { type: 'string', minLength: 1, maxLength: 128 },
                bankLabel: { type: 'string', maxLength: 128, nullable: true },
                populated: { type: 'boolean' },
                capacityMb: { type: 'integer', minimum: 0, nullable: true },
                memoryType: { type: 'string', maxLength: 32, nullable: true },
                formFactor: { type: 'string', maxLength: 32, nullable: true },
                speedMts: { type: 'integer', minimum: 0, nullable: true },
                configuredSpeedMts: { type: 'integer', minimum: 0, nullable: true },
                manufacturer: { type: 'string', maxLength: 128, nullable: true },
                partNumber: { type: 'string', maxLength: 128, nullable: true },
                serialNumber: { type: 'string', maxLength: 128, nullable: true }
              }
            }
          }
        }
      },
      AgentHardwareReport: {
        allOf: [
          { $ref: '#/components/schemas/DeviceHardware' },
          {
            type: 'object',
            properties: {
              memory: { $ref: '#/components/schemas/AgentMemoryReport' }
            }
          }
        ]
      },
      DeviceMetrics: {
        type: 'object',
        properties: {
          timestamp: { type: 'string', format: 'date-time' },
          cpu: { type: 'number', description: 'CPU usage percentage' },
          ram: { type: 'number', description: 'RAM usage percentage' },
          ramUsedMb: { type: 'integer' },
          disk: { type: 'number', description: 'Disk usage percentage' },
          diskUsedGb: { type: 'number' },
          diskActivityAvailable: { type: 'boolean' },
          diskReadBytes: { type: 'integer' },
          diskWriteBytes: { type: 'integer' },
          diskReadBps: { type: 'integer' },
          diskWriteBps: { type: 'integer' },
          diskReadOps: { type: 'integer' },
          diskWriteOps: { type: 'integer' },
          networkIn: { type: 'integer' },
          networkOut: { type: 'integer' },
          bandwidthInBps: { type: 'integer' },
          bandwidthOutBps: { type: 'integer' },
          processCount: { type: 'integer' }
        }
      },
      DeviceGroup: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          siteId: { type: 'string', format: 'uuid', nullable: true },
          type: { type: 'string', enum: ['static', 'dynamic'] },
          rules: { type: 'object', nullable: true },
          parentId: { type: 'string', format: 'uuid', nullable: true },
          createdAt: { type: 'string', format: 'date-time' }
        }
      },
      DeviceCommand: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          deviceId: { type: 'string', format: 'uuid' },
          type: { type: 'string', enum: ['script', 'reboot', 'shutdown', 'lock', 'update'] },
          status: { type: 'string', enum: ['pending', 'sent', 'completed', 'failed', 'cancelled'] },
          payload: { type: 'object' },
          result: { type: 'object', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
          completedAt: { type: 'string', format: 'date-time', nullable: true }
        }
      },

      // Script schemas
      Script: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid', nullable: true },
          name: { type: 'string' },
          description: { type: 'string', nullable: true },
          category: { type: 'string', nullable: true },
          osTypes: { type: 'array', items: { type: 'string', enum: ['windows', 'macos', 'linux'] } },
          language: { type: 'string', enum: ['powershell', 'bash', 'python', 'cmd'] },
          content: { type: 'string' },
          parameters: { type: 'object', nullable: true },
          timeoutSeconds: { type: 'integer', default: 300 },
          runAs: { type: 'string', enum: ['system', 'user', 'elevated'] },
          isSystem: { type: 'boolean' },
          version: { type: 'integer' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },
      ScriptExecution: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          scriptId: { type: 'string', format: 'uuid' },
          deviceId: { type: 'string', format: 'uuid' },
          triggeredBy: { type: 'string', format: 'uuid' },
          // 'automation' is emitted by the automation runtime only (#3162);
          // the executeScript request body still accepts just the first four,
          // so a caller cannot forge this provenance.
          triggerType: { type: 'string', enum: ['manual', 'scheduled', 'alert', 'policy', 'automation'] },
          parameters: { type: 'object', nullable: true },
          status: { type: 'string', enum: ['pending', 'queued', 'running', 'cancelling', 'completed', 'failed', 'timeout', 'cancelled'] },
          startedAt: { type: 'string', format: 'date-time', nullable: true },
          completedAt: { type: 'string', format: 'date-time', nullable: true },
          exitCode: { type: 'integer', nullable: true },
          stdout: { type: 'string', nullable: true },
          stderr: { type: 'string', nullable: true },
          errorMessage: { type: 'string', nullable: true },
          cancelState: { type: 'string', nullable: true, enum: ['requested', 'confirmed', 'unconfirmed', 'failed'] },
          cancelRequestedAt: { type: 'string', format: 'date-time', nullable: true },
          cancelCommandId: { type: 'string', format: 'uuid', nullable: true }
        }
      },

      // Alert schemas
      AlertRule: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          description: { type: 'string', nullable: true },
          enabled: { type: 'boolean' },
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
          targets: { type: 'object', description: 'Target configuration (devices, sites, etc.)' },
          conditions: { type: 'object', description: 'Alert trigger conditions' },
          cooldownMinutes: { type: 'integer' },
          escalationPolicyId: { type: 'string', format: 'uuid', nullable: true },
          notificationChannels: { type: 'array', items: { type: 'string', format: 'uuid' } },
          autoResolve: { type: 'boolean' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },
      Incident: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          title: { type: 'string' },
          classification: { type: 'string' },
          severity: { type: 'string', enum: ['p1', 'p2', 'p3', 'p4'] },
          status: { type: 'string', enum: ['detected', 'analyzing', 'contained', 'recovering', 'closed'] },
          summary: { type: 'string', nullable: true },
          affectedDevices: { type: 'array', items: { type: 'string', format: 'uuid' } },
          assignedTo: { type: 'string', format: 'uuid', nullable: true },
          detectedAt: { type: 'string', format: 'date-time' },
          containedAt: { type: 'string', format: 'date-time', nullable: true },
          resolvedAt: { type: 'string', format: 'date-time', nullable: true },
          closedAt: { type: 'string', format: 'date-time', nullable: true }
        }
      },
      IncidentWithTimeline: {
        allOf: [
          { $ref: '#/components/schemas/Incident' },
          {
            type: 'object',
            properties: {
              timeline: { type: 'array', items: { $ref: '#/components/schemas/IncidentTimelineEntry' } }
            }
          }
        ]
      },
      IncidentTimelineEntry: {
        type: 'object',
        properties: {
          at: { type: 'string', format: 'date-time' },
          type: { type: 'string', description: 'What the entry is about, such as status_changed, note or incident_closed.' },
          actor: { type: 'string', enum: ['user', 'brain', 'system'] },
          summary: { type: 'string', description: 'For a note, its text.' },
          metadata: { type: 'object', nullable: true, description: 'userId and userName say who changed the status, wrote the note or closed the incident.' }
        }
      },
      Alert: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          ruleId: { type: 'string', format: 'uuid' },
          deviceId: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed'] },
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
          title: { type: 'string' },
          message: { type: 'string', nullable: true },
          context: { type: 'object', nullable: true },
          triggeredAt: { type: 'string', format: 'date-time' },
          acknowledgedAt: { type: 'string', format: 'date-time', nullable: true },
          acknowledgedBy: { type: 'string', format: 'uuid', nullable: true },
          acknowledgedByPrincipalId: { type: 'string', format: 'uuid', nullable: true, description: 'Partner API service principal that acknowledged the alert, or null.' },
          acknowledgedByName: {
            type: 'string',
            nullable: true,
            description: 'Display name for acknowledgedBy. Null when the id no longer resolves to a user.'
          },
          resolvedAt: { type: 'string', format: 'date-time', nullable: true },
          resolvedBy: { type: 'string', format: 'uuid', nullable: true },
          resolvedByPrincipalId: { type: 'string', format: 'uuid', nullable: true, description: 'Partner API service principal that resolved the alert, or null.' },
          resolvedByName: {
            type: 'string',
            nullable: true,
            description: 'Display name for resolvedBy. Null when the id no longer resolves to a user.'
          },
          resolutionNote: { type: 'string', nullable: true },
          suppressedUntil: { type: 'string', format: 'date-time', nullable: true },
          stale: { type: 'boolean', description: 'True for an open alert that gets no new readings because its device is offline. Returned by the list and the detail.' },
          deviceOfflineSince: { type: 'string', format: 'date-time', nullable: true, description: 'Last contact with the device of a stale alert. Null when the alert is not stale, or the device was never seen.' }
        }
      },
      NotificationChannel: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          type: { type: 'string', enum: ['email', 'slack', 'teams', 'webhook', 'pagerduty', 'sms'] },
          config: { type: 'object', description: 'Channel-specific configuration' },
          enabled: { type: 'boolean' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },
      EscalationPolicy: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          steps: { type: 'array', items: { type: 'object' } },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },
      AlertSummary: {
        type: 'object',
        properties: {
          bySeverity: {
            type: 'object',
            properties: {
              critical: { type: 'integer' },
              high: { type: 'integer' },
              medium: { type: 'integer' },
              low: { type: 'integer' },
              info: { type: 'integer' }
            }
          },
          byStatus: {
            type: 'object',
            properties: {
              active: { type: 'integer' },
              acknowledged: { type: 'integer' },
              resolved: { type: 'integer' },
              suppressed: { type: 'integer' }
            }
          },
          total: { type: 'integer' },
          stale: { type: 'integer', description: 'Open alerts that get no new readings because their device is offline. Also counted in the other totals.' }
        }
      },
      ScriptAdmissionTarget: {
        type: 'object',
        additionalProperties: false,
        required: ['requestedDeviceId', 'admission'],
        properties: {
          requestedDeviceId: { type: 'string', format: 'uuid' },
          admission: { type: 'string', enum: ['admitted', 'excluded', 'suppressed', 'denied'] },
          reasonCode: { type: 'string' },
          executionId: { type: 'string', format: 'uuid' },
          commandId: { type: 'string', format: 'uuid' },
          batchId: { type: 'string', format: 'uuid' },
          delivery: { type: 'string', enum: ['delivered', 'indeterminate', 'queued_offline'] }
        }
      },
      ScriptRunGroupTarget: {
        type: 'object',
        required: ['type', 'groupIds'],
        properties: {
          type: { type: 'string', enum: ['groups'] },
          groupIds: { type: 'array', items: { type: 'string', format: 'uuid' }, minItems: 1, maxItems: 500 }
        }
      },
      ScriptAdmissionResult: {
        type: 'object',
        additionalProperties: false,
        required: ['requestId', 'status', 'targets'],
        properties: {
          requestId: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['queued', 'partially_queued', 'rejected'] },
          targets: {
            type: 'array',
            items: { $ref: '#/components/schemas/ScriptAdmissionTarget' }
          }
        }
      },

      // Automation schemas
      Automation: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          description: { type: 'string', nullable: true },
          enabled: { type: 'boolean' },
          trigger: { type: 'object', description: 'Trigger configuration' },
          conditions: { type: 'object', nullable: true },
          actions: { type: 'object', description: 'Actions to execute' },
          onFailure: { type: 'string', enum: ['stop', 'continue', 'notify'] },
          notificationTargets: { type: 'object', nullable: true },
          runCount: { type: 'integer' },
          lastRunAt: { type: 'string', format: 'date-time', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },
      AutomationRun: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          automationId: { type: 'string', format: 'uuid' },
          triggeredBy: { type: 'string' },
          status: { type: 'string', enum: ['running', 'completed', 'failed', 'partial', 'cancelled', 'skipped'] },
          devicesTargeted: { type: 'integer' },
          devicesSucceeded: { type: 'integer' },
          devicesFailed: { type: 'integer' },
          devicesCancelled: { type: 'integer' },
          logs: { type: 'array', items: { type: 'object' } },
          startedAt: { type: 'string', format: 'date-time' },
          completedAt: { type: 'string', format: 'date-time', nullable: true }
        }
      },
      Policy: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          description: { type: 'string', nullable: true },
          enabled: { type: 'boolean' },
          targets: { type: 'object', description: 'Target configuration' },
          rules: { type: 'array', items: { type: 'object' }, description: 'Policy rules' },
          enforcement: { type: 'string', enum: ['monitor', 'warn', 'enforce'] },
          checkIntervalMinutes: { type: 'integer' },
          remediationScriptId: { type: 'string', format: 'uuid', nullable: true },
          lastEvaluatedAt: { type: 'string', format: 'date-time', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },
      PolicyCompliance: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          policyId: { type: 'string', format: 'uuid' },
          deviceId: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['compliant', 'non_compliant', 'pending', 'error'] },
          details: { type: 'object', nullable: true },
          lastCheckedAt: { type: 'string', format: 'date-time' },
          remediationAttempts: { type: 'integer' }
        }
      },

      // Report schemas
      Report: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          orgId: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          type: { type: 'string', enum: ['device_inventory', 'software_inventory', 'alert_summary', 'compliance', 'performance', 'executive_summary'] },
          config: { type: 'object' },
          schedule: { type: 'string', enum: ['one_time', 'daily', 'weekly', 'monthly'] },
          format: { type: 'string', enum: ['csv', 'pdf', 'excel'] },
          lastGeneratedAt: { type: 'string', format: 'date-time', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' }
        }
      },
      ReportRun: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          reportId: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['pending', 'running', 'completed', 'failed'] },
          startedAt: { type: 'string', format: 'date-time' },
          completedAt: { type: 'string', format: 'date-time', nullable: true },
          outputUrl: { type: 'string', nullable: true },
          errorMessage: { type: 'string', nullable: true },
          rowCount: { type: 'integer', nullable: true }
        }
      },

      // Remote Access schemas
      RemoteSession: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          deviceId: { type: 'string', format: 'uuid' },
          userId: { type: 'string', format: 'uuid' },
          type: { type: 'string', enum: ['terminal', 'desktop', 'file_transfer'] },
          status: { type: 'string', enum: ['pending', 'connecting', 'active', 'disconnected', 'failed'] },
          startedAt: { type: 'string', format: 'date-time', nullable: true },
          endedAt: { type: 'string', format: 'date-time', nullable: true },
          durationSeconds: { type: 'integer', nullable: true },
          bytesTransferred: { type: 'integer', nullable: true },
          recordingUrl: { type: 'string', nullable: true },
          createdAt: { type: 'string', format: 'date-time' }
        }
      },
      // Agent schemas
      EnrollmentRequest: {
        type: 'object',
        properties: {
          enrollmentKey: { type: 'string' },
          enrollmentSecret: { type: 'string' },
          hostname: { type: 'string' },
          osType: { type: 'string', enum: ['windows', 'macos', 'linux'] },
          osVersion: { type: 'string' },
          architecture: { type: 'string' },
          agentVersion: { type: 'string' },
          hardwareInfo: { $ref: '#/components/schemas/DeviceHardware' },
          networkInfo: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                mac: { type: 'string' },
                ip: { type: 'string' },
                isPrimary: { type: 'boolean' }
              }
            }
          }
        },
        required: ['enrollmentKey', 'hostname', 'osType', 'osVersion', 'architecture', 'agentVersion']
      },
      EnrollmentResponse: {
        type: 'object',
        properties: {
          agentId: { type: 'string' },
          deviceId: { type: 'string', format: 'uuid' },
          authToken: { type: 'string' },
          orgId: { type: 'string', format: 'uuid' },
          siteId: { type: 'string', format: 'uuid' },
          config: {
            type: 'object',
            properties: {
              heartbeatIntervalSeconds: { type: 'integer' },
              metricsCollectionIntervalSeconds: { type: 'integer' }
            }
          }
        }
      },
      HeartbeatRequest: {
        type: 'object',
        properties: {
          securityCapabilities: {
            type: 'object',
            description: 'Partial listing of the protocol versions an agent can advertise on this check-in.',
            properties: {
              assistPrincipalProtocolVersion: { type: 'integer', description: 'Advertise version 1 to deliver per-person Assist credentials.' },
              assistRevisionsProtocolVersion: { type: 'integer', description: 'Advertise version 1 to receive Assist owner revisions.' }
            }
          },
          metrics: {
            type: 'object',
            properties: {
              cpuPercent: { type: 'number' },
              ramPercent: { type: 'number' },
              ramUsedMb: { type: 'integer' },
              diskPercent: { type: 'number' },
              diskUsedGb: { type: 'number' },
              diskActivityAvailable: { type: 'boolean' },
              diskReadBytes: { type: 'integer' },
              diskWriteBytes: { type: 'integer' },
              diskReadBps: { type: 'integer' },
              diskWriteBps: { type: 'integer' },
              diskReadOps: { type: 'integer' },
              diskWriteOps: { type: 'integer' },
              networkInBytes: { type: 'integer' },
              networkOutBytes: { type: 'integer' },
              processCount: { type: 'integer' }
            },
            required: ['cpuPercent', 'ramPercent', 'ramUsedMb', 'diskPercent', 'diskUsedGb']
          },
          status: { type: 'string', enum: ['ok', 'warning', 'error'] },
          agentVersion: { type: 'string' },
          pendingReboot: { type: 'boolean' },
          lastUser: { type: 'string' },
          uptime: { type: 'integer' }
        },
        required: ['metrics', 'status', 'agentVersion']
      },
      HeartbeatResponse: {
        type: 'object',
        properties: {
          assistRevisions: {
            type: 'array',
            maxItems: 64,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ownerKey: { type: 'string' },
                revision: { type: 'string', pattern: '^[0-9a-f]{32}$' }
              },
              required: ['ownerKey', 'revision']
            }
          },
          commands: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                type: { type: 'string' },
                payload: { type: 'object' }
              }
            }
          },
          configUpdate: { type: 'object', nullable: true },
          upgradeTo: { type: 'string', nullable: true },
          parked: {
            type: 'boolean',
            enum: [true],
            description:
              'Present (true) only on the minimal beat of a device parked in its partner\'s holding area awaiting assignment; '
              + 'every agent route outside the parked allow-list answers 403 device_pending_assignment meanwhile. '
              + 'The full heartbeat never carries it, so a successful beat without it means the device is assigned.'
          }
        }
      },

      // mTLS schemas
      MtlsCertificate: {
        type: 'object',
        properties: {
          certificate: { type: 'string', description: 'PEM-encoded client certificate' },
          privateKey: { type: 'string', description: 'PEM-encoded private key' },
          expiresAt: { type: 'string', format: 'date-time', description: 'Certificate expiration timestamp' },
          serialNumber: { type: 'string', description: 'Certificate serial number' }
        },
        required: ['certificate', 'privateKey', 'expiresAt', 'serialNumber']
      },
      QuarantinedDevice: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          agentId: { type: 'string' },
          hostname: { type: 'string' },
          osType: { type: 'string', enum: ['windows', 'macos', 'linux'] },
          quarantinedAt: { type: 'string', format: 'date-time' },
          quarantinedReason: { type: 'string' }
        }
      },
      MtlsSettings: {
        type: 'object',
        properties: {
          certLifetimeDays: { type: 'integer', minimum: 1, maximum: 365, description: 'Certificate lifetime in days' },
          expiredCertPolicy: { type: 'string', enum: ['auto_reissue', 'quarantine'], description: 'Policy when a certificate expires' }
        },
        required: ['certLifetimeDays', 'expiredCertPolicy']
      },

      // API Key schemas
      ApiKey: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          prefix: { type: 'string', description: 'First 8 characters of the key for identification' },
          scopes: { type: 'array', items: { type: 'string' } },
          lastUsedAt: { type: 'string', format: 'date-time', nullable: true },
          expiresAt: { type: 'string', format: 'date-time', nullable: true },
          createdAt: { type: 'string', format: 'date-time' }
        }
      },

      // Audit schemas
      AuditLog: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          timestamp: { type: 'string', format: 'date-time' },
          actorType: { type: 'string', enum: [...ACTOR_TYPES] },
          actorId: { type: 'string', format: 'uuid' },
          actorEmail: { type: 'string' },
          action: { type: 'string' },
          resourceType: { type: 'string' },
          resourceId: { type: 'string', format: 'uuid' },
          resourceName: { type: 'string' },
          details: { type: 'object' },
          ipAddress: { type: 'string' },
          userAgent: { type: 'string' },
          result: { type: 'string', enum: [...AUDIT_RESULTS] },
          correction: {
            type: 'object',
            nullable: true,
            description: 'On an entry whose request did not save its changes: the later entry that says so. Null on every other entry.',
            required: ['id', 'outcome', 'part'],
            properties: {
              id: { type: 'string', format: 'uuid', description: 'The correcting entry' },
              outcome: { type: 'string', enum: ['not_saved', 'unknown'] },
              part: { type: 'string', enum: ['request', 'savepoint'], description: 'Whether the whole request or a part of it is meant' }
            }
          },
          corrects: {
            type: 'object',
            nullable: true,
            description: 'On a correcting entry (action audit.entry.corrected): the entry it corrects. Null on every other entry.',
            required: ['id', 'action', 'outcome'],
            properties: {
              id: { type: 'string', format: 'uuid', description: 'The corrected entry' },
              action: { type: 'string' },
              outcome: { type: 'string', enum: ['not_saved', 'unknown'] }
            }
          },
          errorMessage: { type: 'string', description: 'Sent on a correcting entry only: the full sentence' }
        }
      }
    },
    parameters: {
      pageParam: {
        name: 'page',
        in: 'query',
        schema: { type: 'integer', default: 1 },
        description: 'Page number for pagination'
      },
      limitParam: {
        name: 'limit',
        in: 'query',
        schema: { type: 'integer', default: 50, maximum: 100 },
        description: 'Number of items per page'
      },
      orgIdParam: {
        name: 'orgId',
        in: 'query',
        schema: { type: 'string', format: 'uuid' },
        description: 'Filter by organization ID'
      },
      partnerIdParam: {
        name: 'partnerId',
        in: 'query',
        schema: { type: 'string', format: 'uuid' },
        description: 'Filter by partner ID (system scope only)'
      },
      idParam: {
        name: 'id',
        in: 'path',
        required: true,
        schema: { type: 'string', format: 'uuid' },
        description: 'Resource ID'
      }
    },
    responses: {
      NotFound: {
        description: 'Resource not found',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' }
          }
        }
      },
      Unauthorized: {
        description: 'Authentication required',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' }
          }
        }
      },
      Forbidden: {
        description: 'Access denied',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' }
          }
        }
      },
      BadRequest: {
        description: 'Invalid request',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' }
          }
        }
      },
      TooManyRequests: {
        description: 'Rate limit exceeded',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                error: { type: 'string' },
                retryAfter: { type: 'integer' }
              }
            }
          }
        }
      },
      ServerError: {
        description: 'Internal server error',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' }
          }
        }
      },
      ServiceUnavailable: {
        description: 'Service temporarily unavailable (e.g., Redis down)',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' }
          }
        }
      }
    }
  },
  // Global security is JWT-only: organization API keys (apiKeyAuth) authenticate only the
  // three surfaces named in the scheme description, so advertising apiKeyAuth globally
  // would be wrong for every documented path. Paths that accept a brz_ key declare it
  // in their own per-operation `security` array.
  security: [
    { bearerAuth: [] }
  ],
  paths: {
    // ============================================
    // AUTH ENDPOINTS
    // ============================================
    '/auth/register': {
      post: {
        operationId: 'registerUser',
        tags: ['Auth'],
        summary: 'Register a new user',
        description: 'Create a new user account. Rate limited to 5 requests per hour per IP.',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/RegisterRequest' }
            }
          }
        },
        responses: {
          '200': {
            description: 'Registration successful',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/LoginResponse' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '429': { $ref: '#/components/responses/TooManyRequests' }
        }
      }
    },
    '/auth/login': {
      post: {
        operationId: 'login',
        tags: ['Auth'],
        summary: 'Login',
        description: 'Authenticate with email and password. Returns JWT tokens or MFA challenge. If MFA is enabled, returns a tempToken that must be used with /auth/mfa/verify.',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/LoginRequest' }
            }
          }
        },
        responses: {
          '200': {
            description: 'Login successful',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/LoginResponse' }
              }
            }
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '429': { $ref: '#/components/responses/TooManyRequests' }
        }
      }
    },
    '/auth/logout': {
      post: {
        operationId: 'logout',
        tags: ['Auth'],
        summary: 'Logout',
        description: 'Invalidate the current session and revoke all tokens. Clears the refresh token cookie. With `trigger` `user_request` the direct remote desktops of the user end too; without it, or with `inactivity`, they go on.',
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  trigger: { type: 'string', enum: ['user_request', 'inactivity'], description: 'Who started the sign-out.' }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Logout successful',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          }
        }
      }
    },
    '/auth/native/logout': {
      post: {
        operationId: 'nativeLogout',
        tags: ['Auth'],
        summary: 'Sign out the mobile app',
        description: 'End the mobile session identified by the x-breeze-native-auth-binding header, end older sessions of the same user on the same phone, and stop push notifications to that phone unless a newer session is signed in there. Sessions of the same user elsewhere stay signed in.',
        security: [],
        parameters: [
          {
            name: 'x-breeze-native-auth-binding',
            in: 'header',
            required: true,
            description: 'The signed binding of this phone, from the response header of the same name that the sign-in request returned. It is the only credential of this request.',
            schema: { type: 'string' }
          }
        ],
        responses: {
          '200': {
            description: 'Session ended',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Success' } } }
          },
          '401': { description: 'The binding is missing or not valid' },
          '403': { description: 'The request came from a browser' }
        }
      }
    },
    '/auth/refresh': {
      post: {
        operationId: 'refreshTokens',
        tags: ['Auth'],
        summary: 'Refresh tokens',
        description: 'Issue a new access token using the refresh cookie. Requires the x-breeze-csrf header for CSRF protection. The old refresh token is rotated.',
        security: [],
        responses: {
          '200': {
            description: 'Tokens refreshed',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    tokens: { $ref: '#/components/schemas/Tokens' }
                  }
                }
              }
            }
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'CSRF validation failed' },
          '503': {
            description: 'Service temporarily unavailable. Retry with the same session cookie.',
            headers: {
              'Retry-After': {
                description: 'Seconds to wait before retrying when the session store is unavailable.',
                schema: { type: 'integer', example: 1 }
              }
            }
          }
        }
      }
    },
    '/auth/mfa/setup': {
      post: {
        operationId: 'setupMfa',
        tags: ['Auth'],
        summary: 'Setup MFA',
        description: 'Initialize TOTP MFA setup. Returns a secret, QR code, and recovery codes. Must be confirmed with /auth/mfa/verify or /auth/mfa/enable.',
        responses: {
          '200': {
            description: 'MFA setup initiated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/MfaSetupResponse' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' }
        }
      }
    },
    '/auth/mfa/verify': {
      post: {
        operationId: 'verifyMfa',
        tags: ['Auth'],
        summary: 'Verify MFA code',
        description: 'Verify MFA code during login (with tempToken) or to complete MFA setup (with Bearer token). Supports both TOTP and SMS methods.',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  code: { type: 'string', minLength: 6, maxLength: 6 },
                  tempToken: { type: 'string', description: 'Required for login MFA verification' }
                },
                required: ['code']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'MFA verified',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/LoginResponse' }
              }
            }
          },
          // #4470: a rejected proof (wrong code) is 400 with a stable `code`
          // (`mfa_code_invalid`); 401 is reserved for a dead credential —
          // an invalid/expired tempToken or bearer.
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '429': { $ref: '#/components/responses/TooManyRequests' }
        }
      }
    },
    '/auth/mfa/disable': {
      post: {
        operationId: 'disableMfa',
        tags: ['Auth'],
        summary: 'Disable MFA',
        description: 'Disable MFA for the current user. Requires a valid MFA code (TOTP or SMS) plus the current password. May be blocked by organization policy requiring MFA. Disabling advances the user\'s MFA epoch and revokes every refresh token family, so all OTHER sessions are signed out; the calling session is replaced in the same response (new refresh/CSRF cookies plus `tokens.accessToken`) and must adopt it.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  code: { type: 'string', minLength: 6, maxLength: 6 },
                  currentPassword: { type: 'string', description: 'The account password, re-verified so a stolen access token alone cannot strip the second factor.' }
                },
                required: ['code', 'currentPassword']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'MFA disabled and the calling session replaced',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    message: { type: 'string' },
                    tokens: {
                      type: 'object',
                      description: 'Replacement session for the caller. Install it before the next request — the previous access token is invalid from this point. Withheld on the rare post-commit install failure, in which case the client must re-authenticate.',
                      properties: {
                        accessToken: { type: 'string' },
                        expiresInSeconds: { type: 'integer' }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'Organization or partner policy still requires MFA for this user.' },
          '409': { description: 'Another authentication issuance is in flight, or MFA was disabled concurrently. No factor was removed. Also returned with `code: "factor_removal_required"` while the account has active passkeys: remove the passkeys first, or remove the authenticator app on its own with POST /auth/mfa/totp/remove.' },
          '428': { description: 'The client auth binding must be rotated before a session can be issued. Retry after re-bootstrapping the binding.' }
        }
      }
    },
    '/auth/mfa/totp/remove': {
      post: {
        operationId: 'removeTotpFactor',
        tags: ['Auth'],
        summary: 'Remove the authenticator app',
        description: 'Remove the caller\'s authenticator app without switching MFA off, leaving the passkeys as the MFA method. Requires an MFA-assured session, a re-verified password (or `ssoReauthGrantId` for a passwordless account) and a single-use existing-factor step-up grant minted by POST /auth/mfa/step-up for operation `remove_totp` (SMS cannot mint it). When the authenticator app is the only factor, use POST /auth/mfa/disable instead.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  currentPassword: { type: 'string', description: 'The account password. Omit for a passwordless account and send ssoReauthGrantId instead.' },
                  ssoReauthGrantId: { type: 'string', format: 'uuid', description: 'Single-use SSO re-authentication grant for an account without a password.' },
                  stepUpGrantId: { type: 'string', description: 'Step-up grant id from POST /auth/mfa/step-up (operation remove_totp).' }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Authenticator app removed; the account now uses its passkeys',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    mfaMethod: { type: 'string', enum: ['passkey'] },
                    tokens: {
                      type: 'object',
                      description: 'Replacement session for the caller when one was issued. Install it before the next request.',
                      properties: {
                        accessToken: { type: 'string' },
                        expiresInSeconds: { type: 'integer' }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { description: 'Invalid request. `code: "totp_not_enrolled"` when there is no authenticator app to remove, or `code: "use_mfa_disable"` when it is the only factor.' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'The session is not MFA-assured, `code: "last_mfa_factor_required"`, or `error: "existing_factor_step_up_required"` when the step-up grant is missing or invalid.' },
          '409': { description: 'Factor state changed concurrently (`code: "factor_state_changed"`). The step-up grant was spent (`stepUpGrantConsumed: true`); mint a new one and retry.' }
        }
      }
    },
    '/auth/forgot-password': {
      post: {
        operationId: 'forgotPassword',
        tags: ['Auth'],
        summary: 'Request password reset',
        description: 'Send password reset email. Always returns success to prevent email enumeration. Rate limited per IP.',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  email: { type: 'string', format: 'email' }
                },
                required: ['email']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Password reset request processed',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          }
        }
      }
    },
    '/auth/reset-password': {
      post: {
        operationId: 'resetPassword',
        tags: ['Auth'],
        summary: 'Reset password',
        description: 'Reset password using the token from email. Invalidates all existing sessions and tokens.',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  token: { type: 'string' },
                  password: { type: 'string', minLength: 8 }
                },
                required: ['token', 'password']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Password reset successful',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' }
        }
      }
    },
    '/auth/me': {
      get: {
        operationId: 'getCurrentUser',
        tags: ['Auth'],
        summary: 'Get current user',
        description: 'Get the currently authenticated user profile including MFA status and phone verification.',
        responses: {
          '200': {
            description: 'Current user profile',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    user: { $ref: '#/components/schemas/User' }
                  }
                }
              }
            }
          },
          '401': { $ref: '#/components/responses/Unauthorized' }
        }
      }
    },
    '/auth/register-partner': {
      post: {
        operationId: 'registerPartner',
        tags: ['Auth'],
        summary: 'Register a new partner (MSP)',
        description:
          'Self-service MSP/company signup (email-first, SR2-21). This endpoint creates NOTHING: it parks a pending registration and sends a confirmation email. The partner, admin role, user, and auto-login session are created only when the confirmation link is opened (POST /auth/verify-email). The response is a uniform { success, message } — identical whether or not the address already has an account (anti-enumeration). Rate limited to 3 per hour per IP.',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  companyName: { type: 'string', minLength: 2, maxLength: 255 },
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  name: { type: 'string', minLength: 1, maxLength: 255 },
                  acceptTerms: { type: 'boolean', description: 'Must be true' }
                },
                required: ['companyName', 'email', 'password', 'name', 'acceptTerms']
              }
            }
          }
        },
        responses: {
          '200': {
            description:
              'Confirmation email dispatched (or would have been). Uniform body — no account is created here and no session is returned; the same response is sent whether or not the address already exists.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', enum: [true] },
                    message: { type: 'string' }
                  },
                  required: ['success', 'message']
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '429': { $ref: '#/components/responses/TooManyRequests' }
        }
      }
    },
    '/auth/change-password': {
      post: {
        operationId: 'changePassword',
        tags: ['Auth'],
        summary: 'Change password',
        description: 'Change the current user password. Requires current password verification. Invalidates all existing sessions.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  currentPassword: { type: 'string', minLength: 1 },
                  newPassword: { type: 'string', minLength: 8 }
                },
                required: ['currentPassword', 'newPassword']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Password changed successfully',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          // #4660 (extends #4470): a rejected `currentPassword` is 400 with a
          // stable `code` (`invalid_credentials`), alongside the pre-existing
          // 400s for a passwordless account and a too-weak new password. 401
          // is reserved for a dead bearer.
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          // #4746: current-password guesses are metered per user (5 / 5 min),
          // the same shared step-up limiter the MFA factor routes use.
          '429': { $ref: '#/components/responses/TooManyRequests' }
        }
      }
    },
    '/auth/mfa/enable': {
      post: {
        operationId: 'enableMfa',
        tags: ['Auth'],
        summary: 'Enable MFA (confirm setup)',
        description: 'Confirm TOTP MFA setup by providing the 6-digit code from the authenticator app. Requires a prior call to /auth/mfa/setup. When the account has a primary passkey and no authenticator app yet, this adds the authenticator app as a backup instead: the response carries `backup: true` and no recovery codes.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  code: { type: 'string', minLength: 6, maxLength: 6 }
                },
                required: ['code']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'MFA enabled',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    recoveryCodes: { type: 'array', items: { type: 'string' }, description: 'Present on initial enrollment only; absent when the authenticator app was added as a backup beside a passkey.' },
                    backup: { type: 'boolean', description: 'True when the authenticator app was added as a backup beside a primary passkey.' },
                    message: { type: 'string' },
                    tokens: {
                      type: 'object',
                      description: 'Replacement session for the caller when one was issued.',
                      properties: {
                        accessToken: { type: 'string' },
                        expiresInSeconds: { type: 'integer' }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '409': { description: 'Factor state changed concurrently (`code: "factor_state_changed"`); the write lost a race. `stepUpGrantConsumed` says whether the step-up grant was spent.' }
        }
      }
    },
    '/auth/mfa/sms/enable': {
      post: {
        operationId: 'enableSmsMfa',
        tags: ['Auth'],
        summary: 'Enable SMS MFA',
        description: 'Enable SMS-based MFA. Requires a verified phone number. May be blocked by organization policy.',
        responses: {
          '200': {
            description: 'SMS MFA enabled',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    recoveryCodes: { type: 'array', items: { type: 'string' } },
                    message: { type: 'string' }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '403': { $ref: '#/components/responses/Forbidden' }
        }
      }
    },
    '/auth/mfa/sms/send': {
      post: {
        operationId: 'sendSmsMfaCode',
        tags: ['Auth'],
        summary: 'Send SMS MFA code during login',
        description: 'Send an SMS verification code during the MFA login flow. Requires a valid tempToken from the login response.',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  tempToken: { type: 'string' }
                },
                required: ['tempToken']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'SMS code sent',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          // #4470: a rejected proof (wrong code) is 400 with a stable `code`
          // (`mfa_code_invalid`); 401 is reserved for a dead credential —
          // an invalid/expired tempToken or bearer.
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '429': { $ref: '#/components/responses/TooManyRequests' }
        }
      }
    },
    '/auth/mfa/recovery-codes': {
      post: {
        operationId: 'regenerateRecoveryCodes',
        tags: ['Auth'],
        summary: 'Regenerate MFA recovery codes',
        description: 'Generate new recovery codes for the authenticated user. MFA must be enabled. Previous codes are invalidated. Rotation advances the user\'s MFA epoch and revokes every refresh token family, so all OTHER sessions are signed out; the calling session is replaced in the same response (new refresh/CSRF cookies plus `tokens.accessToken`) and must adopt it.',
        responses: {
          '200': {
            description: 'Recovery codes generated and the calling session replaced',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    recoveryCodes: { type: 'array', items: { type: 'string' } },
                    message: { type: 'string' },
                    tokens: {
                      type: 'object',
                      description: 'Replacement session for the caller. Install it before the next request — the previous access token is invalid from this point.',
                      properties: {
                        accessToken: { type: 'string' },
                        expiresInSeconds: { type: 'integer' }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '409': { description: 'Another authentication issuance is in flight, or MFA was disabled concurrently. No codes were rotated.' },
          '428': { description: 'The client auth binding must be rotated before a session can be issued. Retry after re-bootstrapping the binding.' }
        }
      }
    },
    '/auth/phone/verify': {
      post: {
        operationId: 'sendPhoneVerification',
        tags: ['Auth'],
        summary: 'Send phone verification code',
        description: 'Send a verification code to a phone number for SMS MFA setup. Requires authentication.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  phoneNumber: { type: 'string', description: 'E.164 format (e.g. +14155551234)' }
                },
                required: ['phoneNumber']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Verification code sent',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '429': { $ref: '#/components/responses/TooManyRequests' }
        }
      }
    },
    '/auth/phone/confirm': {
      post: {
        operationId: 'confirmPhoneVerification',
        tags: ['Auth'],
        summary: 'Confirm phone verification',
        description: 'Confirm a phone number by providing the verification code sent via SMS.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  phoneNumber: { type: 'string', description: 'E.164 format' },
                  code: { type: 'string', minLength: 6, maxLength: 6 }
                },
                required: ['phoneNumber', 'code']
              }
            }
          }
        },
        responses: {
          '200': {
            description:
              'Phone number verified. When the number REPLACED the one behind an already-active SMS factor, '
              + 'every session (including the caller\'s) is revoked and `sessionReplaced` is true; `tokens` then '
              + 'carries the replacement session the client must adopt, and is withheld only if the server could '
              + 'not install it — in which case the client must re-authenticate.',
            content: {
              'application/json': {
                schema: {
                  allOf: [
                    { $ref: '#/components/schemas/Success' },
                    {
                      type: 'object',
                      properties: {
                        sessionReplaced: { type: 'boolean' },
                        tokens: { $ref: '#/components/schemas/Tokens' }
                      }
                    }
                  ]
                }
              }
            }
          },
          // #4470: a rejected proof (wrong code) is 400 with a stable `code`
          // (`mfa_code_invalid`); 401 is reserved for a dead credential —
          // an invalid/expired tempToken or bearer.
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          // #5198: from the shared auth-issuance admission path on the
          // factor-replacement branch — another issuance is in flight or the
          // factor set changed concurrently (409), or the client auth binding
          // must be rotated first (428). Nothing was written in either case.
          '409': { description: 'Authentication issuance unavailable — nothing was written' },
          '428': { description: 'Client auth binding must be rotated before this write' },
          '429': { $ref: '#/components/responses/TooManyRequests' }
        }
      }
    },

    // ============================================
    // USER ENDPOINTS
    // ============================================
    '/users': {
      get: {
        operationId: 'listUsers',
        tags: ['Users'],
        summary: 'List users',
        description: 'Get all users in the current scope (partner or organization). Partner scope requires full organization access.',
        responses: {
          '200': {
            description: 'List of users',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/User' } }
                  }
                }
              }
            }
          },
          '403': { $ref: '#/components/responses/Forbidden' }
        }
      }
    },
    '/users/me': {
      get: {
        operationId: 'getUserProfile',
        tags: ['Users'],
        summary: 'Get current user',
        description: 'Get the currently authenticated user profile',
        responses: {
          '200': {
            description: 'Current user profile',
            content: {
              'application/json': {
                schema: {
                  allOf: [
                    { $ref: '#/components/schemas/User' },
                    {
                      type: 'object',
                      required: ['siteRestricted'],
                      properties: {
                        siteRestricted: {
                          type: 'boolean',
                          description: 'Whether this person is limited to a set of sites'
                        },
                        serviceManagementMode: {
                          type: 'string',
                          enum: ['native', 'external', 'off'],
                          description: "The Service Management mode of this person's partner. Absent for a session without a partner"
                        }
                      }
                    }
                  ]
                }
              }
            }
          },
          '401': { $ref: '#/components/responses/Unauthorized' }
        }
      },
      patch: {
        operationId: 'updateUserProfile',
        tags: ['Users'],
        summary: 'Update current user',
        description: 'Update the current user profile (name, avatar)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string', minLength: 1, maxLength: 255 },
                  avatarUrl: { type: 'string', nullable: true }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Updated user profile',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/User' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' }
        }
      }
    },
    '/users/{id}': {
      get: {
        operationId: 'getUser',
        tags: ['Users'],
        summary: 'Get user',
        description: 'Get a specific user by ID',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'User details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/User' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      },
      patch: {
        operationId: 'updateUser',
        tags: ['Users'],
        summary: 'Update user',
        description: 'Update user name or status',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string', minLength: 1, maxLength: 255 },
                  status: { type: 'string', enum: ['active', 'invited', 'disabled'] }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'User updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/User' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      },
      delete: {
        operationId: 'removeUser',
        tags: ['Users'],
        summary: 'Remove user',
        description: 'Remove user from the current scope',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'User removed',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/users/invite': {
      post: {
        operationId: 'inviteUser',
        tags: ['Users'],
        summary: 'Invite user',
        description: 'Invite a new user to the partner or organization. Sends an invitation email.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/InviteUserRequest' }
            }
          }
        },
        responses: {
          '201': {
            description: 'User invited',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/User' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '409': {
            description: 'User already exists',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Error' }
              }
            }
          }
        }
      }
    },
    '/users/resend-invite': {
      post: {
        operationId: 'resendInvite',
        tags: ['Users'],
        summary: 'Resend invitation',
        description: 'Resend the invitation email to a pending user',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  userId: { type: 'string', format: 'uuid' }
                },
                required: ['userId']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Invitation resent',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/users/roles': {
      get: {
        operationId: 'listRoles',
        tags: ['Users'],
        summary: 'List roles',
        description: 'Get available roles for the current scope (partner or organization)',
        responses: {
          '200': {
            description: 'List of roles',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Role' } }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/users/{id}/role': {
      post: {
        operationId: 'assignRole',
        tags: ['Users'],
        summary: 'Assign role',
        description: 'Assign a role to a user within the current scope',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  roleId: { type: 'string', format: 'uuid' }
                },
                required: ['roleId']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Role assigned',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/users/{id}/org-access': {
      post: {
        operationId: 'updateUserOrgAccess',
        tags: ['Users'],
        summary: 'Change organization access',
        description: 'Replace a partner user\'s organization access (all, selected organizations, or none). Partner scope only; requires users:invite, the same permission as the invite that first sets it.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  orgAccess: { type: 'string', enum: ['all', 'selected', 'none'] },
                  orgIds: {
                    type: 'array',
                    items: { type: 'string', format: 'uuid' },
                    description: 'Required (non-empty) when orgAccess is selected; rejected otherwise'
                  }
                },
                required: ['orgAccess'],
                additionalProperties: false
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Organization access updated (changed=false when the request matched the current access)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    changed: { type: 'boolean' },
                    orgAccess: { type: 'string', enum: ['all', 'selected', 'none'] },
                    orgIds: { type: 'array', items: { type: 'string', format: 'uuid' }, nullable: true }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },

    // ============================================
    // ORGANIZATION ENDPOINTS
    // ============================================
    '/orgs/partners': {
      get: {
        operationId: 'listPartners',
        tags: ['Organizations'],
        summary: 'List partners',
        description: 'List all partners (system scope only)',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' }
        ],
        responses: {
          '200': {
            description: 'List of partners',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Partner' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createPartner',
        tags: ['Organizations'],
        summary: 'Create partner',
        description: 'Create a new partner (system scope only)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string', minLength: 1 },
                  slug: { type: 'string', minLength: 1, maxLength: 100 },
                  type: { type: 'string', enum: ['msp', 'enterprise', 'internal'] },
                  plan: { type: 'string', enum: ['free', 'starter', 'community', 'pro', 'enterprise', 'unlimited'] },
                  maxOrganizations: { type: 'integer', nullable: true },
                  maxDevices: { type: 'integer', nullable: true },
                  billingEmail: { type: 'string', format: 'email' }
                },
                required: ['name', 'slug']
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Partner created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Partner' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' }
        }
      }
    },
    '/orgs/partners/{id}': {
      get: {
        operationId: 'getPartner',
        tags: ['Organizations'],
        summary: 'Get partner',
        description: 'Get partner details (system scope only)',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Partner details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Partner' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      },
      patch: {
        operationId: 'updatePartner',
        tags: ['Organizations'],
        summary: 'Update partner',
        description: 'Update partner details (system scope only)',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Partner updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Partner' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      },
      delete: {
        operationId: 'deletePartner',
        tags: ['Organizations'],
        summary: 'Delete partner',
        description: 'Soft delete a partner (system scope only)',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Partner deleted',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/orgs/organizations': {
      get: {
        operationId: 'listOrganizations',
        tags: ['Organizations'],
        summary: 'List organizations',
        description: 'List organizations under the current partner (system scope can optionally filter by partnerId)',
        parameters: [
          { $ref: '#/components/parameters/partnerIdParam' },
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' }
        ],
        responses: {
          '200': {
            description: 'List of organizations',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Organization' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createOrganization',
        tags: ['Organizations'],
        summary: 'Create organization',
        description: 'Create a new organization under the current partner (system scope requires partnerId)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  partnerId: { type: 'string', format: 'uuid' },
                  name: { type: 'string', minLength: 1 },
                  slug: { type: 'string', minLength: 1, maxLength: 100 },
                  type: { type: 'string', enum: ['customer', 'internal'] },
                  status: { type: 'string', enum: ['active', 'suspended', 'trial', 'churned', 'offboarding'] },
                  maxDevices: { type: 'integer', nullable: true },
                  contractStart: { type: 'string', format: 'date-time', nullable: true },
                  contractEnd: { type: 'string', format: 'date-time', nullable: true }
                },
                required: ['name', 'slug']
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Organization created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Organization' }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' }
        }
      }
    },
    '/orgs/organizations/{id}': {
      get: {
        operationId: 'getOrganization',
        tags: ['Organizations'],
        summary: 'Get organization',
        description: 'Get organization details',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Organization details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Organization' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      },
      patch: {
        operationId: 'updateOrganization',
        tags: ['Organizations'],
        summary: 'Update organization',
        description: 'Update organization details',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Organization updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Organization' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      },
      delete: {
        operationId: 'deleteOrganization',
        tags: ['Organizations'],
        summary: 'Delete organization',
        description: 'Soft delete an organization',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Organization deleted',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/orgs/sites': {
      get: {
        operationId: 'listSites',
        tags: ['Organizations'],
        summary: 'List sites',
        description: 'List sites for an organization',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { name: 'orgId', in: 'query', required: true, schema: { type: 'string', format: 'uuid' } },
          {
            name: 'includeEnrollmentDefaults',
            in: 'query',
            required: false,
            description:
              "Set to '1' to also resolve the org's enrollment link defaults into the response. Off by default: it costs an extra settings read that holds a second pooled connection.",
            schema: { type: 'string', enum: ['1', 'true'] }
          }
        ],
        responses: {
          '200': {
            description: 'List of sites',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Site' } },
                    pagination: { $ref: '#/components/schemas/Pagination' },
                    enrollmentDefaults: {
                      type: 'object',
                      description:
                        "The org's resolved enrollment link defaults. Present only when includeEnrollmentDefaults is set AND a single org is in scope. Rides along on this response so the Add Device modal can seed its pickers without a second round trip; omitted if the settings read fails.",
                      properties: {
                        ttlMinutes: { type: 'integer' },
                        deviceCount: { type: 'integer' },
                        maxTtlMinutes: { type: 'integer' }
                      },
                      required: ['ttlMinutes', 'deviceCount', 'maxTtlMinutes']
                    }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createSite',
        tags: ['Organizations'],
        summary: 'Create site',
        description: 'Create a new site within an organization',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  orgId: { type: 'string', format: 'uuid' },
                  name: { type: 'string', minLength: 1 },
                  timezone: { type: 'string', default: 'UTC' },
                  address: { type: 'object' },
                  contact: { type: 'object' }
                },
                required: ['orgId', 'name']
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Site created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Site' }
              }
            }
          }
        }
      }
    },
    '/orgs/sites/{id}': {
      get: {
        operationId: 'getSite',
        tags: ['Organizations'],
        summary: 'Get site',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Site details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Site' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      },
      patch: {
        operationId: 'updateSite',
        tags: ['Organizations'],
        summary: 'Update site',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Site updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Site' }
              }
            }
          }
        }
      },
      delete: {
        operationId: 'deleteSite',
        tags: ['Organizations'],
        summary: 'Delete site',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Site deleted',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          }
        }
      }
    },

    '/orgs/sites/{id}/applied-policies': {
      get: {
        operationId: 'listSiteAppliedPolicies',
        tags: ['Organizations'],
        summary: 'List the configuration policies that reach a site from above',
        description: 'Active configuration policies assigned to the partner, the site\'s organization or a device group, each with the number of the site\'s devices it covers. A device group\'s policy is listed only when it covers at least one device at the site. Requires sites:read and devices:read.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'The policies, partner first, then organization, then device group',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['siteId', 'deviceCount', 'rows'],
                  properties: {
                    siteId: { type: 'string', format: 'uuid' },
                    deviceCount: { type: 'integer', description: 'Devices at the site' },
                    rows: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['assignmentId', 'policy', 'level', 'group', 'roleFilter', 'osFilter', 'matchingDevices', 'features'],
                        properties: {
                          assignmentId: { type: 'string', format: 'uuid' },
                          policy: {
                            type: 'object',
                            required: ['id', 'name'],
                            properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' } }
                          },
                          level: { type: 'string', enum: ['partner', 'organization', 'device_group'] },
                          group: {
                            type: 'object',
                            nullable: true,
                            required: ['id', 'name'],
                            properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' } }
                          },
                          roleFilter: { type: 'array', nullable: true, items: { type: 'string' } },
                          osFilter: { type: 'array', nullable: true, items: { type: 'string' } },
                          matchingDevices: { type: 'integer' },
                          features: { type: 'array', items: { type: 'string' } }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '503': { description: 'Counting the devices took too long; try again' }
        }
      }
    },

    // ============================================
    // DEVICE ENDPOINTS
    // ============================================
    '/devices': {
      get: {
        operationId: 'listDevices',
        tags: ['Devices'],
        summary: 'List devices',
        description: 'Get paginated list of devices with optional filters',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { $ref: '#/components/parameters/orgIdParam' },
          { name: 'siteId', in: 'query', schema: { type: 'string', format: 'uuid' } },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['online', 'offline', 'maintenance', 'decommissioned'] } },
          { name: 'osType', in: 'query', schema: { type: 'string', enum: ['windows', 'macos', 'linux'] } },
          { name: 'search', in: 'query', schema: { type: 'string' }, description: 'Search by hostname' }
        ],
        responses: {
          '200': {
            description: 'List of devices',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Device' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/devices/{id}': {
      get: {
        operationId: 'getDevice',
        tags: ['Devices'],
        summary: 'Get device details',
        description: 'Get comprehensive device information including hardware, network, and recent metrics',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Device details',
            content: {
              'application/json': {
                schema: {
                  allOf: [
                    { $ref: '#/components/schemas/Device' },
                    {
                      type: 'object',
                      properties: {
                        networkInterfaces: { type: 'array', items: { type: 'object' } },
                        recentMetrics: { type: 'array', items: { $ref: '#/components/schemas/DeviceMetrics' } },
                        groups: {
                          type: 'array',
                          description: 'The device\'s stored group memberships only. For each group\'s effect on the device (whether its jobs run on it, and its admission state) use GET /devices/{id}/groups.',
                          items: {
                            type: 'object',
                            properties: {
                              groupId: { type: 'string', format: 'uuid' },
                              groupName: { type: 'string' },
                              groupType: { type: 'string', enum: ['static', 'dynamic'] },
                              addedAt: { type: 'string', format: 'date-time' },
                              addedBy: { type: 'string', enum: ['manual', 'dynamic_rule', 'policy'], description: 'How the membership was added' }
                            }
                          }
                        }
                      }
                    }
                  ]
                }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      },
      patch: {
        operationId: 'updateDevice',
        tags: ['Devices'],
        summary: 'Update device',
        description: 'Update device display name, site, or tags',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  displayName: { type: 'string', minLength: 1, maxLength: 255 },
                  siteId: { type: 'string', format: 'uuid' },
                  tags: { type: 'array', items: { type: 'string' } }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Device updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Device' }
              }
            }
          }
        }
      },
      delete: {
        operationId: 'decommissionDevice',
        tags: ['Devices'],
        summary: 'Decommission device',
        description: 'Mark device as decommissioned (soft delete)',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Device decommissioned',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          }
        }
      }
    },
    '/devices/{id}/groups': {
      get: {
        operationId: 'getDeviceGroupStandings',
        tags: ['Devices'],
        summary: 'List the device groups a device is in',
        description: 'Each device group the caller may see that applies to the device, whether jobs aimed at the group run on the device and, for a reviewed group, the device\'s admission state in the group\'s review list. A device a person admitted is listed also when the group\'s rule no longer matches it; a dismissed device is listed while the group still holds it. A removed device has no groups. An organization user gets a partner-wide group by name, type and owner, with `jobs` and `admissionState` null. A caller limited to sites gets the groups of those sites. Requires devices:read.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'The groups, by name',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          name: { type: 'string' },
                          type: { type: 'string', enum: ['static', 'dynamic'] },
                          ownerScope: { type: 'string', enum: ['organization', 'partner'] },
                          jobs: { type: 'string', enum: ['run', 'not_admitted', 'refused'], nullable: true, description: 'Whether jobs aimed at the group run on this device. refused: the group cannot be a job target. Null: not told to this caller' },
                          admissionState: { type: 'string', enum: ['admitted', 'proposed', 'removal_proposed', 'dismissed', 'pinned_unmatched'], nullable: true, description: 'Null: the group is not reviewed, its rule ran into the time limit, or not told to this caller' }
                        }
                      }
                    },
                    siteLimited: { type: 'boolean', description: 'The caller is limited to some sites, so only groups of those sites are listed' }
                  }
                }
              }
            }
          },
          '403': { description: 'Permission denied, or the device is outside the caller\'s sites' },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/devices/{id}/force-reboot': {
      post: {
        operationId: 'forceRebootDevice',
        tags: ['Devices'],
        summary: 'Force reboot a device now (closes running apps)',
        description: 'Queue a `force_reboot` command: an immediate reboot that force-closes running applications, discarding unsaved work. On Windows the agent runs `shutdown /r /f /t 0`; on macOS and Linux it runs `shutdown -r +0`, where force changes nothing. Plain reboot is unchanged and stays on POST /devices/{id}/commands. This route is the only way to queue `force_reboot`. Requires devices:execute, an interactive user session (API keys, MCP grants and AI agents are refused), an MFA-assured session, and, while two-factor authentication is enabled on the deployment, a single-use step-up grant minted by POST /auth/mfa/step-up for operation `device_force_reboot` bound to { deviceId }. The device must be online now and run an agent that knows `force_reboot`. The command still waits behind in-flight work like any reboot, and expires if it is not claimed within the live-only window (15 minutes by default).',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  bitLockerChoice: { type: 'string', enum: ['policy', 'none'], description: 'Optional. `policy` (the default) follows the device\'s patch policy; `none` sends this one force reboot without suspending BitLocker. It needs no extra permission, and the step-up grant is still required. Any other value is refused with 400. Echoed at the top level of the response when sent, and recorded as `bitLockerChoice: "none"` in the `agent.command.force_reboot` audit entry.' },
                  stepUpGrant: { type: 'string', format: 'uuid', description: 'Step-up grant id from POST /auth/mfa/step-up (operation device_force_reboot, resource { deviceId }). Required when two-factor authentication is enabled.' },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Force reboot queued',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    deviceId: { type: 'string', format: 'uuid' },
                    type: { type: 'string', enum: ['force_reboot'] },
                    status: { type: 'string' },
                    createdAt: { type: 'string', format: 'date-time' },
                    delivery: { type: 'string', description: 'How the command was handed over (e.g. delivered, queued_live)' },
                    deliverBy: { type: 'string', format: 'date-time', nullable: true, description: 'The command expires if not claimed by this time' },
                    argv: { type: 'array', items: { type: 'string' }, description: 'The exact command the agent runs on this OS' },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid body, decommissioned device, or unsupported OS' },
          '403': { description: '`Interactive user session required` for machine principals; `MFA_REQUIRED` for a non-assured session; `STEP_UP_REQUIRED` when the step-up grant is missing, stale, bound to another device or already consumed; site access denied; or a partner trust denial' },
          '404': { description: 'Device not found' },
          '409': { description: '`DEVICE_OFFLINE` (the device is not online now; a force reboot is never queued for later), `AGENT_UPGRADE_REQUIRED` (the agent predates force_reboot; the body carries agentVersion and minAgentVersion), or the device is pending assignment' },
          '503': { description: 'Step-up binding could not be established (auth state or session id unavailable); retry' },
        },
      },
    },
    '/devices/{id}/cancel-restart': {
      post: {
        operationId: 'cancelDeviceRestart',
        tags: ['Devices'],
        summary: 'Cancel the restart booked on a device',
        description: 'Queue a `cancel_reboot` command: the agent drops the restart it has booked, with its reminders. Requires devices:execute and an MFA-assured session. The device must be online now. With nothing booked the command completes with `cancelled: false`. `rebootScheduledAt` on the device clears with its next heartbeat. Breeze can book another restart later, for example after the next patch run.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '201': {
            description: 'Cancel queued',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    deviceId: { type: 'string', format: 'uuid' },
                    type: { type: 'string', enum: ['cancel_reboot'] },
                    status: { type: 'string' },
                    createdAt: { type: 'string', format: 'date-time' },
                    delivery: { type: 'string' },
                    deliverBy: { type: 'string', format: 'date-time', nullable: true },
                  },
                },
              },
            },
          },
          '400': { description: 'Decommissioned device' },
          '403': { description: '`MFA_REQUIRED` for a non-assured session, site access denied, or a partner trust denial' },
          '404': { description: 'Device not found' },
          '409': { description: '`DEVICE_OFFLINE`: the device is not online now; or the device is pending assignment' },
        },
      },
    },
    '/devices/{id}/reinstall-candidates': {
      get: {
        operationId: 'getDeviceReinstallCandidates',
        tags: ['Devices'],
        summary: 'Reattach candidates of a newly enrolled device',
        description: 'For a SOURCE device (a new install), the older, silent device records it is probably a reinstall of, ranked by evidence (a proven TPM endorsement key the record also proved, then SMBIOS system UUID, then serial + manufacturer, then hostname within the same org), each with the side-by-side comparison fields and the values a `device_reattach` step-up binds. Every identifier is reported by the device itself and is not verified. Candidates are listed only to partner users, and only in organizations and sites they can reach; any other viewer learns only `reviewPending: true`. A parked source (in the holding area) is visible only to full partner admins; anyone else gets 404, as for a device that does not exist. Requires partner or organization scope and devices:read.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'The source, the candidates the caller may see, and whether a review is pending',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    source: { type: 'object', description: 'deviceId, parked, rebindSupported, keyParked (a deploy key parked the source, now or before it was assigned out: a technician\'s hint-only reattach of it needs a full partner admin), and the comparison fields (hostname, osType, osVersion, serialNumber, manufacturer, model, systemUuid, lastSeenAt, …)' },
                    candidates: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          deviceId: { type: 'string', format: 'uuid' },
                          orgId: { type: 'string', format: 'uuid' },
                          siteId: { type: 'string', format: 'uuid' },
                          evidence: { type: 'string', enum: ['tpm_ek', 'system_uuid', 'serial', 'hostname'] },
                          reason: { type: 'string', enum: ['tpm', 'hardware', 'hostname'] },
                          evidenceLevel: { type: 'string', enum: ['hint', 'tpm_continuity'], description: 'tpm_continuity: the new install proved the same TPM endorsement key this record proved (key continuity, not a check that the TPM is genuine hardware). Send it back as expectedEvidenceLevel' },
                          evidenceGap: { type: 'string', enum: ['source_no_key', 'source_key_changed', 'source_key_not_proven_by_install', 'target_no_key', 'target_key_changed', 'keys_differ', 'key_shared'], description: 'Present for hint only: why the key evidence falls short' },
                          flagged: { type: 'boolean', description: 'The candidate the source is flagged as a possible replacement of' },
                          osChanged: { type: 'boolean', description: 'The request needs acknowledgeOsChange' },
                          requiresRestore: { type: 'boolean', description: 'The record is removed; the request needs restoreDecommissioned' },
                          targetVersion: { type: 'string', description: 'Opaque version of the target\'s install; send it back with the reattach request and bind it in the device_reattach step-up' },
                        },
                      },
                    },
                    reviewPending: { type: 'boolean', description: 'A possible reinstall exists that this caller is not shown' },
                    openIntent: { type: 'object', nullable: true, description: 'The source\'s open reattach, when its target is in an org the caller reaches' },
                    evidenceNotice: { type: 'string', description: 'Wording shown beside a hint candidate' },
                    tpmEvidenceNotice: { type: 'string', description: 'Wording shown beside a tpm_continuity candidate' },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid device id' },
          '403': { description: 'Scope or permission denied' },
          '404': { description: 'Device not found, or not visible to the caller' },
        },
      },
    },
    '/devices/{id}/reattach': {
      post: {
        operationId: 'reattachReinstalledDevice',
        tags: ['Devices'],
        summary: 'Reattach a reinstalled machine to its existing device record',
        description: 'Requests the reattach of SOURCE device {id} (a new install) onto `targetDeviceId` (the older record of the same machine). The answer is the `requested` intent; the source agent then stages its own new credentials and confirms (the bounded rebind), after which the target record carries the new install and the source record is retired. Only partner users reattach: full partner admins anywhere in the partner; technicians limited to selected orgs when both orgs are theirs (a parked source needs a full partner admin). Requires partner scope, an interactive user session (API keys, MCP grants and AI agents are refused), devices:write + devices:delete, an MFA-assured session, and, while two-factor authentication is enabled, a single-use step-up grant minted by POST /auth/mfa/step-up for operation `device_reattach` bound to { sourceDeviceId, targetDeviceId, targetVersion, evidenceLevel, restoreDecommissioned }, with targetVersion and evidenceLevel as GET /devices/{id}/reinstall-candidates returned them (evidenceLevel is the body\'s expectedEvidenceLevel). The server computes the evidence level itself under the row locks and never records more than expectedEvidenceLevel: a pair that now has TPM evidence still proceeds as hint for a hint request. A device that does not exist, is in another partner or is outside the caller\'s reach is one 404. The grant is consumed only once every check has passed, so a refusal leaves it spendable. Audited in both organizations.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                required: ['targetDeviceId', 'targetVersion', 'possessionConfirmed'],
                properties: {
                  targetDeviceId: { type: 'string', format: 'uuid' },
                  targetVersion: { type: 'string', description: 'The candidate\'s targetVersion from GET /devices/{id}/reinstall-candidates' },
                  possessionConfirmed: { type: 'boolean', enum: [true], description: 'The operator confirmed out of band that the new install runs on the machine the record describes' },
                  confirmTargetName: { type: 'string', maxLength: 255, description: 'The target\'s hostname, typed. Required for hint evidence; compared trimmed and case-insensitively' },
                  expectedEvidenceLevel: { type: 'string', enum: ['hint', 'tpm_continuity'], default: 'hint', description: 'The candidate\'s evidenceLevel as GET /devices/{id}/reinstall-candidates returned it; bound by the step-up' },
                  restoreDecommissioned: { type: 'boolean', default: false, description: 'Required to reattach onto a removed record' },
                  acknowledgeOsChange: { type: 'boolean', default: false, description: 'Required when the two installs report different operating systems' },
                  stepUpGrant: { type: 'string', format: 'uuid', description: 'Step-up grant id (operation device_reattach). Required when two-factor authentication is enabled.' },
                },
              },
            },
          },
        },
        responses: {
          '202': {
            description: 'The reattach intent was created (state `requested`, expires in 60 minutes unless the source agent stages it)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    intent: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        state: { type: 'string', enum: ['requested'] },
                        sourceDeviceId: { type: 'string', format: 'uuid' },
                        targetDeviceId: { type: 'string', format: 'uuid' },
                        evidenceLevel: { type: 'string', enum: ['hint', 'tpm_continuity'] },
                        restoreDecommissioned: { type: 'boolean' },
                        requestedAt: { type: 'string', format: 'date-time' },
                        expiresAt: { type: 'string', format: 'date-time' },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid body; `same_device`; `confirm_target_name_required` / `confirm_target_name_mismatch` (the typed name does not match the target)' },
          '403': { description: 'Scope, interactive-session, permission or MFA gate; `STEP_UP_REQUIRED` (grant missing, stale, bound to another pair or install, or consumed); `not_partner_user`, `user_inactive`, `permission_denied`, `org_access_denied`, `full_admin_required` (a parked source needs a full partner admin)' },
          '404': { description: '`device_not_found`: the device does not exist, or is not one the caller may reach (the same answer)' },
          '409': { description: 'A refusal, each with a code: `target_changed` (the target re-enrolled since targetVersion was read), `target_alive`, `liveness_unknown`, `device_quarantined`, `device_suspended`, `target_ephemeral`, `target_retired` (the target was the source of a confirmed reattach), `target_decommissioned` (without restoreDecommissioned), `target_ineligible`, `source_decommissioned`, `source_ineligible`, `org_draining`, `os_changed` (without acknowledgeOsChange), `rebind_unsupported` (the source agent lacks the rebind protocol), `device_in_open_intent`, `partner_mismatch` (a device moved partner during the request), `evidence_changed` (expectedEvidenceLevel tpm_continuity, but the key evidence no longer holds; reload)' },
          '503': { description: 'Step-up binding could not be established (auth state or session id unavailable); retry' },
        },
      },
    },
    '/devices/{id}/tpm-baseline': {
      get: {
        operationId: 'getDeviceTpmBaseline',
        tags: ['Devices'],
        summary: 'TPM endorsement-key baseline of a device',
        description: 'Whether the device has proven a TPM endorsement key, when, and whether a different proven key is held for review (with the opaque version to review it by). No key hash is returned. The baseline is key continuity, not a check that the TPM is genuine hardware. Requires partner or organization scope, devices:read, and access to the device\'s organization and site.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'The key state',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    tpmAvailable: { type: 'boolean', nullable: true, description: 'What the hardware report says; null if never reported' },
                    attested: { type: 'boolean' },
                    attestedAt: { type: 'string', format: 'date-time', nullable: true, description: 'When the baseline key was last proven' },
                    mismatch: {
                      type: 'object',
                      nullable: true,
                      properties: {
                        heldAt: { type: 'string', format: 'date-time' },
                        version: { type: 'string', description: 'Send back to POST /devices/{id}/tpm-baseline/mismatch and bind it in the device_tpm_baseline_accept step-up' },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid device id' },
          '403': { description: 'Scope, permission or site denied' },
          '404': { description: 'Device not found' },
        },
      },
    },
    '/devices/{id}/tpm-baseline/mismatch': {
      post: {
        operationId: 'reviewDeviceTpmKeyMismatch',
        tags: ['Devices'],
        summary: 'Accept or dismiss a held TPM key change',
        description: '`accept` makes the held key the device\'s baseline (what every later reattach compares against); `dismiss` clears the hold and keeps the baseline. The reattach gates apply: partner scope, an interactive user session, devices:write + devices:delete, an MFA-assured session, and the reattach access rule on this device (technicians only in their organizations; a parked device needs a full partner admin). `accept` also needs, while two-factor authentication is enabled, a single-use step-up grant for operation `device_tpm_baseline_accept` bound to { deviceId, baselineVersion }. A device outside the caller\'s reach is a 404. Audited.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                required: ['action', 'version'],
                properties: {
                  action: { type: 'string', enum: ['accept', 'dismiss'] },
                  version: { type: 'string', description: 'mismatch.version from GET /devices/{id}/tpm-baseline' },
                  stepUpGrant: { type: 'string', format: 'uuid', description: 'Step-up grant id (operation device_tpm_baseline_accept), for accept when two-factor authentication is enabled' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Done', content: { 'application/json': { schema: { type: 'object', properties: { action: { type: 'string', enum: ['accept', 'dismiss'] } } } } } },
          '400': { description: 'Invalid body' },
          '403': { description: 'Scope, interactive-session, permission or MFA gate; `STEP_UP_REQUIRED`; `not_partner_user`, `user_inactive`, `permission_denied`, `org_access_denied`, `full_admin_required`' },
          '404': { description: '`device_not_found`: the device does not exist, or is not one the caller may reach' },
          '409': { description: '`mismatch_changed` (no hold, or not the one reviewed; reload), `reattach_in_progress` (the device is in an open reattach), `org_draining`, `partner_mismatch`' },
          '503': { description: 'Step-up binding could not be established; retry' },
        },
      },
    },
    '/devices/{id}/oem-updates/run': {
      post: {
        operationId: 'runDeviceVendorUpdates',
        tags: ['Devices'],
        summary: 'Run vendor updates on a device now',
        description: "Runs the device maker's own update tool (Dell Command Update today), which can install drivers and applications and flash BIOS and firmware. Requires devices:execute, an interactive user session (API keys, MCP grants and AI agents are refused) and an MFA-assured session. Every category whose gate is open is requested. `reboot` has no default: `when_finished` queues a `schedule_reboot` with the device's patch policy delay and prompt text if the run reports it needs one; `leave_to_me` queues no reboot and skips BIOS and firmware, which need a reboot Breeze controls. On a Dell every category needs one (the Dell tool restarts the device by itself when nobody is signed in), so `leave_to_me` on a Dell is refused with 409 `no_open_categories`. Closed by default: the deployment flag and the per-vendor gates must be open.",
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                required: ['reboot'],
                properties: {
                  reboot: { type: 'string', enum: ['when_finished', 'leave_to_me'] },
                },
              },
            },
          },
        },
        responses: {
          '202': {
            description: 'Run queued',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    commandId: { type: 'string', format: 'uuid' },
                    categories: { type: 'array', items: { type: 'string', enum: ['bios', 'firmware', 'driver', 'application'] }, description: 'What the run will do' },
                    skippedCategories: { type: 'array', items: { type: 'string', enum: ['bios', 'firmware', 'driver', 'application'] }, description: 'Open categories dropped because the reboot was left to the technician' },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid body' },
          '403': { description: '`Interactive user session required` for machine principals; `MFA_REQUIRED` for a non-assured session; missing devices:execute; site access denied; or a partner trust denial (`trust_denied`)' },
          '404': { description: 'Device not found, or no longer in the organization the request was made under' },
          '409': { description: 'Refused, nothing runs. `code` is one of `flag_off`, `lane_closed`, `kill_switch`, `agent_too_old` (the body carries minAgentVersion), `not_applicable`, `not_supported`, `ephemeral`, `parked`, `offline`, `run_in_flight`, `no_open_categories`, `decommissioned` or `cancelled_at_claim`' },
        },
      },
    },
    '/devices/{id}/oem-updates/status': {
      get: {
        operationId: 'getDeviceVendorUpdateStatus',
        tags: ['Devices'],
        summary: 'Vendor update state of a device',
        description: 'The display state, the lane a run would use (null when none could reach this device, including when the feature is off), the last run, and whether each category is open. Requires devices:read.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Vendor update state',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    displayState: { type: 'string', enum: ['up_to_date', 'overdue', 'failing', 'not_supported', 'not_managed', 'waiting_for_reboot', 'reboot_overdue'] },
                    lane: { type: 'string', enum: ['dell', 'surface', 'hp', 'lenovo'], nullable: true },
                    status: { type: 'object', nullable: true, additionalProperties: true, description: 'The last run; null when none has been recorded' },
                    gates: { type: 'object', additionalProperties: { type: 'string', enum: ['open', 'closed'] } },
                    notRunReason: { type: 'string', enum: ['restart_never', 'window_too_short', 'vendor_not_available'], nullable: true, description: 'Why a policy that reaches the device and turns this vendor on still sends it no scheduled run, whether or not its categories are open. `restart_never`: the policy never restarts, and every category it asks for needs a restart. `window_too_short`: no run of this vendor fits the window (Dell needs at least 3 hours). `vendor_not_available`: Breeze runs no category of this vendor yet. Null otherwise' },
                    policyName: { type: 'string', nullable: true, description: 'The name of the assigned policy that `notRunReason` is about. Null without a reason' },
                  },
                },
              },
            },
          },
          '403': { description: 'Missing devices:read or site access denied' },
          '404': { description: 'Device not found' },
        },
      },
    },
    '/oem-updates/fleet': {
      get: {
        operationId: 'getVendorUpdatesFleet',
        tags: ['Devices'],
        summary: 'Vendor update state across a fleet',
        description: 'Counts per display state, and one page of devices, for every device the caller can reach, site restrictions included. Quick Support, parked and decommissioned devices are left out. Counts follow orgId and lane but not state; total is the filtered list before paging. A system-scope caller must pass orgId. Requires devices:read.',
        parameters: [
          { name: 'state', in: 'query', schema: { type: 'string', enum: ['up_to_date', 'overdue', 'failing', 'not_supported', 'not_managed', 'waiting_for_reboot', 'reboot_overdue'] } },
          { name: 'orgId', in: 'query', schema: { type: 'string', format: 'uuid' } },
          { name: 'lane', in: 'query', schema: { type: 'string', enum: ['dell', 'surface', 'hp', 'lenovo'] } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
        ],
        responses: {
          '200': {
            description: 'Counts and one page of devices',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    counts: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Devices per display state' },
                    total: { type: 'integer' },
                    devices: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          deviceId: { type: 'string', format: 'uuid' },
                          hostname: { type: 'string' },
                          orgId: { type: 'string', format: 'uuid' },
                          orgName: { type: 'string' },
                          siteId: { type: 'string', format: 'uuid' },
                          siteName: { type: 'string', nullable: true },
                          deviceStatus: { type: 'string' },
                          lane: { type: 'string', enum: ['dell', 'surface', 'hp', 'lenovo'], nullable: true },
                          displayState: { type: 'string', enum: ['up_to_date', 'overdue', 'failing', 'not_supported', 'not_managed', 'waiting_for_reboot', 'reboot_overdue'] },
                          lastOutcome: { type: 'string', nullable: true },
                          lastAttemptAt: { type: 'string', format: 'date-time', nullable: true },
                          lastSuccessAt: { type: 'string', format: 'date-time', nullable: true },
                          rebootPendingSince: { type: 'string', format: 'date-time', nullable: true },
                          scheduleNotHandedBack: { type: 'boolean', description: "True when Breeze gave up returning the vendor tool's own schedule to it" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid filter, or a system-scope caller without orgId' },
          '403': { description: 'Missing devices:read, or the organization is out of reach' },
        },
      },
    },
    '/devices/{id}/oem-updates/history': {
      get: {
        operationId: 'listDeviceVendorUpdateRuns',
        tags: ['Devices'],
        summary: 'Vendor update runs on a device',
        description: "Newest first. Only runs queued during the device's time in its current organization. A run whose result cannot be read shows `outcome: null`. Requires devices:read.",
        parameters: [
          { $ref: '#/components/parameters/idParam' },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 10 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
        ],
        responses: {
          '200': {
            description: 'Runs and the total across all pages',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    runs: { type: 'array', items: { type: 'object', additionalProperties: true } },
                    total: { type: 'integer' },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid limit or offset' },
          '403': { description: 'Missing devices:read or site access denied' },
          '404': { description: 'Device not found' },
        },
      },
    },
    '/devices/{id}/move-org': {
      post: {
        operationId: 'moveDeviceOrg',
        tags: ['Devices'],
        summary: 'Move device to a different organization',
        description: 'Relocate a device between organizations (and to a site within the new org) without uninstalling the agent. Requires partner or system scope, devices:write + organizations:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and — while two-factor authentication is enabled on the deployment — a single-use step-up grant minted by POST /auth/mfa/step-up for operation `device_move_org` bound to this exact { deviceId, orgId, siteId, acceptCurrencyMismatch }. Cross-partner moves require system scope.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['orgId', 'siteId'],
                properties: {
                  orgId: { type: 'string', format: 'uuid', description: 'Target organization id' },
                  siteId: { type: 'string', format: 'uuid', description: 'Target site id (must belong to target org)' },
                  acceptCurrencyMismatch: { type: 'boolean', description: 'Accept that unbilled ticket money bound to this device stays in the source currency. Requires invoices:write. Part of the step-up grant binding.' },
                  stepUpGrant: { type: 'string', format: 'uuid', description: 'Step-up grant id from POST /auth/mfa/step-up (operation device_move_org). Required when two-factor authentication is enabled.' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Device moved',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    device: { $ref: '#/components/schemas/Device' },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid input (e.g. target site not in target org, target org equals source)' },
          '403': { description: 'Access denied: target org or cross-partner move without system scope; `Interactive user session required` for machine principals; `MFA_REQUIRED` for a non-assured session; `STEP_UP_REQUIRED` when the step-up grant is missing, stale, mismatched or already consumed' },
          '404': { description: 'Device or target organization not found' },
          '409': { description: 'Move blocked: `TICKET_MOVE_CURRENCY_BLOCKED` (unbilled ticket money in another currency; resend with acceptCurrencyMismatch), `DELIVERABLE_TICKET_PINNED`, `HOUR_BLOCK_DRAWN_TIME` (a ticket carries time drawn from a block of prepaid hours), `APPROVAL_REQUEST_PENDING` (a ticket has a pending customer approval request), `PAM_DEVICE_MOVE_ACTIVE` (PAM ownership transfer is enabled and an elevation session on the device has not finished cleanup; retry once it closes), or `PAM_DEVICE_MOVE_BLOCKED` (the device has PAM history and transfer is not enabled)' },
          '503': { description: 'Step-up binding could not be established (auth state or session id unavailable); retry' },
        },
      },
    },
    '/pre-assignment/devices': {
      get: {
        operationId: 'listParkedDevices',
        tags: ['Devices'],
        summary: 'List devices waiting for assignment',
        description: 'Devices enrolled with a partner deploy key and parked in the partner\'s hidden holding area until assigned to a customer organization. Identity fields are reported by the device and are not verified. Requires partner or system scope, devices:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and either full partner org access (a partner user with access to all organizations, who also needs organizations:write, or system scope) or, while the partner\'s technician-triage switch is on (POST /pre-assignment/technician-access), a partner user limited to selected organizations. The response carries `access` ({ fullAdmin, technicianAccess }). System scope must name the partner with ?partnerId=; a partner caller acts on its own partner only.',
        parameters: [{ name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Required for system scope' }],
        responses: {
          '200': { description: 'Parked devices, the list of device-reported fields, and a verification notice' },
          '400': { description: 'System scope without partnerId' },
          '403': { description: 'Missing permission, non-interactive principal, non-assured session, or neither a full partner admin nor a technician with technician triage on' },
        },
      },
    },
    '/pre-assignment/devices/{id}/assign': {
      post: {
        operationId: 'assignParkedDevice',
        tags: ['Devices'],
        summary: 'Assign a parked device to an organization and site',
        description: 'Moves one parked device into a customer organization and site in one transaction; the device starts counting toward licensed capacity here. Requires partner or system scope, devices:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and either full partner org access (a partner user with access to all organizations, who also needs organizations:write, or system scope) or, while the partner\'s technician-triage switch is on (POST /pre-assignment/technician-access), a partner user limited to selected organizations. A technician may assign only into an organization they reach (403 `TARGET_ORG_ACCESS_DENIED`). System scope must name the partner with ?partnerId=; a partner caller acts on its own partner only. While two-factor authentication is enabled, needs a single-use step-up grant for operation `parked_device_assign` bound to { deviceId, orgId, siteId }.',
        parameters: [
          { $ref: '#/components/parameters/idParam' },
          { name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Required for system scope' },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['orgId', 'siteId', 'possessionConfirmed'],
                properties: {
                  orgId: { type: 'string', format: 'uuid' },
                  siteId: { type: 'string', format: 'uuid' },
                  stepUpGrant: { type: 'string', format: 'uuid' },
                  possessionConfirmed: { type: 'boolean', enum: [true], description: 'The operator confirmed out of band that this machine belongs to this customer' },
                  acceptIdentityCollision: { type: 'boolean' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Device assigned' },
          '400': { description: 'Invalid destination organization or site' },
          '403': { description: 'Gate refusal, or `STEP_UP_REQUIRED`' },
          '404': { description: 'Parked device not found' },
          '409': { description: 'Refused: `DEVICE_NOT_PARKED`, `DEVICE_NOT_ASSIGNABLE`, `DEVICE_PARKING_EXPIRED`, `DEVICE_IDENTITY_COLLISION`, `PARTNER_DEVICE_LIMIT_REACHED`, a move-engine refusal, or `ASSIGNMENT_BUSY` (a lost lock race; nothing was written; retry after the `Retry-After` seconds)' },
        },
      },
    },
    '/pre-assignment/devices/assign-bulk': {
      post: {
        operationId: 'assignParkedDevicesBulk',
        tags: ['Devices'],
        summary: 'Assign up to 50 parked devices',
        description: 'Each device is assigned in its own transaction; results are per item, in request order. Requires partner or system scope, devices:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and either full partner org access (a partner user with access to all organizations, who also needs organizations:write, or system scope) or, while the partner\'s technician-triage switch is on (POST /pre-assignment/technician-access), a partner user limited to selected organizations. A technician\'s item into an organization they do not reach is refused with `TARGET_ORG_ACCESS_DENIED`. System scope must name the partner with ?partnerId=; a partner caller acts on its own partner only. While two-factor authentication is enabled, one step-up grant for operation `parked_device_assign_bulk` covers exactly this batch.',
        parameters: [{ name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Required for system scope' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['items', 'possessionConfirmed'],
                properties: {
                  items: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 50,
                    items: {
                      type: 'object',
                      required: ['deviceId', 'orgId', 'siteId'],
                      properties: {
                        deviceId: { type: 'string', format: 'uuid' },
                        orgId: { type: 'string', format: 'uuid' },
                        siteId: { type: 'string', format: 'uuid' },
                      },
                    },
                  },
                  stepUpGrant: { type: 'string', format: 'uuid' },
                  possessionConfirmed: { type: 'boolean', enum: [true] },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Per-item results ({ deviceId, ok, code? })' },
          '403': { description: 'Gate refusal, or `STEP_UP_REQUIRED`' },
        },
      },
    },
    '/pre-assignment/switch': {
      post: {
        operationId: 'setPreAssignmentSwitch',
        tags: ['Devices'],
        summary: 'Turn deploy-key enrollment on or off for a partner',
        description: 'Sets the partner\'s deploy-key enrollment switch (default off). Enrollment into the holding area also requires the platform switch PRE_ASSIGNMENT_ENROLLMENT_ENABLED, and turning the partner switch ON is refused with 409 `PRE_ASSIGNMENT_PLATFORM_DISABLED` while it is off (turning it OFF never needs it). Turning it ON needs, while two-factor authentication is enabled, a single-use step-up grant for operation `pre_assignment_enable` bound to { partnerId, enabled: true }; turning it OFF needs none. Audited. Requires partner or system scope, devices:write + organizations:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and full partner org access (a partner user with access to all organizations, or system scope). System scope must name the partner with ?partnerId=; a partner caller acts on its own partner only.',
        parameters: [{ name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Required for system scope' }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' }, stepUpGrant: { type: 'string', format: 'uuid', description: 'Required to turn it on while two-factor authentication is enabled' } } } } },
        },
        responses: {
          '200': { description: '{ enabled, previous }' },
          '403': { description: 'Gate refusal, or `STEP_UP_REQUIRED` when turning it on' },
          '404': { description: 'Partner not found' },
          '409': { description: '`PRE_ASSIGNMENT_PLATFORM_DISABLED`: turning it on while the platform flag is off' },
        },
      },
    },
    '/pre-assignment/technician-access': {
      post: {
        operationId: 'setHoldingAreaTechnicianAccess',
        tags: ['Devices'],
        summary: 'Turn holding-area triage by technicians on or off for a partner',
        description: 'Sets the partner\'s technician-triage switch (default off, #8318 §9). With it on, partner users limited to selected organizations may list the partner\'s parked devices and assign or reattach them into organizations they reach, except a hint-only reattach of a device a deploy key parked; expiry, deploy keys and both switches stay with full partner admins. Turning it ON needs, while two-factor authentication is enabled, a single-use step-up grant for operation `holding_area_technician_access_enable` bound to { partnerId, enabled: true }; turning it OFF needs none. Audited. Requires partner or system scope, devices:write + organizations:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and full partner org access (a partner user with access to all organizations, or system scope). System scope must name the partner with ?partnerId=; a partner caller acts on its own partner only.',
        parameters: [{ name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Required for system scope' }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' }, stepUpGrant: { type: 'string', format: 'uuid', description: 'Required to turn it on while two-factor authentication is enabled' } } } } },
        },
        responses: {
          '200': { description: '{ enabled, previous }' },
          '403': { description: 'Gate refusal, or `STEP_UP_REQUIRED` when turning it on' },
          '404': { description: 'Partner not found' },
        },
      },
    },
    '/pre-assignment/access': {
      get: {
        operationId: 'getHoldingAreaAccess',
        tags: ['Devices'],
        summary: 'What the caller may do in the holding area',
        description: 'Returns { fullAdmin, technicianAccess, canTriage } for the caller: whether they are a full partner admin, whether the partner\'s technician-triage switch is on, and whether they may list and assign parked devices. Never returns a device or a count. Requires partner or system scope, devices:write and an interactive user session; no MFA, so a client can explain an MFA refusal of the holding-area routes. System scope may name the partner with ?partnerId=.',
        parameters: [{ name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'For system scope' }],
        responses: {
          '200': { description: '{ fullAdmin, technicianAccess, canTriage }' },
          '403': { description: 'Gate refusal, or another partner' },
        },
      },
    },
    '/pre-assignment/deploy-keys': {
      get: {
        operationId: 'listDeployKeys',
        tags: ['Devices'],
        summary: 'List the partner\'s holding-area deploy keys',
        description: 'Every deploy key of the partner, active and unexpired keys first, then the rest, each group newest first (at most 500 rows; every working key is always included), with its limits, use count, last use, optional source CIDRs and `parkedCount` (live devices whose latest enrollment used it). The response also carries the resolved `partnerId`, `holdingArea` (`parkedCount`, `parkedCap`), `enrollment` (`switchEnabled`, `eligible`, and the `reason` mint and rotate would be refused with, as on `DEPLOY_KEY_NOT_ELIGIBLE`) and the platform `limits` (`maxTtlDays`, `maxUsage`, `maxParked`, `maxActivePerImage`, `maxActivePerPartner`). Never returns the key or its hash. Requires partner or system scope, devices:write + organizations:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and full partner org access (a partner user with access to all organizations, or system scope). System scope must name the partner with ?partnerId=; a partner caller acts on its own partner only.',
        parameters: [{ name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Required for system scope' }],
        responses: {
          '200': { description: '{ partnerId, deployKeys: [...], holdingArea, enrollment, limits }' },
          '403': { description: 'Gate refusal' },
        },
      },
      post: {
        operationId: 'mintDeployKey',
        tags: ['Devices'],
        summary: 'Mint a deploy key for an image',
        description: 'Mints a `bdk_`-prefixed deploy key that parks enrolling devices in the partner\'s holding area. The plaintext key is returned once, in this response, and only its peppered hash is stored. The partner must be eligible (the platform flag PRE_ASSIGNMENT_ENROLLMENT_ENABLED on, trust state `trusted` and the deploy-key enrollment switch on; where billing is configured, a payment method on file and no contradicting subscription status). At most two active, unexpired keys per image label (case-insensitive): a third is refused with 409 `ACTIVE_KEY_LIMIT_REACHED`; at most 50 across the partner: a 51st is refused with 409 `PARTNER_ACTIVE_KEY_LIMIT_REACHED`. Lifetime at most 365 days, at most 1000 uses, at most 20 devices parked at once. Creates the holding org on first use. While two-factor authentication is enabled, needs a single-use step-up grant for operation `deploy_key_mint` bound to { partnerId, imageLabel, expiresInDays, maxUsage, maxParked, sourceCidrs }. Audited (no key material). Requires partner or system scope, devices:write + organizations:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and full partner org access (a partner user with access to all organizations, or system scope). System scope must name the partner with ?partnerId=; a partner caller acts on its own partner only.',
        parameters: [{ name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Required for system scope' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                required: ['name', 'imageLabel', 'expiresInDays', 'maxUsage', 'maxParked'],
                properties: {
                  name: { type: 'string', minLength: 1, maxLength: 255 },
                  imageLabel: { type: 'string', minLength: 1, maxLength: 100, description: 'The image this key is baked into; trimmed' },
                  expiresInDays: { type: 'integer', minimum: 1, maximum: 365 },
                  maxUsage: { type: 'integer', minimum: 1, maximum: 1000 },
                  maxParked: { type: 'integer', minimum: 1, maximum: 20 },
                  sourceCidrs: { type: 'array', nullable: true, minItems: 1, maxItems: 20, items: { type: 'string' }, description: 'Optional IPv4/IPv6 addresses or CIDRs enrollment must come from; host bits are cleared' },
                  stepUpGrant: { type: 'string', format: 'uuid' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: '{ deployKey, key (plaintext, shown once), notice }' },
          '400': { description: 'Invalid body' },
          '403': { description: 'Gate refusal, or `STEP_UP_REQUIRED`' },
          '404': { description: 'Partner not found' },
          '409': { description: '`DEPLOY_KEY_NOT_ELIGIBLE` (with `reason`), `ACTIVE_KEY_LIMIT_REACHED` or `PARTNER_ACTIVE_KEY_LIMIT_REACHED`' },
        },
      },
    },
    '/pre-assignment/deploy-keys/{deployKeyId}/rotate': {
      post: {
        operationId: 'rotateDeployKey',
        tags: ['Devices'],
        summary: 'Mint the rotation successor of a deploy key',
        description: 'Mints a new key for the same image label, linked by `rotatedFromId`. The old key stays active until it is revoked, so images already in the field keep enrolling. Name, maxUsage, maxParked and sourceCidrs are inherited unless given (sourceCidrs: null clears the list); the lifetime is chosen again and starts now. Same eligibility and two-active-keys-per-image rule as mint; a revoked key cannot be rotated (409 `DEPLOY_KEY_REVOKED`). The plaintext key is returned once. While two-factor authentication is enabled, needs a single-use step-up grant for operation `deploy_key_rotate` bound to { partnerId, deployKeyId, expiresInDays, maxUsage, maxParked, sourceCidrs } (an omitted limit is bound as inherited). Audited (no key material). Requires partner or system scope, devices:write + organizations:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and full partner org access (a partner user with access to all organizations, or system scope). System scope must name the partner with ?partnerId=; a partner caller acts on its own partner only.',
        parameters: [
          { name: 'deployKeyId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Required for system scope' },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                required: ['expiresInDays'],
                properties: {
                  name: { type: 'string', minLength: 1, maxLength: 255 },
                  expiresInDays: { type: 'integer', minimum: 1, maximum: 365 },
                  maxUsage: { type: 'integer', minimum: 1, maximum: 1000 },
                  maxParked: { type: 'integer', minimum: 1, maximum: 20 },
                  sourceCidrs: { type: 'array', nullable: true, minItems: 1, maxItems: 20, items: { type: 'string' } },
                  stepUpGrant: { type: 'string', format: 'uuid' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: '{ deployKey, rotatedFrom, key (plaintext, shown once), notice }' },
          '400': { description: 'Invalid body' },
          '403': { description: 'Gate refusal, or `STEP_UP_REQUIRED`' },
          '404': { description: 'Partner or deploy key not found' },
          '409': { description: '`DEPLOY_KEY_NOT_ELIGIBLE`, `ACTIVE_KEY_LIMIT_REACHED`, `PARTNER_ACTIVE_KEY_LIMIT_REACHED` or `DEPLOY_KEY_REVOKED`' },
        },
      },
    },
    '/pre-assignment/deploy-keys/{deployKeyId}/revoke': {
      post: {
        operationId: 'revokeDeployKey',
        tags: ['Devices'],
        summary: 'Revoke a deploy key and expire everything it parked',
        description: 'Marks the key revoked and, in the same request, expires every still-parked device it enrolled (cancelling any open reattach intent of those devices first). There is no option to skip the expiry. Revoking an already revoked key runs the expiry again (`alreadyRevoked: true`). No step-up: revoking only closes. Audited. Requires partner or system scope, devices:write + organizations:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and full partner org access (a partner user with access to all organizations, or system scope). System scope must name the partner with ?partnerId=; a partner caller acts on its own partner only.',
        parameters: [
          { name: 'deployKeyId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Required for system scope' },
        ],
        responses: {
          '200': { description: '{ deployKey, alreadyRevoked, expiry: { matched, expired, skipped, failed } }' },
          '403': { description: 'Gate refusal' },
          '404': { description: 'Deploy key not found' },
        },
      },
    },
    '/pre-assignment/deploy-keys/{deployKeyId}/expire-devices': {
      post: {
        operationId: 'expireDevicesParkedByDeployKey',
        tags: ['Devices'],
        summary: 'Expire every device a deploy key parked',
        description: 'Removes (decommissions, and queues the agent uninstall for) every device the holding-area ledger records as enrolled with this deploy key that is still parked. Devices already assigned are left alone. Audited. Requires partner or system scope, devices:write + organizations:write, an interactive user session (API keys and MCP tokens are refused), an MFA-assured session, and full partner org access (a partner user with access to all organizations, or system scope). System scope must name the partner with ?partnerId=; a partner caller acts on its own partner only.',
        parameters: [
          { name: 'deployKeyId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'partnerId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Required for system scope' },
        ],
        responses: {
          '200': { description: '{ matched, expired, skipped, failed }' },
          '403': { description: 'Gate refusal' },
        },
      },
    },
    '/devices/{id}/metrics': {
      get: {
        operationId: 'getDeviceMetrics',
        tags: ['Devices'],
        summary: 'Get device metrics',
        description: 'Get historical metrics data for a device',
        parameters: [
          { $ref: '#/components/parameters/idParam' },
          { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'interval', in: 'query', schema: { type: 'string', enum: ['1m', '5m', '1h', '1d'] } }
        ],
        responses: {
          '200': {
            description: 'Metrics data',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/DeviceMetrics' } },
                    interval: { type: 'string' },
                    startDate: { type: 'string', format: 'date-time' },
                    endDate: { type: 'string', format: 'date-time' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/devices/{id}/hardware': {
      get: {
        operationId: 'getDeviceHardware',
        tags: ['Devices'],
        summary: 'Get hardware inventory',
        description: 'Get the hardware row (including the memory summary), disk drives, network adapters and per-slot memory modules ordered by slot',
        parameters: [
          { $ref: '#/components/parameters/idParam' }
        ],
        responses: {
          '200': {
            description: 'Hardware inventory',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    hardware: { allOf: [{ $ref: '#/components/schemas/DeviceHardware' }], nullable: true },
                    diskDrives: { type: 'array', items: { type: 'object' } },
                    networkInterfaces: { type: 'array', items: { type: 'object' } },
                    memoryModules: { type: 'array', items: { $ref: '#/components/schemas/DeviceMemoryModule' } }
                  }
                }
              }
            }
          },
          '403': { description: 'Access to this site denied' },
          '404': { description: 'Device not found' }
        }
      }
    },
    '/devices/{id}/software': {
      get: {
        operationId: 'getDeviceSoftware',
        tags: ['Devices'],
        summary: 'Get installed software',
        description: 'Get list of software installed on the device',
        parameters: [
          { $ref: '#/components/parameters/idParam' },
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { name: 'search', in: 'query', schema: { type: 'string' } }
        ],
        responses: {
          '200': {
            description: 'Software list',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { type: 'object' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/software/deployments': {
      post: {
        operationId: 'createSoftwareDeployment',
        tags: ['Software'],
        summary: 'Create a software deployment',
        description: 'Needs the devices:execute permission and MFA. With `scheduleType: "policy_window"` each device waits for the maintenance window of its own Configuration Policy: every device gets a waiting row, nothing is queued, and a device that no window reaches in 35 days ends as failed. An install is handed over while the window of the device is open. Once handed over, it runs to its end, also after the window has closed.',
        parameters: [softwareDeploymentOrgIdParam],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'deploymentType', 'targetType', 'scheduleType'],
                properties: {
                  name: { type: 'string', maxLength: 255 },
                  softwareVersionId: { type: 'string', format: 'uuid', description: 'Exactly one of softwareVersionId and catalogId.' },
                  catalogId: { type: 'string', format: 'uuid', description: 'A catalog item with package manager install methods. Windows and macOS devices together give two deployments.' },
                  versionMode: { type: 'string', enum: ['latest', 'exact'] },
                  requestedVersion: { type: 'string', maxLength: 64 },
                  deploymentType: { type: 'string', enum: ['install', 'uninstall', 'update'], description: 'Only `install` is supported.' },
                  targetType: { type: 'string', enum: ['devices', 'groups', 'sites', 'all', 'filter'], description: '`sites` is refused.' },
                  targetIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
                  targetFilter: { type: 'object' },
                  scheduleType: {
                    type: 'string',
                    enum: ['immediate', 'scheduled', 'maintenance', 'policy_window'],
                    description: '`policy_window`: each device waits for the maintenance window of its Configuration Policy; takes neither `scheduledAt` nor `maintenanceWindowId`. `scheduled` needs `scheduledAt`. `maintenance` needs `maintenanceWindowId` and is deprecated.'
                  },
                  scheduledAt: { type: 'string', format: 'date-time', description: 'For `scheduled` only, and in the future.' },
                  maintenanceWindowId: {
                    type: 'string', format: 'uuid', deprecated: true,
                    description: '`scheduleType: "maintenance"` with a window id stays accepted and is deprecated. Use `policy_window`.'
                  },
                  options: { type: 'object' }
                }
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'The deployment was created',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['data'],
                  properties: {
                    data: { type: 'object', description: 'The deployment, or the first one of `deployments`.' },
                    deployments: { type: 'array', items: { type: 'object' }, description: 'For a catalogId only: every deployment that was created.' },
                    windows: { ...policyWindowCountsSchema, description: 'For `policy_window` only: the devices that got a row, by the window they have now.' },
                    warnings: { type: 'array', items: { type: 'string' } }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': {
            description: 'For `policy_window` only: the servers are being updated. Nothing was created. Try again in a few minutes.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['code', 'error'],
                  properties: { code: { type: 'string', enum: ['SERVERS_UPDATING'] }, error: { type: 'string' } }
                }
              }
            }
          }
        }
      }
    },
    '/software/deployments/{id}/results': {
      get: {
        operationId: 'listSoftwareDeploymentResults',
        tags: ['Software'],
        summary: 'Get the results of a software deployment per device',
        description: 'One page, by host name. The window fields are there only for a `policy_window` deployment.',
        parameters: [
          { $ref: '#/components/parameters/idParam' },
          {
            name: 'status', in: 'query',
            schema: { type: 'string', enum: ['pending', 'running', 'paused', 'downloading', 'installing', 'completed', 'failed', 'cancelled', 'rollback'] }
          },
          { name: 'waiting', in: 'query', schema: { type: 'string', enum: ['true'] }, description: 'Only the devices that wait for a window. `total` then counts those.' },
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 500 } },
          { name: 'offset', in: 'query', schema: { type: 'integer' } },
          softwareDeploymentOrgIdParam
        ],
        responses: {
          '200': {
            description: 'One page of results',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['data', 'total'],
                  properties: {
                    data: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          deviceId: { type: 'string', format: 'uuid' },
                          hostname: { type: 'string', nullable: true },
                          status: { type: 'string' },
                          errorMessage: { type: 'string', nullable: true },
                          queuedOffline: { type: 'boolean', description: 'The install is queued and the device has not taken it. False while the device waits for a window.' },
                          sentAt: { type: 'string', format: 'date-time', nullable: true, description: 'When the install was handed to the device. Null before, and while the device waits for a window.' },
                          waiting: { type: 'boolean', description: 'The device waits for its maintenance window: nothing is queued for it.' },
                          windowOpensAt: { type: 'string', format: 'date-time', nullable: true, description: 'The window of the last check. Null, together with windowClosesAt, when it was not looked up yet or there is no window to show.' },
                          windowClosesAt: { type: 'string', format: 'date-time', nullable: true, description: 'The end of that window. Null exactly when windowOpensAt is null.' },
                          windowTimezone: { type: 'string', nullable: true, description: 'The IANA time zone of the window that applies to a waiting device now. Null when no policy gives it a window now, even if windowOpensAt still shows the one of the last check, and when the device does not wait.' },
                          waitUntil: { type: 'string', format: 'date-time', description: 'When the device stops waiting: 35 days after the create or the retry.' },
                          windowReason: {
                            type: 'string', nullable: true, enum: ['none', 'opens_too_late', 'earlier_install_may_run', null],
                            description: '`none`: no Configuration Policy gives the device a window, or only a one-time window that is over. `opens_too_late`: its window opens after waitUntil. `earlier_install_may_run`: the window had opened at the last check, and the device waits because an install that was sent before may still run. A device that failed because no window came keeps `none` or `opens_too_late`. Null in every other case, also while the window of a waiting device was not looked up yet.'
                          },
                          missedWindow: { type: 'boolean', description: 'The device waits again, because its install was not begun while the last window was open. False after a retry.' },
                          cancelRequested: { type: 'boolean', description: 'The deployment was cancelled when the install was with the device already, and the outcome is not known yet.' }
                        }
                      }
                    },
                    total: { type: 'integer' }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/software/deployments/{id}/cancel': {
      post: {
        operationId: 'cancelSoftwareDeployment',
        tags: ['Software'],
        summary: 'Cancel a software deployment',
        description: 'Needs the devices:execute permission and MFA. The three window numbers are there only for a `policy_window` deployment.',
        parameters: [{ $ref: '#/components/parameters/idParam' }, softwareDeploymentOrgIdParam],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object', properties: { reason: { type: 'string', maxLength: 500 } } } } }
        },
        responses: {
          '200': {
            description: 'What was cancelled',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['data'],
                  properties: {
                    data: {
                      type: 'object',
                      description: 'The deployment after the cancel.',
                      properties: { id: { type: 'string', format: 'uuid' }, status: { type: 'string' }, counts: softwareDeploymentCountsSchema }
                    },
                    cancelledQueuedCommands: { type: 'integer' },
                    cancelledWaiting: { type: 'integer', description: 'Devices that were waiting for a window.' },
                    cancelledQueued: { type: 'integer', description: 'Devices whose install was queued and not handed over.' },
                    alreadyHandedOver: { type: 'integer', description: 'Devices that already had the install. They keep their outcome.' }
                  }
                }
              }
            }
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { description: 'A device of this deployment is being changed. Try again in a moment.' }
        }
      }
    },
    '/software/deployments/{id}/retry': {
      post: {
        operationId: 'retrySoftwareDeployment',
        tags: ['Software'],
        summary: 'Retry the failed devices of a software deployment',
        description: 'Needs the devices:execute permission and MFA. In a `policy_window` deployment the devices wait for a window again, for 35 more days.',
        parameters: [{ $ref: '#/components/parameters/idParam' }, softwareDeploymentOrgIdParam],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { deviceIds: { type: 'array', maxItems: 1000, items: { type: 'string', format: 'uuid' }, description: 'Without it, every failed device.' } }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Which devices are retried',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    retriedDeviceIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
                    skippedDeviceIds: { type: 'array', items: { type: 'string', format: 'uuid' }, description: 'Named in the request and not retried.' }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { description: 'A device of this deployment is being changed. Try again in a moment.' }
        }
      }
    },
    '/software/deployments/window-preview': {
      post: {
        operationId: 'previewSoftwareDeploymentWindows',
        tags: ['Software'],
        summary: 'Preview the maintenance windows of a software deployment',
        description: 'Counts, for the devices that a software deployment with these targets would reach, how many have a maintenance window from a Configuration Policy and when the windows open. Creates no deployment. Needs the devices:execute permission and MFA, as the create does. The counts are a picture of the moment `asOf`.',
        parameters: [
          { name: 'orgId', in: 'query', schema: { type: 'string', format: 'uuid' }, description: 'The organization of the deployment. Required when the caller can access several.' }
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['targetType'],
                properties: {
                  targetType: { type: 'string', enum: ['devices', 'groups', 'sites', 'all', 'filter'], description: '`sites` is refused, as for a create.' },
                  targetIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
                  targetFilter: { type: 'object' }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'The counts per organization',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['asOf', 'organizations'],
                  properties: {
                    asOf: { type: 'string', format: 'date-time' },
                    organizations: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['orgId', 'counts'],
                        properties: {
                          orgId: { type: 'string', format: 'uuid' },
                          counts: policyWindowCountsSchema
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' }
        }
      }
    },
    '/software/deployment-requests': {
      get: {
        operationId: 'listSoftwareDeploymentRequests',
        tags: ['Software'],
        summary: 'List deployment requests for several organizations',
        description: 'Newest first. Needs the devices:read permission, and a partner user with access to every organization. Counts and states cover the organizations that the caller can access.',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'completed_with_errors', 'failed', 'cancelled'] } },
          { name: 'createdFrom', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'Included.' },
          { name: 'createdBefore', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'Not included.' }
        ],
        responses: {
          '200': {
            description: 'One page of requests',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          requestId: { type: 'string', format: 'uuid' },
                          name: { type: 'string' },
                          createdAt: { type: 'string', format: 'date-time' },
                          createdBy: { type: 'string', format: 'uuid', nullable: true },
                          organizationCount: { type: 'integer' },
                          deviceCount: { type: 'integer' },
                          status: {
                            type: 'string',
                            enum: ['pending', 'in_progress', 'completed', 'completed_with_errors', 'failed', 'cancelled'],
                            description: 'Over the devices of all organizations. A `policy_window` request is `pending` while every device still waits for its first start, and then `in_progress` until every device has ended.'
                          },
                          counts: { ...softwareDeploymentCountsSchema, description: 'For a `policy_window` request only: how many devices are in each state. `waiting` is a part of `pending`.' }
                        }
                      }
                    },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' }
        }
      },
      post: {
        operationId: 'createSoftwareDeploymentRequest',
        tags: ['Software'],
        summary: 'Deploy a package to several organizations',
        description: 'Makes one deployment per organization with devices in the named partner-wide groups, at most 500 devices. Needs the devices:execute permission, MFA, and a partner user with access to every organization. Sending the same request again, with the same `requestId`, makes only what is missing. With `scheduleType: "policy_window"` each device waits for the maintenance window of its own Configuration Policy. An install is handed over while the window of the device is open. Once handed over, it runs to its end, also after the window has closed.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['requestId', ...deploymentRequestRequired],
                properties: {
                  requestId: { type: 'string', format: 'uuid', description: 'Made by the client, one per request. Use it again to send the same request again.' },
                  ...deploymentRequestProperties
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'No organization got a deployment. Send the same request again.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', enum: [false] },
                    code: { type: 'string', enum: ['FLEET_DEPLOYMENT_NOT_CREATED'] },
                    error: { type: 'string' },
                    requestId: { type: 'string', format: 'uuid' },
                    warnings: { type: 'array', items: { type: 'string' } },
                    organizations: deploymentRequestOutcomesSchema
                  }
                }
              }
            }
          },
          '201': {
            description: 'At least one organization has a deployment. Read the outcome of each one.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['requestId', 'warnings', 'organizations'],
                  properties: {
                    requestId: { type: 'string', format: 'uuid' },
                    warnings: { type: 'array', items: { type: 'string' } },
                    organizations: deploymentRequestOutcomesSchema
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': {
            description: '`SERVERS_UPDATING`, for `policy_window` only: this call created nothing; send the same request again in a few minutes. `DEPLOYMENT_REQUEST_ID_REUSED`: the request id was used for another package, deployment type, schedule type or user. `DEPLOYMENT_REQUEST_IN_PROGRESS`: the same request is still being processed.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['code', 'error'],
                  properties: {
                    code: { type: 'string', enum: ['SERVERS_UPDATING', 'DEPLOYMENT_REQUEST_ID_REUSED', 'DEPLOYMENT_REQUEST_IN_PROGRESS'] },
                    error: { type: 'string' }
                  }
                }
              }
            }
          },
          '503': { description: 'Requests cannot be processed right now. Nothing was created. Try again shortly.' }
        }
      }
    },
    '/software/deployment-requests/preview': {
      post: {
        operationId: 'previewSoftwareDeploymentRequest',
        tags: ['Software'],
        summary: 'Preview a deployment to several organizations',
        description: 'The organizations and the number of devices that a request with this body would reach. Creates no deployment. Needs the same permission, MFA and access as the create.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { type: 'object', required: [...deploymentRequestRequired], properties: deploymentRequestProperties }
            }
          }
        },
        responses: {
          '200': {
            description: 'What the request would reach',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['deviceCount', 'warnings', 'organizations'],
                  properties: {
                    deviceCount: { type: 'integer' },
                    warnings: { type: 'array', items: { type: 'string' } },
                    asOf: { type: 'string', format: 'date-time', description: 'For `policy_window` only: the moment of the counts.' },
                    windows: { ...policyWindowCountsSchema, description: 'For `policy_window` only: the devices of all organizations by the window they have at `asOf`.' },
                    organizations: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['orgId', 'orgName', 'deviceCount'],
                        properties: {
                          orgId: { type: 'string', format: 'uuid' },
                          orgName: { type: 'string' },
                          deviceCount: { type: 'integer' },
                          windows: { ...policyWindowCountsSchema, description: 'For `policy_window` only: the devices of this organization.' }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/software/deployment-requests/{requestId}': {
      get: {
        operationId: 'getSoftwareDeploymentRequest',
        tags: ['Software'],
        summary: 'Get one deployment request with its deployments',
        description: 'Needs the devices:read permission, and a partner user with access to every organization. Each deployment is cancelled or retried by itself.',
        parameters: [{ name: 'requestId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'The deployments per organization',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    requestId: { type: 'string', format: 'uuid' },
                    name: { type: 'string' },
                    organizations: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          orgId: { type: 'string', format: 'uuid' },
                          orgName: { type: 'string' },
                          deployments: {
                            type: 'array',
                            items: {
                              type: 'object',
                              description: 'The deployment, with its status and counts.',
                              properties: {
                                id: { type: 'string', format: 'uuid' },
                                name: { type: 'string' },
                                scheduleType: { type: 'string' },
                                status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'completed_with_errors', 'failed', 'cancelled'] },
                                counts: softwareDeploymentCountsSchema
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/devices/{id}/commands': {
      get: {
        operationId: 'getDeviceCommands',
        tags: ['Devices'],
        summary: 'Get command history',
        description: 'Get history of commands sent to the device',
        parameters: [
          { $ref: '#/components/parameters/idParam' },
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' }
        ],
        responses: {
          '200': {
            description: 'Command history',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/DeviceCommand' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'queueDeviceCommand',
        tags: ['Devices'],
        summary: 'Queue command',
        description: 'Queue a command for the device to execute. The command is delivered via WebSocket if the agent is connected.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: ['script', 'reboot', 'reboot_safe_mode', 'shutdown', 'lock', 'update', 'collect_evidence', 'execute_containment', 'wake', 'refresh_inventory', 'time_resync', 'time_set_timezone', 'time_apply_policy'] },
                  payload: { type: 'object' },
                  bitLockerChoice: { type: 'string', enum: ['policy', 'none'], description: 'Optional, top level only (not inside `payload`), and only for `reboot` and `reboot_safe_mode`; any other command type is refused with 400. `policy` (the default, the same as leaving it out) follows the device\'s patch policy. `none` sends this one restart without suspending BitLocker, even when the policy has "suspend BitLocker before restart" on; it needs no extra permission, and the delay and agent-version refusals that exist only for suspension do not apply. Any other value, a misspelt key, or the field inside `payload` is refused with 400. Echoed at the top level of the response when sent, and recorded as `bitLockerChoice: "none"` in the `device.command.queue` audit entry.' }
                },
                required: ['type']
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Command queued',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/DeviceCommand' }
              }
            }
          }
        }
      }
    },
    '/devices/groups': {
      get: {
        operationId: 'listDeviceGroups',
        tags: ['Devices'],
        summary: 'List device groups',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { name: 'orgId', in: 'query', required: true, schema: { type: 'string', format: 'uuid' } }
        ],
        responses: {
          '200': {
            description: 'List of device groups',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/DeviceGroup' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createDeviceGroup',
        tags: ['Devices'],
        summary: 'Create device group',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  orgId: { type: 'string', format: 'uuid' },
                  name: { type: 'string', minLength: 1, maxLength: 255 },
                  siteId: { type: 'string', format: 'uuid' },
                  type: { type: 'string', enum: ['static', 'dynamic'] },
                  rules: { type: 'object' },
                  parentId: { type: 'string', format: 'uuid' }
                },
                required: ['orgId', 'name', 'type']
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Group created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/DeviceGroup' }
              }
            }
          }
        }
      }
    },

    // ============================================
    // CUSTOM FIELD DEFINITION IMPORT (#3257 W07)
    // ============================================
    '/custom-fields/import/preview': {
      post: {
        operationId: 'previewCustomFieldDefinitionImport',
        tags: ['Devices'],
        summary: 'Preview a custom-field definition import',
        description:
          'Annotate every submitted definition row against current state without writing anything. '
          + 'Requires organization, partner or system scope, devices:write and MFA; JWT only (an X-API-Key caller gets 401). '
          + 'Rows with ownerScope "partner" additionally require full partner org access — a batch containing one from a '
          + 'caller without it is refused 403 in full, matching POST /custom-fields.',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/CustomFieldDefinitionImportRequest' } } },
        },
        responses: {
          '200': {
            description: 'Annotated rows',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    rows: {
                      type: 'array',
                      items: {
                        allOf: [
                          { $ref: '#/components/schemas/CustomFieldDefinitionImportRow' },
                          {
                            type: 'object',
                            properties: {
                              index: { type: 'integer' },
                              annotation: {
                                type: 'string',
                                enum: ['create', 'already-exists', 'type-conflict', 'key-shadowed', 'org-not-found', 'partner-wide-denied', 'invalid-options'],
                                description:
                                  'create = no field owns this key on the row\'s axis; already-exists = same axis, same type (skipped at commit); '
                                  + 'type-conflict = same axis different type, or the key appears twice in the file; '
                                  + 'key-shadowed = the key is taken on the OTHER ownership axis (W03 anti-shadowing trigger); '
                                  + 'org-not-found = the organization is absent or out of reach; '
                                  + 'partner-wide-denied = the caller may not create all-organizations fields; '
                                  + 'invalid-options = the options cannot be saved, for example a pattern that cannot be checked (see conflictReason).',
                              },
                              existingId: { type: 'string', format: 'uuid', nullable: true },
                              existingType: { type: 'string', nullable: true },
                              conflictReason: { type: 'string' },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid input (row cap exceeded, bad field key, organization row with no organizationId)' },
          '403': { description: 'Access denied to this partner, or partner-wide rows without full partner org access' },
        },
      },
    },
    '/custom-fields/import': {
      post: {
        operationId: 'commitCustomFieldDefinitionImport',
        tags: ['Devices'],
        summary: 'Commit a custom-field definition import',
        description:
          'Create the acknowledged definitions. Every annotation is RE-DERIVED against fresh state inside the request and a row '
          + 'whose annotation moved since preview is rejected with code "annotation-changed"; an "already-exists" acknowledgement '
          + 'must pin expectedDefinitionId or it is rejected with "match-changed". '
          + 'Always responds 200, even when errors[] is non-empty: a partial import must not read as a total failure.',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/CustomFieldDefinitionImportRequest' } } },
        },
        responses: {
          '200': {
            description: 'Import summary (may report per-row errors)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    created: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          index: { type: 'integer' },
                          definitionId: { type: 'string', format: 'uuid' },
                          fieldKey: { type: 'string' },
                          ownerScope: { type: 'string', enum: ['partner', 'organization'] },
                          organizationId: { type: 'string', format: 'uuid', nullable: true },
                        },
                      },
                    },
                    skipped: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          index: { type: 'integer' },
                          definitionId: { type: 'string', format: 'uuid' },
                          fieldKey: { type: 'string' },
                          reason: { type: 'string', enum: ['already-exists'] },
                        },
                      },
                    },
                    errors: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          index: { type: 'integer' },
                          fieldKey: { type: 'string' },
                          error: { type: 'string' },
                          code: {
                            type: 'string',
                            enum: [
                              'org-not-found', 'type-conflict', 'key-shadowed', 'annotation-changed',
                              'match-changed', 'partner-wide-denied', 'invalid-options', 'write-failed',
                            ],
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid input (row cap exceeded, unpinned "already-exists" acknowledgement)' },
          '403': { description: 'Access denied to this partner, or partner-wide rows without full partner org access' },
        },
      },
    },

    // ============================================
    // DEVICE CUSTOM FIELD VALUE IMPORT (#3257 W08)
    // ============================================
    '/devices/custom-fields/import/preview': {
      post: {
        operationId: 'previewDeviceCustomFieldImport',
        tags: ['Devices'],
        summary: 'Preview a device custom-field value import',
        description:
          'Resolve each row to a device and annotate EVERY VALUE on it, without writing anything. '
          + 'Annotation is per value, not per row: the normal case is a row where most values land, one names a field '
          + 'this organization has never defined, and one fails type validation. '
          + 'Requires organization, partner or system scope, devices:write and MFA; JWT only (an X-API-Key caller gets 401).',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/DeviceCustomFieldImportRequest' } } },
        },
        responses: {
          '200': {
            description: 'Annotated rows',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    rows: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          index: { type: 'integer' },
                          outcome: {
                            type: 'string',
                            enum: ['matched', 'link-match', 'ambiguous', 'not-found', 'org-not-found', 'identity-conflict'],
                            description:
                              'How the DEVICE resolved. link-match = an existing device_external_links row (needs no acknowledgement); '
                              + 'ambiguous = several devices match and the operator must pick one explicitly — the importer never auto-selects; '
                              + 'identity-conflict = two identifiers each pinned a different device; '
                              + 'org-not-found = the organization is absent or out of reach (deliberately the same answer for both).',
                          },
                          deviceId: { type: 'string', format: 'uuid', nullable: true },
                          method: { type: 'string', enum: ['id', 'link', 'serial', 'hostname'], nullable: true },
                          organizationId: { type: 'string', format: 'uuid', nullable: true },
                          candidates: { type: 'array', items: { type: 'object' }, description: 'Ranked, for ambiguous / identity-conflict. Ranking is presentational and never selects.' },
                          conflictingMethods: { type: 'array', items: { type: 'string' } },
                          discardedIdentifiers: { type: 'array', items: { type: 'string' }, description: 'Identifiers the row supplied that carried no information (today: a serial on the agent junk denylist).' },
                          values: {
                            type: 'array',
                            items: {
                              type: 'object',
                              properties: {
                                target: { type: 'object' },
                                outcome: {
                                  type: 'string',
                                  enum: ['applied', 'skipped-already-set', 'no-definition', 'type-error', 'not-applicable-to-device', 'device-unresolved'],
                                  description:
                                    'skipped-already-set covers both an identical re-import and a differing value the default "skip" mode declines to overwrite; '
                                    + 'no-definition = run the DEFINITIONS import first; '
                                    + 'not-applicable-to-device = the definition is scoped to other deviceTypes; '
                                    + 'device-unresolved = the row itself did not resolve, so no value on it can be judged.',
                                },
                                reason: { type: 'string', enum: ['invalid_type', 'out_of_range', 'not_a_choice', 'too_long', 'too_short', 'pattern_mismatch', 'required', 'invalid_date'] },
                                warning: { type: 'string', description: 'Advisory and orthogonal to outcome — e.g. a key that feeds the device\'s partner-integration stableIdentifiers.' },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid input (row cap or value cap exceeded, unknown mapping target)' },
          '403': { description: 'Access denied to this partner, MFA required, or missing devices:write' },
        },
      },
    },
    '/devices/custom-fields/import': {
      post: {
        operationId: 'commitDeviceCustomFieldImport',
        tags: ['Devices'],
        summary: 'Commit a device custom-field value import',
        description:
          'Write the acknowledged values. Device resolution and every value annotation are RE-DERIVED against fresh state '
          + 'inside the request and never taken from preview: a row whose outcome moved is rejected "annotation-changed", '
          + 'and an "ambiguous" acknowledgement must pin expectedDeviceId or it is rejected "match-unconfirmed" / "match-changed". '
          + 'Each row is written in its own transaction — its values, its durable external link and its warranty together — '
          + 'so a failure rolls back that device alone and later rows still commit. '
          + 'Always responds 200, even when errors[] is non-empty: a partial import must not read as a total failure.',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/DeviceCustomFieldImportRequest' } } },
        },
        responses: {
          '200': {
            description: 'Import summary (may report per-row errors)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    appliedValues: { type: 'integer', description: 'Counts VALUES, not rows, so the total reconciles against the file.' },
                    skippedValues: { type: 'integer' },
                    failedValues: { type: 'integer' },
                    linksCreated: { type: 'integer' },
                    rows: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          index: { type: 'integer' },
                          deviceId: { type: 'string', format: 'uuid' },
                          organizationId: { type: 'string', format: 'uuid' },
                          method: { type: 'string', enum: ['id', 'link', 'serial', 'hostname'] },
                          externalSystem: { type: 'string', nullable: true },
                          applied: { type: 'integer' },
                          skipped: { type: 'integer' },
                          failed: { type: 'integer' },
                          appliedFieldKeys: { type: 'array', items: { type: 'string' }, description: 'Field KEYS only — a value never enters the audit payload.' },
                          warranty: { type: 'string', enum: ['applied', 'skipped-provider-owned', 'skipped-already-set', 'none'] },
                          linkCreated: { type: 'boolean' },
                        },
                      },
                    },
                    errors: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          index: { type: 'integer' },
                          error: { type: 'string' },
                          code: {
                            type: 'string',
                            enum: ['org-not-found', 'not-found', 'identity-conflict', 'annotation-changed', 'match-changed', 'match-unconfirmed', 'write-failed'],
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid input (row cap or value cap exceeded, unpinned "ambiguous" acknowledgement)' },
          '403': { description: 'Access denied to this partner, MFA required, or missing devices:write' },
        },
      },
    },

    // ============================================
    // SCRIPT ENDPOINTS
    // ============================================
    '/scripts': {
      get: {
        operationId: 'listScripts',
        tags: ['Scripts'],
        summary: 'List scripts',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { $ref: '#/components/parameters/orgIdParam' },
          { name: 'category', in: 'query', schema: { type: 'string' } },
          { name: 'osType', in: 'query', schema: { type: 'string', enum: ['windows', 'macos', 'linux'] } },
          { name: 'language', in: 'query', schema: { type: 'string', enum: ['powershell', 'bash', 'python', 'cmd'] } },
          { name: 'search', in: 'query', schema: { type: 'string' } },
          { name: 'includeSystem', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } },
          { name: 'includeContent', in: 'query', description: 'Set to false to leave `content` out of each script.', schema: { type: 'string', enum: ['true', 'false'], default: 'true' } }
        ],
        responses: {
          '200': {
            description: 'List of scripts',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Script' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createScript',
        tags: ['Scripts'],
        summary: 'Create script',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  orgId: { type: 'string', format: 'uuid' },
                  name: { type: 'string', minLength: 1, maxLength: 255 },
                  description: { type: 'string' },
                  category: { type: 'string', maxLength: 100 },
                  osTypes: { type: 'array', items: { type: 'string', enum: ['windows', 'macos', 'linux'] }, minItems: 1 },
                  language: { type: 'string', enum: ['powershell', 'bash', 'python', 'cmd'] },
                  content: { type: 'string', minLength: 1 },
                  parameters: { type: 'object' },
                  timeoutSeconds: { type: 'integer', minimum: 1, maximum: 3600, default: 300 },
                  runAs: { type: 'string', enum: ['system', 'user', 'elevated'], default: 'system' }
                },
                required: ['name', 'osTypes', 'language', 'content']
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Script created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Script' }
              }
            }
          }
        }
      }
    },
    '/scripts/{id}': {
      get: {
        operationId: 'getScript',
        tags: ['Scripts'],
        summary: 'Get script',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Script details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Script' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      },
      put: {
        operationId: 'updateScript',
        tags: ['Scripts'],
        summary: 'Update script',
        description: 'Update script. Version is automatically incremented when content changes. Requires MFA.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Script updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Script' }
              }
            }
          }
        }
      },
      delete: {
        operationId: 'deleteScript',
        tags: ['Scripts'],
        summary: 'Delete script',
        description: 'Delete script (fails if active executions exist). Cannot delete system scripts unless system scope. Requires MFA.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Script deleted',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          '409': {
            description: 'Script has active executions',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Error' }
              }
            }
          }
        }
      }
    },
    '/scripts/group-target/preview': {
      post: {
        operationId: 'previewScriptGroupTarget',
        tags: ['Scripts'],
        summary: 'Preview a script run on device groups',
        description: 'Resolve saved device groups to the devices a script run takes at this moment, with the access checks of the run: the number of devices, the numbers per group and organization, and what each group leaves out and why. Nothing runs. Send `count` and `previewDigest` back with the run as `confirmedCount` and `previewDigest`. Requires MFA.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { target: { $ref: '#/components/schemas/ScriptRunGroupTarget' } },
                required: ['target']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'What the run takes at this moment. A count of 0 or above `maxTargets` cannot run. The checks of each device (decommissioned, operating system, organization, maintenance windows) follow when the script runs.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: {
                      type: 'object',
                      properties: {
                        count: { type: 'integer' },
                        previewDigest: { type: 'string', nullable: true },
                        maxTargets: { type: 'integer' },
                        groups: {
                          type: 'array',
                          items: {
                            type: 'object',
                            properties: {
                              groupId: { type: 'string', format: 'uuid' },
                              count: { type: 'integer' },
                              refused: { type: 'boolean' },
                              execution: { type: 'object' }
                            }
                          }
                        },
                        organizations: {
                          type: 'array',
                          items: {
                            type: 'object',
                            properties: { orgId: { type: 'string', format: 'uuid' }, count: { type: 'integer' } }
                          }
                        },
                        osTypes: { type: 'array', items: { type: 'string' } },
                        outsideSites: { type: 'integer' }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { description: 'PARTNER_GROUP_TARGET_UNSUPPORTED: a partner-wide group, for an organization user or system scope; `groupIds` names it. Also an invalid `target`' },
          '403': { description: 'PARTNER_GROUP_TARGET_UNSUPPORTED: a partner-wide group, for a partner user without access to all organizations; `groupIds` names it. Also a caller without `scripts:execute` or MFA' },
          '404': { description: 'GROUP_NOT_FOUND: a group does not exist or is not accessible; `groupIds` names it' }
        }
      }
    },
    '/scripts/{id}/execute': {
      post: {
        operationId: 'executeScript',
        tags: ['Scripts'],
        summary: 'Queue script execution',
        description: 'Authorize and admit a script for one or more devices, named by `deviceIds` or by saved device groups (`target`): provide exactly one of the two. A 201 response reports queue admission per distinct requested target and is not evidence of terminal execution success. Requires MFA.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  deviceIds: { type: 'array', items: { type: 'string', format: 'uuid' }, minItems: 1 },
                  target: { $ref: '#/components/schemas/ScriptRunGroupTarget' },
                  confirmedCount: {
                    type: 'integer',
                    minimum: 0,
                    description: 'With `target` only: the number of devices that was confirmed (`count` of the preview)'
                  },
                  previewDigest: {
                    type: 'string',
                    pattern: '^[0-9a-f]{64}$',
                    description: 'With `target` only: the digest of the preview that was confirmed'
                  },
                  parameters: { type: 'object' },
                  triggerType: { type: 'string', enum: ['manual', 'scheduled', 'alert', 'policy'] },
                  runAs: {
                    type: 'string',
                    enum: ['system', 'user'],
                    description: 'Execution context. Without it the script runs as saved. Another context than the saved one requires scripts:write; otherwise the answer is 403 with code RUN_AS_REQUIRES_SCRIPTS_WRITE'
                  }
                },
                oneOf: [{ required: ['deviceIds'] }, { required: ['target'] }]
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Per-target queue admission result',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ScriptAdmissionResult' }
              }
            }
          },
          '409': { description: 'GROUP_TARGET_CHANGED: the groups resolve to other devices than the confirmed ones. Nothing ran; `count` and `preview` hold the present state' }
        }
      }
    },
    '/scripts/{id}/executions': {
      get: {
        operationId: 'listScriptExecutions',
        tags: ['Scripts'],
        summary: 'List executions',
        description: 'List executions for a specific script',
        parameters: [
          { $ref: '#/components/parameters/idParam' },
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['pending', 'queued', 'running', 'completed', 'failed', 'timeout', 'cancelled'] } },
          { name: 'deviceId', in: 'query', schema: { type: 'string', format: 'uuid' } }
        ],
        responses: {
          '200': {
            description: 'List of executions',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/ScriptExecution' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/scripts/executions/{id}': {
      get: {
        operationId: 'getScriptExecution',
        tags: ['Scripts'],
        summary: 'Get execution details',
        description: 'Get detailed execution information including stdout/stderr',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Execution details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ScriptExecution' }
              }
            }
          }
        }
      }
    },
    '/scripts/executions/{id}/cancel': {
      post: {
        operationId: 'cancelScriptExecution',
        tags: ['Scripts'],
        summary: 'Request a stop for an execution',
        description: 'Asks the device to stop a running script (#3525). The execution moves to the transient `cancelling` state and only becomes `cancelled` once the stop is proven — either the server retracted a command the device never received, or the agent reported the process terminated. Poll the execution for the final `status` and `cancelState`.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  graceSeconds: {
                    type: 'integer',
                    minimum: 0,
                    maximum: 30,
                    default: 5,
                    description: 'Seconds to wait after SIGTERM before SIGKILL. No graceful phase on Windows.'
                  }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Cancellation requested; the returned execution carries the current status and cancelState',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    execution: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        status: { type: 'string', enum: ['pending', 'queued', 'running', 'cancelling', 'completed', 'failed', 'timeout', 'cancelled'] },
                        cancelState: { type: 'string', nullable: true, enum: ['requested', 'confirmed', 'unconfirmed', 'failed'] },
                        completedAt: { type: 'string', format: 'date-time', nullable: true }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          // Changed from 400 in #3525 W02b: a terminal execution is a conflict,
          // not a malformed request.
          '409': { description: 'Execution is no longer cancellable (already terminal)' },
          '500': { description: 'Execution state is inconsistent (no paired script command); cancellation refused rather than stamped unproven' }
        }
      }
    },

    // ============================================
    // ALERT ENDPOINTS
    // ============================================
    '/alerts': {
      get: {
        operationId: 'listAlerts',
        tags: ['Alerts'],
        summary: 'List alerts',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { $ref: '#/components/parameters/orgIdParam' },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed'] } },
          { name: 'severity', in: 'query', schema: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] } },
          { name: 'deviceId', in: 'query', schema: { type: 'string', format: 'uuid' } },
          { name: 'stale', in: 'query', description: 'true: only open alerts that get no new readings because their device is offline. false: every other alert.', schema: { type: 'string', enum: ['true', 'false'] } },
          { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date-time' } }
        ],
        responses: {
          '200': {
            description: 'List of alerts',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Alert' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/alerts/summary': {
      get: {
        operationId: 'getAlertSummary',
        tags: ['Alerts'],
        summary: 'Get alert summary',
        description: 'Get counts by severity and status',
        parameters: [{ $ref: '#/components/parameters/orgIdParam' }],
        responses: {
          '200': {
            description: 'Alert summary',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AlertSummary' }
              }
            }
          }
        }
      }
    },
    '/alerts/{id}': {
      get: {
        operationId: 'getAlert',
        tags: ['Alerts'],
        summary: 'Get alert details',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Alert details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Alert' }
              }
            }
          }
        }
      }
    },
    '/alerts/{id}/external-tickets': {
      get: {
        operationId: 'listAlertExternalTickets',
        tags: ['Alerts'],
        summary: 'List external ticket references and PSA mappings for an alert',
        description: 'Requires alerts.read and access to the alert organization and site. Partner-level viewers see every integration principal reference and PSA mappings from connections owned by their partner or the alert organization. Org-scoped users see only mappings from PSA connections owned by the alert organization with no partner owner; partner-principal references and partner-owned PSA mappings are excluded.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'External tickets in deterministic source and creation order',
            content: { 'application/json': { schema: {
              type: 'object', required: ['data'], additionalProperties: false,
              properties: { data: { type: 'array', items: {
                type: 'object', additionalProperties: false,
                required: ['source', 'partnerServicePrincipalId', 'externalId', 'externalUrl', 'externalNumber', 'state', 'createdAt', 'updatedAt'],
                properties: {
                  source: { type: 'string', enum: ['partner_api', 'psa'] },
                  partnerServicePrincipalId: { type: 'string', format: 'uuid', nullable: true },
                  externalId: { type: 'string' },
                  externalUrl: { type: 'string', nullable: true },
                  externalNumber: { type: 'string', nullable: true },
                  state: { type: 'string', nullable: true },
                  createdAt: { type: 'string', format: 'date-time' },
                  updatedAt: { type: 'string', format: 'date-time', nullable: true },
                },
              } } },
            } } },
          },
          '404': { description: 'Alert not found or outside the caller’s reach' },
        },
      },
    },
    '/alerts/{id}/acknowledge': {
      post: {
        operationId: 'acknowledgeAlert',
        tags: ['Alerts'],
        summary: 'Acknowledge alert',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Alert acknowledged',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Alert' }
              }
            }
          }
        }
      }
    },
    '/alerts/{id}/resolve': {
      post: {
        operationId: 'resolveAlert',
        tags: ['Alerts'],
        summary: 'Resolve alert',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  note: { type: 'string' }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Alert resolved',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Alert' }
              }
            }
          },
          '400': {
            description: 'Alert is dismissed and cannot be resolved',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Error' }
              }
            }
          },
          '409': {
            description:
              'The alert already reached a terminal status (resolved or dismissed) — ' +
              'either before this request, or because a concurrent caller won the ' +
              'compare-and-swap in between. This request did not perform the transition, ' +
              'so no alert.resolved event was published on its behalf. Re-read the alert ' +
              'to see which terminal status it landed in.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Error' }
              }
            }
          }
        }
      }
    },
    '/alerts/{id}/suppress': {
      post: {
        operationId: 'suppressAlert',
        tags: ['Alerts'],
        summary: 'Suppress alert',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  until: {
                    type: 'string',
                    format: 'date-time',
                    description: 'Absolute deadline the alert stays muted until. Omit for indefinite ("Forever") suppression.'
                  }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Alert suppressed',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Alert' }
              }
            }
          }
        }
      }
    },
    '/alerts/{id}/unsuppress': {
      post: {
        operationId: 'unsuppressAlert',
        tags: ['Alerts'],
        summary: 'Lift an alert mute',
        description: 'Restores a suppressed alert to acknowledged (if it was acknowledged before the mute) or active, and clears the mute deadline. Returns 409 if the alert is not suppressed.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Alert restored',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Alert' }
              }
            }
          }
        }
      }
    },
    '/alerts/rules': {
      get: {
        operationId: 'listAlertRules',
        tags: ['Alerts'],
        summary: 'List alert rules',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { $ref: '#/components/parameters/orgIdParam' },
          { name: 'enabled', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } },
          { name: 'severity', in: 'query', schema: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] } }
        ],
        responses: {
          '200': {
            description: 'List of alert rules',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/AlertRule' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createAlertRule',
        tags: ['Alerts'],
        summary: 'Create alert rule',
        description: 'Create a new alert rule with trigger conditions and notification settings.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  orgId: { type: 'string', format: 'uuid' },
                  name: { type: 'string', minLength: 1 },
                  description: { type: 'string' },
                  enabled: { type: 'boolean', default: true },
                  severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
                  targets: { type: 'object', description: 'Target devices, sites, or groups' },
                  conditions: { type: 'object', description: 'Alert trigger conditions (metric thresholds, etc.)' },
                  cooldownMinutes: { type: 'integer', default: 15 },
                  escalationPolicyId: { type: 'string', format: 'uuid' },
                  notificationChannels: { type: 'array', items: { type: 'string', format: 'uuid' } },
                  autoResolve: { type: 'boolean', default: false }
                },
                required: ['orgId', 'name', 'severity', 'conditions']
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Rule created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AlertRule' }
              }
            }
          }
        }
      }
    },
    '/alerts/rules/{id}/active': {
      patch: {
        operationId: 'setBuiltInAlertRuleActive',
        tags: ['Alerts'],
        summary: 'Switch a built-in alert rule on or off',
        description: 'Switches a built-in system rule that Breeze raises itself (patch job failures, reboot pending too long, policy violations) on or off for its organization. Every other legacy alert rule write returns 410; author alert conditions as monitors.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { isActive: { type: 'boolean' } },
                required: ['isActive'],
                additionalProperties: false
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Rule updated',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AlertRule' } } }
          },
          '404': { description: 'Rule not found' },
          '410': { description: 'Not a built-in rule; legacy alert rule writes are retired' }
        }
      }
    },
    '/alerts/channels': {
      get: {
        operationId: 'listNotificationChannels',
        tags: ['Alerts'],
        summary: 'List notification channels',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { $ref: '#/components/parameters/orgIdParam' },
          { name: 'type', in: 'query', schema: { type: 'string', enum: ['email', 'slack', 'teams', 'webhook', 'pagerduty', 'sms'] } }
        ],
        responses: {
          '200': {
            description: 'List of channels',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/NotificationChannel' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createNotificationChannel',
        tags: ['Alerts'],
        summary: 'Create notification channel',
        description: 'Create a new notification channel (email, Slack, Teams, webhook, PagerDuty, or SMS).',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  orgId: { type: 'string', format: 'uuid' },
                  name: { type: 'string', minLength: 1 },
                  type: { type: 'string', enum: ['email', 'slack', 'teams', 'webhook', 'pagerduty', 'sms'] },
                  config: { type: 'object', description: 'Channel-specific configuration (e.g., webhookUrl, apiKey)' },
                  enabled: { type: 'boolean', default: true }
                },
                required: ['orgId', 'name', 'type', 'config']
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Channel created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/NotificationChannel' }
              }
            }
          }
        }
      }
    },
    '/alerts/channels/{id}': {
      get: {
        operationId: 'getNotificationChannel',
        tags: ['Alerts'],
        summary: 'Get one notification channel',
        description: 'Returns a channel that the channel list shows to the caller, in the same form: secret values are redacted.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'The channel',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/NotificationChannel' } } }
          },
          '404': { description: 'Notification channel not found' }
        }
      }
    },
    '/alerts/channels/{id}/test': {
      post: {
        operationId: 'testNotificationChannel',
        tags: ['Alerts'],
        summary: 'Test notification channel',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Test result',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    channelId: { type: 'string', format: 'uuid' },
                    testResult: { type: 'object' },
                    testedAt: { type: 'string', format: 'date-time' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/alerts/policies': {
      get: {
        operationId: 'listEscalationPolicies',
        tags: ['Alerts'],
        summary: 'List escalation policies',
        responses: {
          '200': {
            description: 'List of policies',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/EscalationPolicy' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createEscalationPolicy',
        tags: ['Alerts'],
        summary: 'Create escalation policy',
        responses: {
          '201': {
            description: 'Policy created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EscalationPolicy' }
              }
            }
          }
        }
      }
    },

    // ============================================
    // INCIDENT ENDPOINTS
    // ============================================
    '/incidents/{id}/status': {
      post: {
        operationId: 'changeIncidentStatus',
        tags: ['Incidents'],
        summary: 'Change the status of an incident',
        description: 'Requires alerts:write, and MFA when the MFA policy requires it. The present status again answers 200 and changes nothing. An incident is closed with POST /incidents/{id}/close.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { type: 'string', enum: ['analyzing', 'contained', 'recovering'] }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'The incident, without its timeline',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Incident' }
              }
            }
          },
          '400': { description: 'The present status does not allow this step' },
          '403': { description: 'The caller may not change alerts, or has to sign in with a second factor first' },
          '404': { description: 'Incident not found' }
        }
      }
    },
    '/incidents/{id}/notes': {
      post: {
        operationId: 'addIncidentNote',
        tags: ['Incidents'],
        summary: 'Add a note to an incident',
        description: 'Requires alerts:write, and MFA when the MFA policy requires it. The note is an entry of the timeline, with its author. Any status takes one. An incident takes up to 500 notes.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['text'],
                properties: {
                  text: { type: 'string', minLength: 1, maxLength: 4000 }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'The incident, without its timeline: read it with GET /incidents/{id}',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Incident' }
              }
            }
          },
          '400': { description: 'The text is missing or too long, or the incident has 500 notes already (INCIDENT_NOTE_LIMIT)' },
          '403': { description: 'The caller may not change alerts, or has to sign in with a second factor first' },
          '404': { description: 'Incident not found' }
        }
      }
    },
    '/incidents/{id}/close': {
      post: {
        operationId: 'closeIncident',
        tags: ['Incidents'],
        summary: 'Close an incident',
        description: 'Requires alerts:write, and MFA when the MFA policy requires it. Only a contained or recovering incident can be closed.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['summary'],
                properties: {
                  summary: { type: 'string', minLength: 3, maxLength: 15000 },
                  lessonsLearned: { type: 'string', maxLength: 15000 },
                  resolvedAt: { type: 'string', format: 'date-time' }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'The closed incident',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/IncidentWithTimeline' }
              }
            }
          },
          '400': { description: 'The incident is already closed or is not contained or recovering, the summary is missing, or resolvedAt is in the future' },
          '403': { description: 'The caller may not change alerts, or has to sign in with a second factor first' },
          '404': { description: 'Incident not found' }
        }
      }
    },

    // ============================================
    // AUTOMATION ENDPOINTS
    // ============================================
    '/automations': {
      get: {
        operationId: 'listAutomations',
        tags: ['Automations'],
        summary: 'List automations',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { $ref: '#/components/parameters/orgIdParam' },
          { name: 'enabled', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } }
        ],
        responses: {
          '200': {
            description: 'List of automations',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Automation' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createAutomation',
        tags: ['Automations'],
        summary: 'Create automation',
        responses: {
          '201': {
            description: 'Automation created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Automation' }
              }
            }
          }
        }
      }
    },
    '/automations/{id}': {
      get: {
        operationId: 'getAutomation',
        tags: ['Automations'],
        summary: 'Get automation',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Automation details with run history',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Automation' }
              }
            }
          }
        }
      },
      put: {
        operationId: 'updateAutomation',
        tags: ['Automations'],
        summary: 'Update automation',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Automation updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Automation' }
              }
            }
          }
        }
      },
      delete: {
        operationId: 'deleteAutomation',
        tags: ['Automations'],
        summary: 'Delete automation',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Automation deleted',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          }
        }
      }
    },
    '/automations/{id}/trigger': {
      post: {
        operationId: 'triggerAutomation',
        tags: ['Automations'],
        summary: 'Trigger automation',
        description: 'Manually trigger an automation run',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Automation triggered',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    message: { type: 'string' },
                    run: { $ref: '#/components/schemas/AutomationRun' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/automations/{id}/runs': {
      get: {
        operationId: 'listAutomationRuns',
        tags: ['Automations'],
        summary: 'List automation runs',
        parameters: [
          { $ref: '#/components/parameters/idParam' },
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['running', 'completed', 'failed', 'partial', 'cancelled', 'skipped'] } }
        ],
        responses: {
          '200': {
            description: 'List of runs',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/AutomationRun' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/automations/runs/{runId}/cancel': {
      post: {
        operationId: 'cancelAutomationRun',
        tags: ['Automations'],
        summary: 'Stop a running automation run',
        description: 'Stops an automation run (#3525). The run moves to `cancelled` immediately — that write is the dispatch fence, so no device that has not been dispatched yet ever will be. Devices already dispatched are asked to stop and close on their own evidence, so `devicesCancelled` only counts PROVEN stops and rises after this call returns. `execute_command` and `deploy_software` actions cannot be recalled at all and are reported in `uncancellableActions` rather than claimed stopped. Config-policy runs are out of scope and return 404.',
        parameters: [
          { name: 'runId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  graceSeconds: {
                    type: 'integer',
                    minimum: 0,
                    maximum: 30,
                    default: 5,
                    description: 'Seconds each device waits after SIGTERM before SIGKILL. No graceful phase on Windows.'
                  }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Cancellation requested. The counts describe what THIS call achieved, not that every device stopped.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    run: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        status: { type: 'string', enum: ['cancelled'] }
                      }
                    },
                    alreadyCancelling: { type: 'boolean', description: 'The run had already been cancelled; the devices were asked again.' },
                    actionsCancelled: { type: 'integer', description: 'Action rows that had never been dispatched and are now terminal.' },
                    executionsStopped: { type: 'integer', description: 'Executions PROVEN stopped: the server retracted the command before the device saw it.' },
                    executionsRequested: { type: 'integer', description: 'Executions a stop was sent to. NOT yet stopped — the device has not confirmed and may never.' },
                    executions: {
                      type: 'object',
                      description: 'Per-kind breakdown of the script-execution sweep. Exactly one bucket per execution.',
                      properties: {
                        requested: { type: 'integer' },
                        retracted: { type: 'integer' },
                        alreadyCancelling: { type: 'integer' },
                        noActionNeeded: { type: 'integer' },
                        failed: { type: 'integer' }
                      }
                    },
                    uncancellableActions: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          actionIndex: { type: 'integer' },
                          actionType: { type: 'string' },
                          reason: { type: 'string' }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '403': { description: 'Partner-wide run and the caller cannot manage partner-wide state, or the run escapes the caller\'s site allowlist' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { description: 'The run already finished on its own and cannot be relabelled cancelled' }
        }
      }
    },
    '/policies': {
      get: {
        operationId: 'listPolicies',
        tags: ['Policies'],
        summary: 'List policies',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { $ref: '#/components/parameters/orgIdParam' },
          { name: 'enforcement', in: 'query', schema: { type: 'string', enum: ['monitor', 'warn', 'enforce'] } },
          { name: 'enabled', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } }
        ],
        responses: {
          '200': {
            description: 'List of policies',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Policy' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createPolicy',
        tags: ['Policies'],
        summary: 'Create policy',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  orgId: { type: 'string', format: 'uuid' },
                  name: { type: 'string' },
                  description: { type: 'string' },
                  enabled: { type: 'boolean' },
                  targets: { type: 'object' },
                  targetType: { type: 'string', enum: ['all', 'sites', 'groups', 'tags', 'devices'] },
                  targetIds: { type: 'array', items: { type: 'string' } },
                  rules: { type: 'array', items: { type: 'object' } },
                  enforcement: { type: 'string', enum: ['monitor', 'warn', 'enforce'] },
                  enforcementLevel: { type: 'string', enum: ['monitor', 'warn', 'enforce'] },
                  checkIntervalMinutes: { type: 'integer' },
                  remediationScriptId: { type: 'string', format: 'uuid' }
                },
                required: ['name', 'rules']
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Policy created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Policy' }
              }
            }
          }
        }
      }
    },
    '/policies/compliance/stats': {
      get: {
        operationId: 'getPolicyComplianceStats',
        tags: ['Policies'],
        summary: 'Get policy compliance stats',
        parameters: [{ $ref: '#/components/parameters/orgIdParam' }],
        responses: {
          '200': {
            description: 'Policy compliance stats',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: {
                      type: 'object',
                      properties: {
                        complianceRate: { type: 'integer' },
                        complianceScore: { type: 'integer' },
                        totalPolicies: { type: 'integer' },
                        enabledPolicies: { type: 'integer' },
                        complianceOverview: { type: 'object' }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/policies/compliance/summary': {
      get: {
        operationId: 'getPolicyComplianceSummary',
        tags: ['Policies'],
        summary: 'Get policy compliance summary',
        parameters: [{ $ref: '#/components/parameters/orgIdParam' }],
        responses: {
          '200': {
            description: 'Policy compliance summary',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    totalPolicies: { type: 'integer' },
                    enabledPolicies: { type: 'integer' },
                    byEnforcement: { type: 'object' },
                    complianceOverview: { type: 'object' },
                    complianceRate: { type: 'integer' },
                    overall: { type: 'object' },
                    trend: { type: 'array', items: { type: 'object' } },
                    policies: { type: 'array', items: { type: 'object' } },
                    nonCompliantDevices: { type: 'array', items: { type: 'object' } }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/policies/{id}': {
      get: {
        operationId: 'getPolicy',
        tags: ['Policies'],
        summary: 'Get policy',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Policy',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Policy' }
              }
            }
          }
        }
      },
      put: {
        operationId: 'updatePolicy',
        tags: ['Policies'],
        summary: 'Update policy',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Updated policy',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Policy' }
              }
            }
          }
        }
      },
      patch: {
        operationId: 'patchPolicy',
        tags: ['Policies'],
        summary: 'Patch policy',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Patched policy',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Policy' }
              }
            }
          }
        }
      },
      delete: {
        operationId: 'deletePolicy',
        tags: ['Policies'],
        summary: 'Delete policy',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Policy deleted',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          }
        }
      }
    },
    '/policies/{id}/deactivate': {
      post: {
        operationId: 'deactivatePolicy',
        tags: ['Policies'],
        summary: 'Deactivate policy',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Policy deactivated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Policy' }
              }
            }
          }
        }
      }
    },
    '/policies/{id}/compliance': {
      get: {
        operationId: 'getPolicyCompliance',
        tags: ['Policies'],
        summary: 'Get policy compliance',
        parameters: [
          { $ref: '#/components/parameters/idParam' },
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['compliant', 'non_compliant', 'pending', 'error'] } },
          { name: 'orgId', in: 'query', description: 'Only the devices of this organization; read for a partner-wide configuration policy', schema: { type: 'string', format: 'uuid' } }
        ],
        responses: {
          '200': {
            description: 'Compliance status for policy',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/PolicyCompliance' } },
                    pagination: { $ref: '#/components/schemas/Pagination' },
                    overall: { type: 'object', description: 'Numbers of the results that match status; they change with the status parameter' },
                    totals: { type: 'object', description: 'Numbers of all results, whatever status asks for; configuration policies only' },
                    hasRules: { type: 'boolean', description: 'Configuration policies only' },
                    coverage: { type: 'object', description: 'Partner-wide configuration policies only. Describes the policy, not the organizations the caller sees' },
                    trend: { type: 'array', items: { type: 'object' } },
                    policies: { type: 'array', items: { type: 'object' } },
                    nonCompliantDevices: { type: 'array', items: { type: 'object' } }
                  }
                }
              }
            }
          }
        }
      }
    },
    // ============================================
    // REPORT ENDPOINTS
    // ============================================
    '/reports': {
      get: {
        operationId: 'listReports',
        tags: ['Reports'],
        summary: 'List reports',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { $ref: '#/components/parameters/orgIdParam' },
          { name: 'type', in: 'query', schema: { type: 'string', enum: ['device_inventory', 'software_inventory', 'alert_summary', 'compliance', 'performance', 'executive_summary'] } },
          { name: 'schedule', in: 'query', schema: { type: 'string', enum: ['one_time', 'daily', 'weekly', 'monthly'] } }
        ],
        responses: {
          '200': {
            description: 'List of reports',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Report' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'createReport',
        tags: ['Reports'],
        summary: 'Create report',
        responses: {
          '201': {
            description: 'Report created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Report' }
              }
            }
          }
        }
      }
    },
    '/reports/generate': {
      post: {
        operationId: 'generateAdHocReport',
        tags: ['Reports'],
        summary: 'Generate ad-hoc report',
        description: 'Generate a report immediately without saving the configuration',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: ['device_inventory', 'software_inventory', 'alert_summary', 'compliance', 'performance', 'executive_summary'] },
                  config: { type: 'object' },
                  format: { type: 'string', enum: ['csv', 'pdf', 'excel'], default: 'csv' },
                  orgId: { type: 'string', format: 'uuid' }
                },
                required: ['type']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Report data',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    type: { type: 'string' },
                    format: { type: 'string' },
                    generatedAt: { type: 'string', format: 'date-time' },
                    data: { type: 'object' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/reports/{id}/generate': {
      post: {
        operationId: 'generateSavedReport',
        tags: ['Reports'],
        summary: 'Generate saved report',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Report generation started',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    message: { type: 'string' },
                    runId: { type: 'string', format: 'uuid' },
                    status: { type: 'string' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/reports/runs': {
      get: {
        operationId: 'listReportRuns',
        tags: ['Reports'],
        summary: 'List report runs',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { name: 'reportId', in: 'query', schema: { type: 'string', format: 'uuid' } },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['pending', 'running', 'completed', 'failed'] } }
        ],
        responses: {
          '200': {
            description: 'List of report runs',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/ReportRun' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/reports/data/device-inventory': {
      get: {
        operationId: 'getDeviceInventoryData',
        tags: ['Reports'],
        summary: 'Get device inventory data',
        parameters: [
          { $ref: '#/components/parameters/orgIdParam' },
          { name: 'siteId', in: 'query', schema: { type: 'string', format: 'uuid' } }
        ],
        responses: {
          '200': {
            description: 'Device inventory data',
            content: {
              'application/json': {
                schema: { type: 'object' }
              }
            }
          }
        }
      }
    },

    // ============================================
    // REMOTE ACCESS ENDPOINTS
    // ============================================
    '/remote/sessions': {
      get: {
        operationId: 'listRemoteSessions',
        tags: ['Remote'],
        summary: 'List remote sessions',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { name: 'deviceId', in: 'query', schema: { type: 'string', format: 'uuid' } },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['pending', 'connecting', 'active', 'disconnected', 'failed'] } },
          { name: 'type', in: 'query', schema: { type: 'string', enum: ['terminal', 'desktop', 'file_transfer'] } },
          { name: 'includeEnded', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } }
        ],
        responses: {
          '200': {
            description: 'List of sessions',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/RemoteSession' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        operationId: 'initiateRemoteSession',
        tags: ['Remote'],
        summary: 'Initiate remote session',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  deviceId: { type: 'string', format: 'uuid' },
                  type: { type: 'string', enum: ['terminal', 'desktop', 'file_transfer'] }
                },
                required: ['deviceId', 'type']
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Session created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RemoteSession' }
              }
            }
          },
          '429': { $ref: '#/components/responses/TooManyRequests' }
        }
      }
    },
    '/remote/sessions/{id}': {
      get: {
        operationId: 'getRemoteSession',
        tags: ['Remote'],
        summary: 'Get session details',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Session details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RemoteSession' }
              }
            }
          }
        }
      }
    },
    '/remote/sessions/{id}/offer': {
      post: {
        operationId: 'submitWebRtcOffer',
        tags: ['Remote'],
        summary: 'Submit WebRTC offer',
        description: 'Submit WebRTC SDP offer from client',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  offer: { type: 'string' }
                },
                required: ['offer']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Offer submitted',
            content: {
              'application/json': {
                schema: { type: 'object' }
              }
            }
          }
        }
      }
    },
    '/remote/sessions/{id}/ice': {
      post: {
        operationId: 'addIceCandidate',
        tags: ['Remote'],
        summary: 'Add ICE candidate',
        description: 'Trickles a viewer ICE candidate gathered after the offer: stored against the session\'s current start and relayed to the agent hosting it.',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'ICE candidate added',
            content: {
              'application/json': {
                schema: { type: 'object' }
              }
            }
          }
        }
      }
    },
    '/remote/sessions/{id}/end': {
      post: {
        operationId: 'endRemoteSession',
        tags: ['Remote'],
        summary: 'End session',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Session ended',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RemoteSession' }
              }
            }
          }
        }
      }
    },
    '/remote/devices/{deviceId}/active-sessions': {
      get: {
        operationId: 'listDeviceActiveRemoteSessions',
        tags: ['Remote'],
        summary: 'List live remote sessions on a device (all users)',
        description:
          'Informational: who is connected to the device right now (remote sessions plus live VNC tunnels; empty while the device is offline or its heartbeat is stale). Same org/site gate as starting a session. ' +
          'Returns no session or user ids. Colleague emails are null unless the caller holds users:read.',
        parameters: [
          { name: 'deviceId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }
        ],
        responses: {
          '200': {
            description: 'Live sessions on the device, ordered by creation time, newest first (max 50 rows)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          type: { type: 'string', enum: ['terminal', 'desktop', 'file_transfer', 'vnc'] },
                          status: { type: 'string', enum: ['pending', 'connecting', 'active'] },
                          elapsedSeconds: { type: 'integer', description: 'Server-computed seconds since the session was opened' },
                          isCurrentUser: { type: 'boolean' },
                          userKey: { type: 'integer', description: 'Opaque per-response key, one per distinct user (not a user id)' },
                          user: {
                            type: 'object',
                            properties: {
                              name: { type: 'string', nullable: true },
                              email: { type: 'string', nullable: true }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': {
            description: 'code ACCESS_DENIED: the device is outside the caller\'s site allowlist. code MFA_REQUIRED: the caller must complete MFA. No code: the caller lacks remote:access or devices:read, or the token scope is not allowed.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    // ============================================
    // AGENT ENDPOINTS
    // ============================================
    '/agents/enroll': {
      post: {
        operationId: 'enrollAgent',
        tags: ['Agents'],
        summary: 'Enroll agent',
        description: 'Register a new agent with an enrollment key',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/EnrollmentRequest' }
            }
          }
        },
        responses: {
          '201': {
            description: 'Agent enrolled',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EnrollmentResponse' }
              }
            }
          },
          '401': {
            description: 'Invalid enrollment key',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Error' }
              }
            }
          }
        }
      }
    },
    '/agents/{id}/heartbeat': {
      post: {
        operationId: 'agentHeartbeat',
        tags: ['Agents'],
        summary: 'Agent heartbeat',
        description: 'Send heartbeat with metrics and receive pending commands',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Agent ID' }
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/HeartbeatRequest' }
            }
          }
        },
        responses: {
          '200': {
            description: 'Heartbeat processed',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/HeartbeatResponse' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/agents/{id}/commands/{commandId}/result': {
      post: {
        operationId: 'submitCommandResult',
        tags: ['Agents'],
        summary: 'Submit command result',
        description: 'Report the result of a command execution',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'commandId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  status: { type: 'string', enum: ['completed', 'failed', 'timeout'] },
                  exitCode: { type: 'integer' },
                  stdout: { type: 'string' },
                  stderr: { type: 'string' },
                  durationMs: { type: 'integer' },
                  error: { type: 'string' }
                },
                required: ['status', 'durationMs']
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Result recorded',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          }
        }
      }
    },
    '/agents/{id}/config': {
      get: {
        operationId: 'getAgentConfig',
        tags: ['Agents'],
        summary: 'Get agent config',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
        ],
        responses: {
          '200': {
            description: 'Agent configuration',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    heartbeatIntervalSeconds: { type: 'integer' },
                    metricsCollectionIntervalSeconds: { type: 'integer' },
                    enabledCollectors: { type: 'array', items: { type: 'string' } }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/agents/{id}/hardware': {
      put: {
        operationId: 'updateAgentHardware',
        tags: ['Agents'],
        summary: 'Update hardware info',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/AgentHardwareReport' }
            }
          }
        },
        responses: {
          '200': {
            description: 'Hardware info updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          }
        }
      }
    },

    // ============================================
    // MTLS ENDPOINTS
    // ============================================
    '/agents/renew-cert': {
      post: {
        operationId: 'renewMtlsCert',
        tags: ['Agents'],
        summary: 'Renew mTLS client certificate',
        description: 'Request a new mTLS client certificate. This endpoint is excluded from mTLS WAF rules.',
        responses: {
          '200': {
            description: 'New certificate issued',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    mtls: { $ref: '#/components/schemas/MtlsCertificate' }
                  }
                }
              }
            }
          },
          '401': {
            description: 'Invalid credentials',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Error' }
              }
            }
          },
          '403': {
            description: 'Device is quarantined or decommissioned',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    error: { type: 'string' },
                    quarantined: { type: 'boolean' }
                  },
                  required: ['error', 'quarantined']
                }
              }
            }
          }
        }
      }
    },
    '/agents/quarantined': {
      get: {
        operationId: 'listQuarantinedDevices',
        tags: ['Agents'],
        summary: 'List quarantined devices',
        description: 'List quarantined devices in the authenticated user\'s org scope.',
        responses: {
          '200': {
            description: 'Quarantined devices',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    devices: { type: 'array', items: { $ref: '#/components/schemas/QuarantinedDevice' } }
                  }
                }
              }
            }
          },
          '401': { $ref: '#/components/responses/Unauthorized' }
        }
      }
    },
    '/agents/{id}/approve': {
      post: {
        operationId: 'approveQuarantinedDevice',
        tags: ['Agents'],
        summary: 'Approve quarantined device',
        description: 'Approve a quarantined device. Sets status to online and asks the device to renew its own mTLS certificate; no certificate or key is returned.',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' }, description: 'Device UUID' }
        ],
        responses: {
          '200': {
            description: 'Device approved',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    certificateRenewalRequested: {
                      type: 'boolean',
                      example: true,
                      description: 'The device replaces its certificate through its own renewal'
                    }
                  }
                }
              }
            }
          },
          '400': {
            description: 'Device is not quarantined',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Error' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/agents/{id}/deny': {
      post: {
        operationId: 'denyQuarantinedDevice',
        tags: ['Agents'],
        summary: 'Deny quarantined device',
        description: 'Deny a quarantined device. Sets status to decommissioned.',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' }, description: 'Device UUID' }
        ],
        responses: {
          '200': {
            description: 'Device denied',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Success' }
              }
            }
          },
          '400': {
            description: 'Device is not quarantined',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Error' }
              }
            }
          },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },
    '/agents/org/{orgId}/settings/mtls': {
      patch: {
        operationId: 'updateMtlsSettings',
        tags: ['Organizations'],
        summary: 'Update mTLS settings',
        description: 'Update mTLS certificate settings for an organization.',
        parameters: [
          { name: 'orgId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' }, description: 'Organization UUID' }
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/MtlsSettings' }
            }
          }
        },
        responses: {
          '200': {
            description: 'Settings updated',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    settings: { $ref: '#/components/schemas/MtlsSettings' }
                  }
                }
              }
            }
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '404': { $ref: '#/components/responses/NotFound' }
        }
      }
    },

    // ============================================
    // AUDIT ENDPOINTS
    // ============================================
    '/audit/logs': {
      get: {
        operationId: 'queryAuditLogs',
        tags: ['Audit'],
        summary: 'Query audit logs',
        parameters: [
          { $ref: '#/components/parameters/pageParam' },
          { $ref: '#/components/parameters/limitParam' },
          { name: 'actorId', in: 'query', schema: { type: 'string', format: 'uuid' } },
          { name: 'actorType', in: 'query', schema: { type: 'string', enum: [...ACTOR_TYPES] } },
          { name: 'action', in: 'query', schema: { type: 'string' } },
          { name: 'resourceType', in: 'query', schema: { type: 'string' } },
          { name: 'resourceId', in: 'query', schema: { type: 'string', format: 'uuid' } },
          { name: 'from', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'to', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'result', in: 'query', schema: { type: 'string', enum: [...AUDIT_RESULTS] } }
        ],
        responses: {
          '200': {
            description: 'Audit logs',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/AuditLog' } },
                    pagination: { $ref: '#/components/schemas/Pagination' }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/audit/logs/export': {
      get: {
        operationId: 'exportAuditLogs',
        tags: ['Audit'],
        summary: 'Export audit logs',
        parameters: [
          { name: 'format', in: 'query', schema: { type: 'string', enum: ['json', 'csv'], default: 'json' } },
          { name: 'from', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'to', in: 'query', schema: { type: 'string', format: 'date-time' } }
        ],
        responses: {
          '200': {
            description: 'Exported audit logs, newest first. The last CSV column is `correction`: `not_saved` or `unknown` on an '
              + 'entry whose request did not save its changes, `corrects <id>` on the entry that says so, empty on every other. '
              + 'It is sent whenever `action` or `result` is exported, and is also the last key of JSON rows with chosen columns. '
              + 'JSON rows without chosen columns have `correction` and `corrects` as in AuditLog.',
            content: {
              'application/json': {
                schema: { type: 'object' }
              },
              'text/csv': {
                schema: { type: 'string' }
              }
            }
          }
        }
      }
    },
    '/audit/summary': {
      get: {
        operationId: 'getAuditSummary',
        tags: ['Audit'],
        summary: 'Get activity summary',
        parameters: [
          { name: 'from', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'to', in: 'query', schema: { type: 'string', format: 'date-time' } }
        ],
        responses: {
          '200': {
            description: 'Activity summary',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    totalActions: { type: 'integer' },
                    byAction: { type: 'object' },
                    byActor: { type: 'array', items: { type: 'object' } },
                    byResource: { type: 'object' },
                    recentActivity: { type: 'array', items: { type: 'object' } }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/audit/logs/{id}': {
      get: {
        operationId: 'getAuditLogEntry',
        tags: ['Audit'],
        summary: 'Get audit log entry',
        parameters: [{ $ref: '#/components/parameters/idParam' }],
        responses: {
          '200': {
            description: 'Audit log entry',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AuditLog' }
              }
            }
          }
        }
      }
    }
  }
} as const;

export type OpenApiSpec = typeof openApiSpec;
