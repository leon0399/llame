## MODIFIED Requirements

### Requirement: Run failures are classified — infra retries, model failure is terminal

Runs MUST execute on the `job-queue` substrate. An infrastructure failure MUST get the retry and dead-letter policy of the queue (see the `job-queue` capability). A database outage, a store read that fails, and a thrown handler are infrastructure failures. A run-level failure, such as a model error, MUST instead become the durable terminal state of the Run, and the queue job MUST still succeed. A Credential that is not stored, needs login, has another kind, or does not decrypt MUST give a run-level `auth` failure. llame MUST NOT run a turn again when its failure is already the source of truth.

#### Scenario: Model-error run is terminal and the job succeeds

- **WHEN** a run fails at the model level, and its terminal state is durable
- **THEN** the queue job completes successfully, and the queue does not retry it

#### Scenario: Infra failure retries via the queue

- **WHEN** a run's execution throws for an infrastructure reason
- **THEN** the queue retries the job (per the retry policy of `job-queue`), and the run does not stay terminally failed on a transient cause

#### Scenario: A Credential that needs login is terminal

- **WHEN** a Run with an exact model selector uses a provider entry whose Credential has the state `needs login`
- **THEN** the Run fails with `error.code` `auth`, and the queue job succeeds without a retry
