export {
  buildCanonicalSearchExcerpt,
  type CanonicalSearchPreviewPassage,
} from './chat/canonical-search-excerpt';

export {
  hydrateCanonicalSearchCandidate,
  type CanonicalHydrationRow,
} from './chat/canonical-search-hydrator';

export {
  evaluateCanonicalLinePredicates,
  matchCanonicalSearchPreview,
  scanCanonicalLogicalLines,
  type CanonicalSearchMessage,
} from './chat/canonical-search-matcher';

export { CHUNKER_VERSION } from './chat/conversation-chunker';
