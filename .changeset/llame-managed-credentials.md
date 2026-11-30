---
"api": minor
---

- Installation Credentials have an encrypted store. The new
  `stored_credentials` table is visible only in the system context under
  forced row-level security, and each payload is AES-256-GCM ciphertext bound
  to its row. `credentialStore.keys` lists the Credential keys: the first
  encrypts and every listed key decrypts. When a configuration file is
  present, the API and the worker refuse to start if the store holds rows and
  `credentialStore.keys` is empty, or if a row uses a key id that no listed key
  has; the second error names that key id. Nothing reads the store yet.
