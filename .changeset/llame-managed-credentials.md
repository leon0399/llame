---
"api": minor
---

- Installation Credentials have an encrypted store. The new
  `stored_credentials` table is visible only in the system context under
  forced row-level security, and each payload is AES-256-GCM ciphertext bound
  to its row. `credentialStore.keys` lists the Credential keys: the first
  encrypts and every listed key decrypts. When the store holds a row whose key
  id has no configured key, the API and the worker refuse to start and name
  that key id. Nothing reads the store yet.
