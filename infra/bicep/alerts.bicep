// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

// Alerts module (Sprint 7.2, D24) — "failures are observable, not silent", now that transcodes run
// automatically from the queue. Separate module (not observability.bicep) so applying alerts never
// re-deploys the budget.
//   - Action group: email to the operator (the address is a deploy-time parameter — never committed).
//   - Log alert: any TranscodeFailed or TranscodeDeadLettered custom event in App Insights (a bad
//     upload, an exhausted retry, a poisoned message, a queue/config failure). TranscodeRetrying is
//     deliberately NOT alerted — transient retries are expected and self-healing.
//   - Metric alert: Event Grid DROPPED an event (delivery to the queue failed past its retry policy),
//     i.e. an upload that will never reach the transcoder — the one failure the app can't see itself.

@description('Azure region.')
param location string

@description('Common tag set.')
param tags object

@description('Environment slug (dev/prod) — for names.')
param env string

@description('Operator email for alert notifications. Pass at deploy time — never committed.')
param notificationEmail string

@description('Application Insights component name (log-alert scope).')
param appInsightsName string

@description('Event Grid system topic name (metric-alert scope).')
param egstName string

resource appInsights 'Microsoft.Insights/components@2020-02-02' existing = {
  name: appInsightsName
}

resource egst 'Microsoft.EventGrid/systemTopics@2024-06-01-preview' existing = {
  name: egstName
}

resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'ag-slaylist-ops-${env}'
  location: 'global'
  tags: tags
  properties: {
    groupShortName: take('slay-${env}', 12)
    enabled: true
    emailReceivers: [
      {
        name: 'operator'
        emailAddress: notificationEmail
        useCommonAlertSchema: true
      }
    ]
  }
}

resource transcodeFailures 'Microsoft.Insights/scheduledQueryRules@2023-03-15-preview' = {
  name: 'alert-transcode-failures-${env}'
  location: location
  tags: tags
  properties: {
    displayName: 'SLAYList ${env}: transcode failed or dead-lettered'
    description: 'A TranscodeFailed or TranscodeDeadLettered event in the last 15 min. Triage with the KQL in docs/DEVELOPER_GUIDE.md (Observability).'
    severity: 2
    enabled: true
    scopes: [appInsights.id]
    evaluationFrequency: 'PT15M'
    windowSize: 'PT15M'
    criteria: {
      allOf: [
        {
          query: 'customEvents | where name in ("TranscodeFailed", "TranscodeDeadLettered")'
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: {
            numberOfEvaluationPeriods: 1
            minFailingPeriodsToAlert: 1
          }
        }
      ]
    }
    autoMitigate: true
    actions: {
      actionGroups: [actionGroup.id]
    }
  }
}

resource egDropped 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-eventgrid-dropped-${env}'
  location: 'global'
  tags: tags
  properties: {
    description: 'Event Grid dropped a BlobCreated event (queue delivery failed past retries) — an upload that will never be transcoded.'
    severity: 2
    enabled: true
    scopes: [egst.id]
    evaluationFrequency: 'PT15M'
    windowSize: 'PT1H'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'dropped'
          metricNamespace: 'Microsoft.EventGrid/systemTopics'
          metricName: 'DroppedEventCount'
          operator: 'GreaterThan'
          threshold: 0
          timeAggregation: 'Total'
        }
      ]
    }
    autoMitigate: true
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

output actionGroupName string = actionGroup.name
