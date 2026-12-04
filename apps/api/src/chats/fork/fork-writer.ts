import { NotFoundException } from '@nestjs/common';
import { type Chat, type Message } from '../../db/schema';
import { type Db } from '../../db/tenant-db.service';
import {
  ChatsRepository,
  MessagesRepository,
  type ChatInheritedValues,
} from '../chats-repository';
import {
  copiedMessageRows,
  inheritForkedChatState,
  selectForkMessages,
  type CopyableMessage,
} from '../fork-copy';
import { citedArtifacts, copyCitedArtifacts } from '../fork-artifacts';
import { type SharedChatMessageResponse } from '../dto/chats.dto';
import { fileMediaIds } from '../../media/media-descriptors';

/** Title for a forked chat. */
export function forkTitle(title: string): string {
  return `${title} (fork)`;
}

/**
 * The rows a shared fork copies: the public projection's text-only messages,
 * minus each user row whose only content was owner `file` parts. `inReplyTo`
 * is structural threading looked up from the source rows; a reply target that
 * is not copied resolves to none in `copiedMessageRows`.
 */
export function sharedForkRows(
  projected: ReadonlyArray<SharedChatMessageResponse>,
  source: ReadonlyArray<Message>,
  callerId: string,
): Array<CopyableMessage> {
  const sourceById = new Map(source.map((m) => [m.id, m]));

  return projected.flatMap((message) => {
    const row = sourceById.get(message.id);

    const imageOnly =
      message.role === 'user' &&
      message.parts.length === 0 &&
      row !== undefined &&
      fileMediaIds(row.parts).length > 0;

    if (imageOnly) return [];

    return [
      {
        id: message.id,
        role: message.role,
        parts: message.parts,
        senderUserId: message.role === 'user' ? callerId : null,
        // Not part of the public contract — never copied, so a fork can
        // never disclose more than the shared view it was made from.
        attachments: [],
        inReplyTo: row?.inReplyTo ?? null,
      },
    ];
  });
}

/**
 * Shared write side of both fork paths (`forkSharedChat` and `forkChat`
 * below): create a new chat owned by `ownerUserId` and copy `toCopy` into
 * it in order, with fresh storage identities (see `copiedMessageRows`).
 *
 * `inherited` carries the Chat-row values the owner fork copies off its
 * source, as `createdAt`/`usage` do per row; the shared fork passes neither,
 * so its rows stay exactly what the public projection describes
 * (complete-owner-forks D5).
 */
export async function copyMessagesIntoNewChat(
  tx: Db,
  {
    ownerUserId,
    title,
    toCopy,
    inherited = {},
    messageIds,
  }: {
    ownerUserId: string;
    title: string | null;
    toCopy: ReadonlyArray<CopyableMessage>;
    inherited?: ChatInheritedValues;
    messageIds?: ReadonlyMap<string, string>;
  },
): Promise<Chat> {
  // Nullable title (#78): a still-untitled chat stays untitled when forked
  // rather than forcing a title onto it.
  const created = await new ChatsRepository(tx).create({
    ownerUserId,
    ...(title !== null && { title: forkTitle(title) }),
    ...inherited,
  });

  await new MessagesRepository(tx).createMany(
    copiedMessageRows(toCopy, created.id, messageIds),
  );

  return created;
}

/**
 * What the fork reads from and where it stops: the owned source Chat, plus
 * the inclusive sequence the copied prefix ends at — the anchor message's
 * own `seq`, or nothing for a whole-chat clone. Both are resolved within the
 * caller's own chat, never by id alone, so an unknown chat and a
 * cross-chat/cross-tenant anchor are both 404s here and RLS makes either
 * indistinguishable from absent.
 */
async function resolveForkBoundary(
  tx: Db,
  chatId: string,
  ownerUserId: string,
  fromMessageId: string | undefined,
) {
  const source = await new ChatsRepository(tx).findById(chatId, ownerUserId);

  if (!source) {
    throw new NotFoundException('Chat not found');
  }

  if (fromMessageId === undefined) {
    return { source, maxSeq: undefined };
  }

  const anchor = await new MessagesRepository(tx).findById(
    chatId,
    ownerUserId,
    fromMessageId,
  );

  if (!anchor) {
    throw new NotFoundException('Fork-point message not found in this chat');
  }

  return { source, maxSeq: anchor.seq };
}

/**
 * The owner fork's whole read-and-write sequence, inside the caller's
 * transaction: read the source rows from one snapshot, select ordinary rows
 * through the anchor plus checkpoints whose absorbed boundary is through the
 * anchor, preallocate copied ids and marker values, then write the
 * destination Chat and its ordinary message rows.
 */
export async function copyOwnedChat(
  tx: Db,
  chatId: string,
  ownerUserId: string,
  fromMessageId: string | undefined,
): Promise<Chat> {
  const { source, maxSeq } = await resolveForkBoundary(
    tx,
    chatId,
    ownerUserId,
    fromMessageId,
  );

  // A checkpoint row sits after the rows it absorbs, so the source read
  // also returns checkpoints stored past the anchor whose boundary is
  // inside the copied prefix.
  const sourceMessages = await new MessagesRepository(tx).findForkSource(
    chatId,
    ownerUserId,
    maxSeq,
  );

  const toCopy = selectForkMessages(sourceMessages, maxSeq, chatId);

  const { messageIds, inherited } = inheritForkedChatState(source, toCopy);

  const created = await copyMessagesIntoNewChat(tx, {
    ownerUserId,
    title: source.title,
    toCopy,
    inherited,
    messageIds,
  });

  await copyCitedArtifacts(tx, {
    sourceChatId: chatId,
    targetChatId: created.id,
    citations: citedArtifacts(toCopy.flatMap((message) => message.parts)),
  });

  return created;
}
