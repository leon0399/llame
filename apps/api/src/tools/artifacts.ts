// Entry for code outside tools/. Tools-internal code imports tools/artifacts/* directly.
export { readArtifact } from './artifacts/artifact-reader';

export {
  commitArtifactInTransaction,
  reserveArtifactSeq,
  writeToolArtifact,
} from './artifacts/artifact-writer';

export {
  ArtifactsRepository,
  type NewArtifactPart,
} from './artifacts/artifacts-repository';

export {
  SWEEP_AFTER_MS,
  artifactDirectory,
  existingArtifactHostDirectory,
  hostFilesEnabled,
  reconcileArtifactFiles,
  sweepArtifactDirectories,
  sweepWhenHostFilesEnabled,
  writeArtifactHostFiles,
} from './artifacts/host-files';

export { artifactLineCount, artifactText } from './artifacts/lines';

export { capHeadResult } from './artifacts/spill';
