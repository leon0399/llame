// search/core — corpus-agnostic search platform primitives (chat-search-platform
// D10). Imports NOTHING corpus-specific (no chats/, no messages). Chat search is
// the first consumer; knowledge/RAG and curated memory reuse these same kernels.
export * from './core/text';

export * from './core/chunking';

export * from './core/fusion';

export * from './core/eval';

export * from './core/embedding-backend';
