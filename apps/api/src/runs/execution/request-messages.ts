import {
  placeAcceptedTurnItems,
  isModelSwitchItem,
} from '../../chats/accepted-turn-parts.repository';
import { isContextItemPart } from '../../chats/context-item';
import {
  userPartsToModelContent,
  type ModelRequestContext,
} from '../../chats/context-builder';
import type { PreparedAttemptContext } from '../run-execution.service';

/**
 * The Chat's history, the trigger's stored parts in its history-row position,
 * then — for a Continue Run — the kept steps (turn-actions D5/D6). A trigger
 * whose own parts project to no model content has not produced a history
 * message, even if this dispatch stages context, so it is appended rather than
 * replacing the preceding assistant reply.
 */
export function requestMessages(
  context: PreparedAttemptContext,
  keptMessages: ReadonlyArray<ModelRequestContext['messages'][number]>,
): Array<ModelRequestContext['messages'][number]> {
  if (context.triggerParts === undefined) return context.messages;

  // A dispatch that replaces the model-switch item drops the stored one from
  // the request as well as from the row, so the model reads one switch item
  // (turn-actions D8).
  const triggerParts = context.removesModelSwitch
    ? context.triggerParts.filter((part) => !isModelSwitchItem(part))
    : context.triggerParts;

  const messages = [...context.messages];

  const trigger: ModelRequestContext['messages'][number] = {
    role: 'user',
    content: userPartsToModelContent(
      placeAcceptedTurnItems(
        triggerParts,
        context.stagedParts.filter(isContextItemPart),
        context.placement,
      ),
    ),
  };

  if (userPartsToModelContent(context.triggerParts).length === 0) {
    messages.push(trigger);
  } else {
    messages[messages.length - 1] = trigger;
  }

  return [...messages, ...keptMessages];
}
