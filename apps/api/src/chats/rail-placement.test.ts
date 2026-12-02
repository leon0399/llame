import { describe, expect, it } from 'vitest';

import { placeRailPart } from '../runs/turn-git';
import { railInsertionIndex } from './activation-parts.repository';
import {
  CONTEXT_ITEM_PRODUCERS,
  createContextItemPart,
  type AuthoredContextItemPart,
} from './context-item';

// Stored part order is a durable contract, and these two operations currently
// place equal-rank and unknown-producer parts differently. This file pins both
// behaviors until one placement rule is chosen.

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
  describe('a producer ranked before every existing item', () => {
    const existing = [item('workspace', 'workspace'), item('git', 'git')];
    const added = item('job', 'new');

    it('placeRailPart puts it first', () => {
      expect(viaPlaceRailPart(existing, added)).toEqual([
        'new',
        'workspace',
        'git',
      ]);
    });

    it('railInsertionIndex puts it first', () => {
      expect(viaRailInsertionIndex(existing, added)).toEqual([
        'new',
        'workspace',
        'git',
      ]);
    });
  });

  describe('a producer with the same rank as an existing item', () => {
    const existing = [
      item('job', 'job'),
      item('workspace', 'workspace'),
      item('git', 'git'),
    ];

    const added = item('workspace', 'new');

    it('placeRailPart puts it before the equal-rank item', () => {
      expect(viaPlaceRailPart(existing, added)).toEqual([
        'job',
        'new',
        'workspace',
        'git',
      ]);
    });

    it('railInsertionIndex puts it after the equal-rank item', () => {
      expect(viaRailInsertionIndex(existing, added)).toEqual([
        'job',
        'workspace',
        'new',
        'git',
      ]);
    });
  });

  describe('a new item whose producer this revision does not know', () => {
    const existing = [item('job', 'job'), item('workspace', 'workspace')];
    const added = futureItem('new');

    it('placeRailPart puts it first', () => {
      expect(viaPlaceRailPart(existing, added)).toEqual([
        'new',
        'job',
        'workspace',
      ]);
    });

    it('railInsertionIndex puts it first', () => {
      expect(viaRailInsertionIndex(existing, added)).toEqual([
        'new',
        'job',
        'workspace',
      ]);
    });
  });

  describe('a known item added beside an existing unknown-producer item', () => {
    const existing = [
      item('job', 'job'),
      futureItem('future'),
      item('git', 'git'),
    ];

    const added = item('workspace', 'new');

    it('placeRailPart treats the unknown item as preceding and goes after it', () => {
      expect(viaPlaceRailPart(existing, added)).toEqual([
        'job',
        'future',
        'new',
        'git',
      ]);
    });

    it('railInsertionIndex treats the unknown item as following and goes before it', () => {
      expect(viaRailInsertionIndex(existing, added)).toEqual([
        'job',
        'new',
        'future',
        'git',
      ]);
    });
  });
});
