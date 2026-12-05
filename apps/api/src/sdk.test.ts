import { readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * The names `sdk.ts` exports, values and types. A change to this list is a
 * change to the SDK surface: review it as one. Read from the source, so a type
 * export counts as much as a value.
 */
const SDK_EXPORTS = [
  'Feature',
  'LOCATOR_IDENTITY_POINT',
  'LOCATOR_READER_POINT',
  'LocatorIdentity',
  'LocatorReader',
  'NativeCall',
  'PROMPT_SECTION_POINT',
  'ParsedLocator',
  'PromptSection',
  'PromptSectionContext',
  'TOOL_POINT',
  'Tool',
  'ToolContext',
  'ToolResult',
  'WEB_ADAPTER_POINT',
  'WebAdapter',
  'WebAdapterDefinition',
  'WebAdapterIo',
  'WebAdapterOutcome',
  'contribute',
  'defineFeature',
  'unknownSchemeResult',
];

function sdkSource(): ts.SourceFile {
  const file = path.join(__dirname, 'sdk.ts');

  return ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
  );
}

describe('sdk.ts', () => {
  it('re-exports only the names in the snapshot', () => {
    const names = sdkSource().statements.flatMap((statement) =>
      ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map((element) => element.name.text)
        : [],
    );

    expect([...names].sort()).toEqual([...SDK_EXPORTS].sort());
  });

  it('holds named re-exports from a module, nothing else', () => {
    const others = sdkSource().statements.filter(
      (statement) =>
        !ts.isExportDeclaration(statement) ||
        statement.moduleSpecifier === undefined ||
        statement.exportClause === undefined ||
        !ts.isNamedExports(statement.exportClause),
    );

    expect(others.map((statement) => statement.getText())).toEqual([]);
  });
});
