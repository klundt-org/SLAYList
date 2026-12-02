// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

// Event Grid module — system topic on the storage account with a system-assigned
// managed identity (for future SAS-less subscription delivery) + diagnostic setting
// streaming into LAW per D24.
//
// Sprint 7.1 (D5 chain, first link): the BlobCreated -> transcode-jobs queue subscription,
// delivered with the system topic's OWN managed identity (no SAS, no account key — the D25
// split-auth discipline applied to Event Grid), plus that identity's send-only RBAC role on the
// storage account. Deferred from Sprint 1.5 until a real consumer existed.

@description('Azure region.')
param location string

@description('Common tag set.')
param tags object

@description('Event Grid system topic name (from naming module).')
param egstName string

@description('Storage account resource ID — the source for BlobCreated events.')
param storageId string

@description('Log Analytics workspace resource ID — diagnostic sink.')
param lawId string

@description('Diagnostic setting name (from naming module).')
param diagEgstName string

@description('Storage account name (the source account, which also holds the work queue).')
param storageName string

@description('Transcode work-queue name (from the storage module) — the subscription destination.')
param transcodeQueueName string

@description('Raw-upload container name — only blobs created here become transcode jobs.')
param rawContainerName string = 'raw-uploads'

// Built-in role: Storage Queue Data Message Sender (add messages only — cannot read/delete).
var queueMessageSenderRoleId = 'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a'

resource egst 'Microsoft.EventGrid/systemTopics@2024-06-01-preview' = {
  name: egstName
  location: location
  tags: tags
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    source: storageId
    topicType: 'Microsoft.Storage.StorageAccounts'
  }
}

// Diagnostic setting — fourth feeder leg into LAW per D24
resource diagEgst 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: egst
  name: diagEgstName
  properties: {
    workspaceId: lawId
    // System topics (sourced from Azure resources directly) support only DeliveryFailures —
    // PublishFailures + DataPlaneRequests are custom-topic-only categories. Verified against
    // dev's actual diag setting via `az monitor diagnostic-settings categories list`.
    logs: [
      {
        category: 'DeliveryFailures'
        enabled: true
      }
    ]
    metrics: [
      {
        category: 'AllMetrics'
        enabled: true
      }
    ]
  }
}

// --- Sprint 7.1: send-only RBAC for the topic's MI, on the storage account ---
// ACCOUNT scope, not queue scope — verified 2026-12-01: Event Grid pre-validates MI delivery
// against the destination's `resourceId` (the storage ACCOUNT) when the subscription is created,
// and a queue-scoped assignment fails that check ("Managed Identity Authorization Error"), even
// after propagation. The role is still send-only (add messages; cannot read, peek or delete).
resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageName
}

resource egstQueueSender 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storageAccount
  name: guid(storageAccount.id, egst.id, queueMessageSenderRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', queueMessageSenderRoleId)
    principalId: egst.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// --- Sprint 7.1: BlobCreated in raw-uploads -> transcode-jobs queue (D5) ---
resource rawToQueue 'Microsoft.EventGrid/systemTopics/eventSubscriptions@2024-06-01-preview' = {
  parent: egst
  name: 'raw-created-to-transcode-queue'
  dependsOn: [egstQueueSender] // the MI must be able to send before the first delivery
  properties: {
    eventDeliverySchema: 'EventGridSchema'
    filter: {
      includedEventTypes: ['Microsoft.Storage.BlobCreated'] // not deletes / tier changes
      subjectBeginsWith: '/blobServices/default/containers/${rawContainerName}/' // not finished/ or table-backups/
    }
    deliveryWithResourceIdentity: {
      identity: {
        type: 'SystemAssigned'
      }
      destination: {
        endpointType: 'StorageQueue'
        properties: {
          resourceId: storageAccount.id
          queueName: transcodeQueueName
          // -1 = never expire. A job must never vanish silently (a song would sit in `processing`
          // forever); the consumer's dequeue-count -> poison-queue path (Sprint 7.2, D6) ends it.
          queueMessageTimeToLiveInSeconds: -1
        }
      }
    }
    retryPolicy: {
      maxDeliveryAttempts: 30 // Event Grid -> queue delivery retries (platform default)
      eventTimeToLiveInMinutes: 1440
    }
  }
}

// Outputs
output egstId string = egst.id
output egstName string = egst.name
output egstPrincipalId string = egst.identity.principalId
