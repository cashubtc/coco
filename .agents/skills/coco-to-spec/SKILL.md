---
name: coco-to-spec
description: Turn a Coco design conversation into a GitHub issue proposal for team review.
disable-model-invocation: true
---

## Process

1. Synthesize the current conversation into a proposal for teammates who missed it. Check the
   current behavior in the repo and follow [Coco's domain routing](../../../docs/agents/domain.md)
   for glossary terms and relevant ADRs. Carry unresolved design choices into the reviewer questions.
2. Sketch how the proposed behavior could be tested. Prefer the highest existing public interface
   that exposes the outcome. If a new test boundary is needed, explain the gap it fills.
3. Draft the title and issue body using the template below. Show both to the contributor for
   [review](../../../CONTRIBUTING.md#ai-assisted-contributions), including the proposed testing
   decisions. A draft-only request ends here. Once the contributor approves publication, create
   the issue in `cashubtc/coco` with `needs-triage` and return its URL. Follow the
   [issue tracker conventions](../../../docs/agents/issue-tracker.md) and
   [triage labels](../../../docs/agents/triage-labels.md).

<spec-template>

## Problem Statement

The problem that the user is facing, from the user's perspective.

## Solution

Describe the proposed solution from the user's perspective and why the contributor recommends it.

## User Stories

Include the stories or concrete scenarios that show distinct user needs. For each, identify
who needs the behavior, what they want to do, and why it matters.

## Implementation Decisions

Identify the proposed decisions that affect a contract, interface, schema, or interaction.
Explain alternatives discussed and their trade-offs. Distinguish existing constraints from
recommendations awaiting team agreement. If a prototype captured a decision more precisely than
prose, include just that part and identify its origin.

## Testing Decisions

Name the observable outcomes, where they can be tested, and any relevant existing tests that
demonstrate the approach.

## Out of Scope

Record the boundaries agreed during grooming.

## Questions for Reviewers

Ask about open choices whose answers could change the design. Include the current preference and
reasoning when the discussion established one. Omit this section when the discussion left no open
questions.

</spec-template>

## Revising a published proposal

When asked to incorporate feedback, read the issue and its comments. Draft an update to the same
body that records what the team accepted, what changed and why, and which questions remain open.
Publish the edit after contributor review and approval. Apply `ready-for-agent` only when a
maintainer confirms the design is settled and the work is fully specified for an agent.
