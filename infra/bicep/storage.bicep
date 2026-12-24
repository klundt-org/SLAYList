// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

// Storage module — single account holding blobs (raw-uploads + finished + _test-artifacts),
// the Songs table, the family tables (People/Families/FamilyMembers, Sprint 11.1), and the
// work + poison queues. Plus three diagnostic settings (blob/table/queue)
// streaming into the LAW per D24.
//
// Decisions referenced:
//   D6  — hand-rolled DLQ: explicit work-queue + poison-queue pair
//   D17 — public-repo hygiene (no real names in this file)
//   D24 — three storage-service diag settings as separate feeder legs
//   D28 — raw-uploads is the canonical archive; no deletion-class lifecycle rule
//   D33 — soft-delete + versioning on blobs (kid-friendly safety net)
//   D38 — publicNetworkAccess stays Enabled; auth is the real boundary

@description('Azure region (full name, e.g. eastus2).')
param location string

@description('Common tag set.')
param tags object

@description('Storage account name (from naming module — already length-validated to ≤24).')
param storageName string

@description('Log Analytics workspace resource ID, for diagnostic-setting routing.')
param lawId string

@description('Diagnostic setting names (from naming module).')
param diagBlobName string
param diagTableName string
param diagQueueName string

@description('Origins allowed to fetch() finished audio for the device cache (Sprint 8.2, D53), i.e. the app https origin(s). Empty = no CORS rule.')
param playbackCorsOrigins array = []

// --- Storage account ---
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  tags: tags
  sku: {
    name: 'Standard_LRS' // D-cost: LRS is enough for dev; prod can override at Sprint 9.1
  }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowSharedKeyAccess: true // D25: SWA managed-functions API uses connection-string auth
    publicNetworkAccess: 'Enabled' // D38: auth is the real boundary; no PE in dev
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: 'Allow'
    }
  }
}

// --- Blob service: enable soft-delete + versioning per D33 ---
resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    // 30-day retention matches the live dev account (Sprint 1.3). This is a data-safety
    // floor — never lower it; a smaller window shrinks the kids'-songs recovery period.
    deleteRetentionPolicy: {
      enabled: true
      days: 30
    }
    containerDeleteRetentionPolicy: {
      enabled: true
      days: 30
    }
    isVersioningEnabled: true
    // Sprint 8.2 (D53): the player fetch()es a song through its signed link to keep it on the
    // device. Read-only methods from the app's own origin only. CORS is not access control: the
    // container stays private and every request still needs a valid signed link (D22/D52).
    cors: {
      corsRules: empty(playbackCorsOrigins) ? [] : [
        {
          allowedOrigins: playbackCorsOrigins
          allowedMethods: ['GET', 'HEAD']
          allowedHeaders: ['range']
          exposedHeaders: ['content-length', 'content-type', 'etag']
          maxAgeInSeconds: 3600
        }
      ]
    }
    // changeFeed deliberately not set — dev never enabled it; leaving it unmanaged keeps
    // the what-if diff against dev clean.
  }
}

// Three containers per Sprint 1.3 + D33:
//   raw-uploads   — D28 canonical archive (kids' original creations)
//   finished      — transcoded derivatives, regeneratable
//   table-backups — D33 nightly Table Storage JSON exports (same-account, separate container)
var containerNames = [
  'raw-uploads'
  'finished'
  'table-backups'
]

resource containers 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = [for c in containerNames: {
  parent: blobService
  name: c
  properties: {
    publicAccess: 'None'
  }
}]

// --- Lifecycle: prune nightly table backups after 30 days (Sprint 4.4, D33) ---
// This BACKUP-pruning rule is scoped to the `table-backups/` prefix ONLY, and is explicitly allowed
// by D33 (it deletes old *backups*, not source data). It does NOT and must NOT touch `raw-uploads`
// (D28 forbids any deletion-class rule there — the kids' originals are the canonical archive) or
// `finished`. 30 days matches the blob soft-delete window for one recovery number to remember.
resource backupLifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'prune-table-backups-30d'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: ['blockBlob']
              prefixMatch: ['table-backups/']
            }
            actions: {
              baseBlob: {
                delete: {
                  daysAfterModificationGreaterThan: 30
                }
              }
            }
          }
        }
      ]
    }
  }
}

// --- Table service: Songs table ---
resource tableService 'Microsoft.Storage/storageAccounts/tableServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {}
}

resource songsTable 'Microsoft.Storage/storageAccounts/tableServices/tables@2023-05-01' = {
  parent: tableService
  name: 'Songs'
  properties: {}
}

// --- Sprint 11.1 (D54/D56): family tables. App data, so they live beside Songs in this env's own
// account (dev and prod never share data). People = who has signed in; Families = the family;
// FamilyMembers = Parent/Guardian or kid, invited or active.
resource familyTables 'Microsoft.Storage/storageAccounts/tableServices/tables@2023-05-01' = [
  for name in ['People', 'Families', 'FamilyMembers']: {
    parent: tableService
    name: name
    properties: {}
  }
]

// --- Queue service: work + poison pair (D6 hand-rolled DLQ) ---
resource queueService 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {}
}

resource transcodeQueue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  parent: queueService
  name: 'transcode-jobs'
  properties: {}
}

resource transcodePoisonQueue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  parent: queueService
  name: 'transcode-jobs-poison'
  properties: {}
}

// --- Diagnostic settings: three feeder legs into LAW per D24 ---
// Scope is the *service* sub-resource, not the storage account; that's the only way
// to get StorageRead/StorageWrite/StorageDelete logs per service.
//
// D40: the StorageRead/Write/Delete log categories are kept ON deliberately (interim posture).
// They record object keys, and blob names embed title-slugs (a D32 PII surface), but LAW is
// family-admin-scoped (inside the trust boundary) and the audit value is real. The PERMANENT
// fix is owned by Sprint 5.2 (the Sprint 1.3 Finding F2 backlog item): change the blob filename
// to {shortid}_{timestamp} with the title in blob metadata, so the slug leaves the object key
// at the source and these logs can stay ON without leaking PII. Do not trim these to
// metrics-only without re-reading D40 — that's only the emergency fallback if a trigger fires
// before Sprint 5.2. Hard rule: no real upload ships (Epic 5) with categories ON and the slug
// still in the object key.
resource diagBlob 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: blobService
  name: diagBlobName
  properties: {
    workspaceId: lawId
    logs: [
      {
        category: 'StorageRead'
        enabled: true
      }
      {
        category: 'StorageWrite'
        enabled: true
      }
      {
        category: 'StorageDelete'
        enabled: true
      }
    ]
    metrics: [
      {
        category: 'Transaction'
        enabled: true
      }
    ]
  }
}

resource diagTable 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: tableService
  name: diagTableName
  properties: {
    workspaceId: lawId
    logs: [
      {
        category: 'StorageRead'
        enabled: true
      }
      {
        category: 'StorageWrite'
        enabled: true
      }
      {
        category: 'StorageDelete'
        enabled: true
      }
    ]
    metrics: [
      {
        category: 'Transaction'
        enabled: true
      }
    ]
  }
}

resource diagQueue 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: queueService
  name: diagQueueName
  properties: {
    workspaceId: lawId
    logs: [
      {
        category: 'StorageRead'
        enabled: true
      }
      {
        category: 'StorageWrite'
        enabled: true
      }
      {
        category: 'StorageDelete'
        enabled: true
      }
    ]
    metrics: [
      {
        category: 'Transaction'
        enabled: true
      }
    ]
  }
}

// Outputs consumed by Event Grid + Container App modules
output storageId string = storage.id
output storageName string = storage.name
output blobEndpoint string = storage.properties.primaryEndpoints.blob
output queueEndpoint string = storage.properties.primaryEndpoints.queue
output transcodeQueueName string = transcodeQueue.name
output poisonQueueName string = transcodePoisonQueue.name
output tableEndpoint string = storage.properties.primaryEndpoints.table
// Sensitive: account key NOT output. Retrieve post-deploy via:
//   az storage account keys list -n <name> -g <rg>
// (per D17/D37 hygiene — keep secrets out of deploy outputs).
