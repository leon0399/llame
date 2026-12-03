# Spec Delta

## MODIFIED Requirements

### Requirement: Templates can iterate the configured web search engines

Both template kinds MUST accept `webSearch.engines` as an `each` collection. Its items MUST be the configured web search engines in configuration order. Each item MUST declare only the fields `id`, `type`, `kind`, `position`, `recency`, `queryLimit`, `objective`, and `description`. The worker MUST resolve the collection once at boot. The worker MUST tag-neutralize each value. `webSearch` MUST be absent when the configuration has no `webSearch` section. `webSearch` MUST also be absent from an attempt that does not admit `web_search`.

#### Scenario: A template lists the engines

- **WHEN** a template wraps an `each` block over `webSearch.engines` and references `id` and `description` inside it
- **THEN** the block renders once for each configured engine in configuration order
- **AND** startup succeeds

#### Scenario: An undeclared engine field fails startup

- **WHEN** a template references `key` inside an `each` body over `webSearch.engines`
- **THEN** startup fails and names the offending construct
- **AND** no engine key gets into a prompt

#### Scenario: A template without web search configuration

- **WHEN** the configuration has no `webSearch` section and a template wraps a region in `{{#if webSearch}}`
- **THEN** the region renders empty

#### Scenario: Web search is not admitted

- **WHEN** `webSearch` is configured, `tools.permissions.web_search` fully denies `web_search`, and a template wraps a region in `{{#if webSearch}}`
- **THEN** the region renders empty
- **AND** startup succeeds

#### Scenario: Web search is admitted

- **WHEN** an attempt admits `web_search` and a template wraps an `each` block over `webSearch.engines`
- **THEN** the block renders each engine with the values that the resolved configuration gives
- **AND** the rendered text has the same bytes as a render that does not check admission
