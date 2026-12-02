// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

// Container App module — Container App Environment (LAW-linked per D24) + Container App
// running the transcoder, with a system-assigned managed identity and two
// RBAC role assignments scoped to the storage account (D25 runtime auth), matching the
// live dev MI as provisioned in Sprint 1.4:
//   - Storage Blob Data Contributor  (read raw, write finished)
//   - Storage Table Data Contributor (flip the Songs record to `ready` on completion)
//
// Sprint 6.1 replaced the placeholder image with the real transcoder, and added the azure-queue
// SCALE RULE (+ Storage Queue Data Reader on the work queue, for KEDA to read its length) — without
// any scale rule KEDA has no trigger and the revision ran pinned at max scale (always-on), breaking
// D4 scale-to-zero. The Event Grid → queue subscription landed in Sprint 7.1 (eventgrid.bicep); Sprint 7.2
// adds the consumer's dequeue RBAC (Storage Queue Data Message Processor).

@description('Azure region (full name).')
param location string

@description('Common tag set.')
param tags object

@description('Container App Environment name (from naming module).')
param caeName string

@description('Container App name (from naming module).')
param caName string

@description('Container App SHELL image reference (the bootstrap default). Since Sprint 6.0 the RUNNING image is a CD-managed artifact: deploy-transcoder-dev.yml pushes to GHCR and pins the Container App to an immutable DIGEST via `az containerapp update`, so the live digest legitimately differs from this moving :dev tag (D39 impl. note — Bicep owns the shell, CD owns the image, like Epic 2 owns the SWA shell vs. its site content). This default is what a fresh deploy (incl. prod, Sprint 9.1) bootstraps with before its first CD run.')
param containerAppImage string = 'ghcr.io/klundt-org/slaylist-transcoder:dev'

@description('Storage account name — for RBAC scope (same RG as this deployment).')
param storageName string

@description('Transcode work-queue name (from the storage module) — the scale-from-zero trigger (D4/D6).')
param transcodeQueueName string

@description('Poison (dead-letter) queue name (from the storage module) — D6 hand-rolled DLQ.')
param poisonQueueName string

@description('Transcode attempts before a job is dead-lettered to the poison queue (D6, Sprint 7.2).')
param maxAttempts int = 5

@description('Log Analytics workspace name — for CAE log-ingestion key lookup (same RG).')
param lawName string

@description('Application Insights name (same RG) — its connection string is wired into the transcoder as a Container App SECRET (D24 sink), resolved in-template and never emitted as an output.')
param appInsightsName string

// --- Sizing (parameterized so prod can run a tier or two above dev without forking the
//     template — D39 "same templates, parameter substitution"). Defaults are the live dev
//     values, so dev stays byte-identical and the drift-check stays CLEAN. ---
@description('Container vCPU. Consumption-profile locks the pair to 1 vCPU : 2 GiB, so memory is DERIVED below from this single value (you cannot pick an invalid pair). dev default 0.25; prod typically a tier or two up (e.g. 0.5 or 1.0). ffmpeg is CPU-bound, so this is the lever that speeds transcodes.')
@allowed([
  '0.25'
  '0.5'
  '0.75'
  '1.0'
  '1.25'
  '1.5'
  '1.75'
  '2.0'
])
param containerCpu string = '0.25'

@description('Scale ceiling (max concurrent replicas). minReplicas stays 0 for scale-to-zero per D4 (idle ~= free), so this is the only scale knob. dev default 1; prod may want 2-3 for concurrent transcodes.')
@minValue(1)
@maxValue(30)
param maxReplicas int = 1

// Memory is derived from vCPU to guarantee a valid Consumption-profile pair (Gi = 2 x vCPU).
// Keyed by the same @allowed set above; an unmapped value fails fast at deploy.
var cpuToMemory = {
  '0.25': '0.5Gi'
  '0.5': '1Gi'
  '0.75': '1.5Gi'
  '1.0': '2Gi'
  '1.25': '2.5Gi'
  '1.5': '3Gi'
  '1.75': '3.5Gi'
  '2.0': '4Gi'
}
var containerMemory = cpuToMemory[containerCpu]

// Same-RG existing-resource lookups (CAE needs LAW's customerId + sharedKey explicitly;
// RBAC needs storage as the scope target).
resource lawRef 'Microsoft.OperationalInsights/workspaces@2022-10-01' existing = {
  name: lawName
}

resource storageRef 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageName
}

resource transcodeQueueRef 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' existing = {
  name: '${storageName}/default/${transcodeQueueName}'
}

resource appInsightsRef 'Microsoft.Insights/components@2020-02-02' existing = {
  name: appInsightsName
}

// --- Container App Environment ---
resource cae 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: caeName
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: lawRef.properties.customerId
        sharedKey: lawRef.listKeys().primarySharedKey
      }
    }
    zoneRedundant: false // dev: single-zone fine; prod can override
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
  }
}

// --- Container App (the transcoder; real image since Sprint 6.1) ---
// API 2025-01-01 (not 2024-03-01 like the CAE): the first GA version whose azureQueue scale rule
// accepts `accountName` + `identity` — i.e. KEDA authenticates with the app's MI, no connection
// string (D25).
resource containerApp 'Microsoft.App/containerApps@2025-01-01' = {
  name: caName
  location: location
  tags: tags
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    managedEnvironmentId: cae.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: null // no inbound HTTP; queue-driven only
      // Sprint 6.1: the App Insights connection string (D24 telemetry sink) as a Container App
      // secret, read from the App Insights resource at deploy time — never in the repo, the image,
      // or a Bicep output. NOT a storage credential: storage stays MI + RBAC only (D25).
      secrets: [
        {
          name: 'appinsights-connection-string'
          value: appInsightsRef.properties.ConnectionString
        }
      ]
    }
    template: {
      containers: [
        {
          name: 'transcoder'
          image: containerAppImage
          resources: {
            // CPU/memory from the parameterized sizing above (dev default 0.25 vCPU / 0.5 GiB;
            // prod can pass a higher tier). Memory is derived to the valid Consumption pair.
            cpu: json(containerCpu)
            memory: containerMemory
          }
          // Sprint 6.1 — the real transcoder's env. Storage auth is MI + RBAC per D25: only the
          // account NAME is passed (to build the blob/table endpoints); there is NO storage
          // connection string / key anywhere on this app. Sprint 7.2 adds the queue consumer's
          // settings (work + poison queue names, max attempts). Epic 6's manual one-shot trigger
          // (TRANSCODE_ONESHOT_BLOB) is retired (D50 note) — it was never in Bicep.
          env: [
            {
              name: 'STORAGE_ACCOUNT_NAME'
              value: storageName
            }
            {
              name: 'TRANSCODE_QUEUE_NAME'
              value: transcodeQueueName
            }
            {
              name: 'TRANSCODE_POISON_QUEUE_NAME'
              value: poisonQueueName
            }
            {
              name: 'TRANSCODE_MAX_ATTEMPTS'
              value: string(maxAttempts)
            }
            {
              name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
              secretRef: 'appinsights-connection-string'
            }
          ]
        }
      ]
      scale: {
        minReplicas: 0 // scale-to-zero per D4 (idle ~= free) — kept for dev AND prod
        maxReplicas: maxReplicas // parameterized; dev default 1, prod may raise
        // Platform defaults, pinned explicitly: API 2025-01-01 reads them back, so leaving them
        // unset makes every what-if/drift-check show a spurious delete.
        pollingInterval: 30 // seconds between KEDA queue-length checks
        cooldownPeriod: 300 // seconds after the last job before scaling back to 0
        // The scale-from-zero trigger (ARCHITECTURE "the queue wakes the Container App from zero").
        // REQUIRED for D4: with NO rule, KEDA's ScaledObject has no triggers and the revision runs
        // pinned at maxReplicas forever (observed Sprint 6.1: "RunningAtMaxScale"). Empty queue -> 0.
        // Auth = the app's system MI (D25) + the Queue Data Reader assignment below.
        rules: [
          {
            name: 'transcode-queue'
            azureQueue: {
              accountName: storageName
              queueName: transcodeQueueName
              queueLength: 1 // one replica per pending job (bounded by maxReplicas)
              identity: 'system'
            }
          }
        ]
      }
    }
  }
}

// --- RBAC: Storage Blob Data Contributor on the storage account ---
// Built-in role ID: ba92f5b4-2d11-453d-a403-e96b0029c9fe
var blobDataContributorRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
)

resource blobDataContributorAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storageRef
  name: guid(storageRef.id, containerApp.id, blobDataContributorRoleId)
  properties: {
    roleDefinitionId: blobDataContributorRoleId
    principalId: containerApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// --- RBAC: Storage Table Data Contributor on the storage account ---
// Built-in role ID: 0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3
// Matches the live dev Container App MI (Sprint 1.4): the transcoder updates the Songs
// table record to `ready` on completion, so it needs table data-plane write access.
//
// (The consumer's queue roles — Message Processor on the work queue, Message Sender on the
// poison queue — are at the end of this module, Sprint 7.2.)
var tableDataContributorRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
)

resource tableDataContributorAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storageRef
  name: guid(storageRef.id, containerApp.id, tableDataContributorRoleId)
  properties: {
    roleDefinitionId: tableDataContributorRoleId
    principalId: containerApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// --- RBAC: Storage Queue Data Reader on the WORK QUEUE only (Sprint 6.1) ---
// Built-in role ID: 19e7f393-937e-4f77-808e-94535e297925
// For the KEDA azure-queue scale rule to read the queue length under the app's MI (D25 — no
// connection string). Read-only and scoped to the one queue (least privilege). The consumer's
// dequeue/delete rights are the Message Processor assignment below (Sprint 7.2).
var queueDataReaderRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '19e7f393-937e-4f77-808e-94535e297925'
)

resource queueDataReaderAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: transcodeQueueRef
  name: guid(transcodeQueueRef.id, containerApp.id, queueDataReaderRoleId)
  properties: {
    roleDefinitionId: queueDataReaderRoleId
    principalId: containerApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// --- RBAC (Sprint 7.2): the queue CONSUMER, least privilege, each scoped to one queue ---
// Storage Queue Data Message Processor (8a0f0c08-…): peek / receive / delete on the WORK queue.
var queueMessageProcessorRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '8a0f0c08-91a1-4084-bc3d-661d67233fed'
)

resource queueMessageProcessorAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: transcodeQueueRef
  name: guid(transcodeQueueRef.id, containerApp.id, queueMessageProcessorRoleId)
  properties: {
    roleDefinitionId: queueMessageProcessorRoleId
    principalId: containerApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// Storage Queue Data Message Sender (c6a89b2d-…): add-only on the POISON queue (dead-letter, D6).
var queueMessageSenderRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a'
)

resource poisonQueueRef 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' existing = {
  name: '${storageName}/default/${poisonQueueName}'
}

resource poisonQueueSenderAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: poisonQueueRef
  name: guid(poisonQueueRef.id, containerApp.id, queueMessageSenderRoleId)
  properties: {
    roleDefinitionId: queueMessageSenderRoleId
    principalId: containerApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// Outputs
output caeId string = cae.id
output containerAppId string = containerApp.id
output containerAppPrincipalId string = containerApp.identity.principalId
