import { describe, expect, it } from 'vitest';

import { placeRailPart } from '../runs/context/turn-git';
import { railInsertionIndex } from './activation-parts.repository';
import {
  CONTEXT_ITEM_PRODUCERS,
  createContextItemPart,
  type AuthoredContextItemPart,
} from './context-item';

// Stored part order is a durable contract. A staged item (placeRailPart) and a
// stored-message item (railInsertionIndex) must take the same rail position.

const RUN_ID = '11111111-2222-4333-8444-555555555555';

function item(
  producer: (typeof CONTEXT_ITEM_PRODUCERS)[number],
  text: string,
): AuthoredContextItemPart {
  return createContextItemPart({
    producer,
    runId: RUN_ID,
    payload: {},
    text,
  });
}

/** A producer name this revision does not know, as a newer revision stored it. */
function futureItem(text: string): AuthoredContextItemPart {
  return {
    type: 'data-context',
    data: {
      v: 1,
      producer: 'future-producer',
      runId: RUN_ID,
      payload: {},
      text,
    },
  };
}

function texts(parts: ReadonlyArray<AuthoredContextItemPart>): Array<string> {
  return parts.map((part) => part.data.text);
}

function viaPlaceRailPart(
  existing: ReadonlyArray<AuthoredContextItemPart>,
  added: AuthoredContextItemPart,
): Array<string> {
  const parts = [...existing];
  placeRailPart(parts, added);

  return texts(parts);
}

function viaRailInsertionIndex(
  existing: ReadonlyArray<AuthoredContextItemPart>,
  added: AuthoredContextItemPart,
): Array<string> {
  const parts = [...existing];

  const rank = CONTEXT_ITEM_PRODUCERS.findIndex(
    (known) => known === added.data.producer,
  );

  parts.splice(railInsertionIndex(parts, rank), 0, added);

  return texts(parts);
}

describe('rail placement of one new item', () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly existing: ReadonlyArray<AuthoredContextItemPart>;
    readonly added: AuthoredContextItemPart;
    readonly expected: ReadonlyArray<string>;
  }> = [
    {
      name: 'a producer ranked before every existing item goes first',
      existing: [item('workspace', 'workspace'), item('git', 'git')],
      added: item('job', 'new'),
      expected: ['new', 'workspace', 'git'],
    },
    {
      name: 'a producer with the same rank goes after the existing item',
      existing: [
        item('job', 'job'),
        item('workspace', 'workspace'),
        item('git', 'git'),
      ],
      added: item('workspace', 'new'),
      expected: ['job', 'workspace', 'new', 'git'],
    },
    {
      name: 'a new item whose producer this revision does not know goes first',
      existing: [item('job', 'job'), item('workspace', 'workspace')],
      added: futureItem('new'),
      expected: ['new', 'job', 'workspace'],
    },
    {
      name: 'a known item goes before an existing unknown-producer item',
      existing: [item('job', 'job'), futureItem('future'), item('git', 'git')],
      added: item('workspace', 'new'),
      expected: ['job', 'new', 'future', 'git'],
    },
  ];

  it.each(cases)(
    '$name, by both operations',
    ({ existing, added, expected }) => {
      expect(viaPlaceRailPart(existing, added)).toEqual(expected);
      expect(viaRailInsertionIndex(existing, added)).toEqual(expected);
    },
  );
});
