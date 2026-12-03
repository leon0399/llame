// Entry for code outside tools/. Tools-internal code imports tools/web-search/* directly.
export { webSearchEngineItems } from './web-search/catalog';

export type { VendorFetch } from './web-search/http';

export { createResultRemoval, type ResultRemoval } from './web-search/removal';

export { webSearchTool } from './web-search/tool';
