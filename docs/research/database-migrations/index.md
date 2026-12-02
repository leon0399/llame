# Database migrations

Research on migration-history design, query-layer alternatives and preserving Stead's PostgreSQL tenant-security requirements.

## Studies

- [Database migration and query-layer alternatives for Stead](./2026-11-13-database-layer-alternatives.md) - Compares Drizzle v1, Kysely, a migration-only runner and other ORMs against Stead's migration history, RLS requirements and existing-database upgrade needs; proposes a disposable-database decision experiment.
