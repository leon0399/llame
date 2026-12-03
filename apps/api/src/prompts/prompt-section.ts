import { defineExtensionPoint } from '../features/extension-point';
import { contributionsTo } from '../features/registry';
import type { WebSearchConfig } from '../instance-config/web-search-config';

/**
 * The resolved configuration a section may read when it builds its data. A
 * field joins this type with its second reader, as `ToolContext` does.
 */
export type PromptSectionContext = {
  readonly webSearch?: WebSearchConfig;
};

/**
 * One item of a contributed collection. The feature neutralizes each value
 * before it returns it: the loader wraps it verbatim, and an absent field drops
 * its `{{#if}}` clause.
 */
export type PromptSectionItem = Readonly<Record<string, string | undefined>>;

/** One array of items for each collection a section declares. */
export type PromptSectionData = Readonly<
  Record<string, ReadonlyArray<PromptSectionItem>>
>;

/**
 * A root key an operator template may reference, contributed by a feature. The
 * full path of a collection is `<key>.<collection>`.
 */
export type PromptSection = {
  /** The root key, for example `webSearch`. */
  readonly key: string;
  /** A tool id: the section renders only while that tool is admitted. */
  readonly eligibleWhen?: string;
  /** Collection name to the item fields a template may reference in it. */
  readonly itemFields: Readonly<Record<string, ReadonlySet<string>>>;
  /** The section's data, or `undefined` for an absent section. */
  data(context: PromptSectionContext): PromptSectionData | undefined;
};

/** The root keys the core projection owns; no section may use one. */
export const RESERVED_PROMPT_ROOT_KEYS: ReadonlyArray<string> = [
  'model',
  'context',
  'user',
  'skills',
  'tools',
];

const PROMPT_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const OBJECT_PROTOTYPE_NAMES: ReadonlySet<string> = new Set([
  ...Object.getOwnPropertyNames(Object.prototype),
  'prototype',
]);

function assertIdentifier(name: string, what: string): void {
  if (!PROMPT_IDENTIFIER.test(name) || OBJECT_PROTOTYPE_NAMES.has(name)) {
    throw new Error(
      `Prompt section registration failed: ${what} "${name}" is not an identifier.`,
    );
  }
}

function assertCollections(section: PromptSection): void {
  const collections = Object.entries(section.itemFields);

  if (collections.length === 0) {
    throw new Error(
      `Prompt section registration failed: "${section.key}" declares no collection.`,
    );
  }

  for (const [collection, fields] of collections) {
    assertIdentifier(collection, `collection of "${section.key}"`);

    if (fields.size === 0) {
      throw new Error(
        `Prompt section registration failed: "${section.key}.${collection}" declares no item field.`,
      );
    }

    for (const field of fields) {
      assertIdentifier(field, `item field of "${section.key}.${collection}"`);
    }
  }
}

function assertSections(sections: ReadonlyArray<PromptSection>): void {
  const keys = new Set<string>();

  for (const section of sections) {
    assertIdentifier(section.key, 'key');

    if (RESERVED_PROMPT_ROOT_KEYS.includes(section.key)) {
      throw new Error(
        `Prompt section registration failed: key "${section.key}" is a core prompt path.`,
      );
    }

    if (keys.has(section.key)) {
      throw new Error(
        `Prompt section registration failed: duplicate key "${section.key}".`,
      );
    }

    keys.add(section.key);
    assertCollections(section);
  }
}

/**
 * Where features add prompt sections. The prompt renderer owns it, so a
 * contributed section fails the install, not a template, when it breaks the
 * registration rules.
 */
export const PROMPT_SECTION_POINT = defineExtensionPoint<PromptSection>(
  'prompt-sections',
  { validate: assertSections },
);

/** A section and the data it resolved, for one worker. */
export type ResolvedPromptSection = {
  readonly section: PromptSection;
  readonly data: PromptSectionData;
};

/**
 * Resolves each installed section once, when a worker boots, so the rendered
 * text is a function of the resolved configuration alone. A section whose data
 * is absent or holds no item is left out. Read at call time: the features
 * install at the process entry, after this module loads.
 */
export function resolvePromptSections(
  context: PromptSectionContext,
): ReadonlyArray<ResolvedPromptSection> {
  return contributionsTo(PROMPT_SECTION_POINT).flatMap((section) => {
    const data = section.data(context);

    return data !== undefined &&
      Object.values(data).some((items) => items.length > 0)
      ? [{ section, data }]
      : [];
  });
}
