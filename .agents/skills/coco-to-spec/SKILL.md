---
name: coco-to-spec
description: Turn a Coco design conversation into a GitHub issue proposal for team review.
disable-model-invocation: true
---

# Coco spec proposals

Synthesize the design already discussed with the contributor. A grilling session is one possible
input. Carry unresolved design choices into the proposal as questions for the team.

## Draft the issue

Follow [Coco's domain routing](../../../docs/agents/domain.md) for the affected area. Check claims
about current behavior against the code. Cite relevant ADRs and call out any decision the proposal
would reopen.

Write a descriptive title and a body that someone who missed the conversation can review. Use these
sections where they add information:

- **Problem.** Who encounters it, what happens today, and why is a change worthwhile?
- **Proposed design.** Describe the recommended behavior and its rationale. Include alternatives
  actually discussed, their trade-offs, and any agreed scope boundaries. Identify suggestions
  that still need team agreement, including proposed glossary terms or ADR changes.
- **User stories.** Keep the stories or concrete scenarios that demonstrate distinct user needs.
  Include an edge case when it helps reviewers distinguish between design choices.
- **Acceptance and testing.** State observable outcomes. Mention an existing public interface or
  test when it helps reviewers judge feasibility.
- **Questions for reviewers.** Ask specific questions whose answers could change the design. Give
  the current preference and reasoning when the conversation established one.

## Publish for discussion

Show the complete title and body to the contributor for review under the
[AI-assisted contribution policy](../../../CONTRIBUTING.md#ai-assisted-contributions). For a
draft-only request, finish with the draft. Once the contributor approves publication of the
reviewed text, follow the [issue tracker conventions](../../../docs/agents/issue-tracker.md).
Create the issue in `cashubtc/coco` with the `needs-triage`
[label](../../../docs/agents/triage-labels.md) and return its URL. Pass the approved Markdown to
`gh issue create` via `--body-file` to preserve its formatting.

## Incorporate team feedback

When asked to revise a published proposal, read the issue and its comments. Update the same issue
body with the accepted design, a brief account of what changed and why, and any remaining open
questions. Show the proposed edit for review before publishing it. Apply `ready-for-agent` only
when a maintainer confirms the design is settled and the work is fully specified for an agent.
