import { ApiError, fail, jsonResponse } from './errors.mjs';
import { onlyKeys, readJson, text, uuid, validateJson } from './validation.mjs';

const MAX_MESSAGE_BYTES = 32 * 1024;
const MESSAGE_TTL_SECONDS = 24 * 60 * 60;
const VISIBILITY_SECONDS = 30;

export async function storageQueueRoute(request, context, segments) {
  if (segments[0] !== 'queue') return null;
  const { queues, project, user } = context;
  const method = request.method;
  if (segments.length === 2 && segments[1] === 'messages' && method === 'POST') {
    const body = await readJson(request);
    onlyKeys(body, ['value']);
    const value = validateJson(body.value);
    const bytes = Buffer.from(JSON.stringify(value), 'utf8');
    if (bytes.length > MAX_MESSAGE_BYTES) fail(413, 'message_too_large', 'Queue messages cannot exceed 32 KiB.');
    const queue = await queues.forUser(project.id, user.id);
    const result = await queue.sendMessage(bytes.toString('base64'), { messageTimeToLive: MESSAGE_TTL_SECONDS });
    if (!result.messageId) throw new Error('Queue did not return a message ID.');
    return jsonResponse({ messageId: result.messageId }, 201);
  }
  if (segments.length === 3 && segments[1] === 'messages' && segments[2] === 'receive' && method === 'POST') {
    const queue = await queues.forUser(project.id, user.id);
    const result = await queue.receiveMessages({ numberOfMessages: 1, visibilityTimeout: VISIBILITY_SECONDS });
    const items = result.receivedMessageItems;
    if (!Array.isArray(items) || items.length > 1) throw new Error('Queue returned an invalid response.');
    if (!items.length) return jsonResponse({ message: null });
    const item = items[0];
    if (typeof item.messageText !== 'string' || typeof item.messageId !== 'string' ||
        typeof item.popReceipt !== 'string') throw new Error('Queue returned an invalid message.');
    const bytes = Buffer.from(item.messageText, 'base64');
    if (bytes.length > MAX_MESSAGE_BYTES || bytes.toString('base64') !== item.messageText) {
      throw new Error('Queue message has invalid encoding or size.');
    }
    let value;
    try {
      value = validateJson(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    } catch (error) {
      if (error instanceof ApiError) throw new Error('Stored queue message is invalid.', { cause: error });
      throw error;
    }
    return jsonResponse({ message: { id: item.messageId, receipt: item.popReceipt, value } });
  }
  if (segments.length === 3 && segments[1] === 'messages' && method === 'DELETE') {
    const id = uuid(segments[2], 'message ID');
    const body = await readJson(request);
    onlyKeys(body, ['receipt']);
    const receipt = text(body.receipt, 'receipt', 512);
    const queue = await queues.forUser(project.id, user.id);
    try {
      await queue.deleteMessage(id, receipt);
    } catch (error) {
      if ((error?.statusCode === 404 && error?.code === 'MessageNotFound') ||
          (error?.statusCode === 400 && error?.code === 'PopReceiptMismatch')) {
        fail(409, 'message_lease_expired', 'The message is no longer available with this receipt.');
      }
      throw error;
    }
    return jsonResponse(undefined, 204);
  }
  return null;
}
