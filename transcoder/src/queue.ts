// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 7.2 — Azure Storage Queue adapters for the consumer (consumer.ts owns the logic).
 * Auth = the Container App's managed identity (D25): Storage Queue Data Message Processor on the
 * work queue, Message Sender on the poison queue (containerapp.bicep). No connection string.
 * Message text is passed through untouched: Event Grid's base64 body is decoded by the consumer,
 * and a poisoned message is re-sent byte-for-byte for later inspection / re-drive.
 */

import { QueueClient } from '@azure/storage-queue';
import { DefaultAzureCredential, type TokenCredential } from '@azure/identity';
import type { PoisonQueue, QueueMessage, WorkQueue } from './consumer.js';

export function createQueues(args: {
  accountName: string;
  workQueueName: string;
  poisonQueueName: string;
  credential?: TokenCredential;
}): { queue: WorkQueue; poison: PoisonQueue } {
  const credential = args.credential ?? new DefaultAzureCredential();
  const base = `https://${args.accountName}.queue.core.windows.net`;
  const work = new QueueClient(`${base}/${args.workQueueName}`, credential);
  const poison = new QueueClient(`${base}/${args.poisonQueueName}`, credential);

  return {
    queue: {
      async receive(visibilityTimeoutSec): Promise<QueueMessage | null> {
        const res = await work.receiveMessages({ numberOfMessages: 1, visibilityTimeout: visibilityTimeoutSec });
        const m = res.receivedMessageItems[0];
        if (!m) return null;
        return { messageId: m.messageId, popReceipt: m.popReceipt, dequeueCount: m.dequeueCount, messageText: m.messageText };
      },
      async delete(messageId, popReceipt) {
        await work.deleteMessage(messageId, popReceipt);
      },
    },
    poison: {
      async send(messageText) {
        // TTL -1: a dead-lettered job is kept until an operator looks at it (never silently lost).
        await poison.sendMessage(messageText, { messageTimeToLive: -1 });
      },
    },
  };
}
