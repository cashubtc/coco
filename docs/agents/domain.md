# Domain docs

Coco uses the multi-context layout. The [glossary map](../../GLOSSARY-MAP.md) routes work to
package glossaries. Cocod work requires both the Cocod Host and Coco Cashu contexts.

## Before exploring

Read each relevant package's `GLOSSARY.md` and the decisions that apply in its `docs/adr/`.
Check the root `docs/adr/` for cross-context decisions. Silently skip missing files or
directories. `/domain-modeling` creates them when a term or decision is settled.

## Using the domain docs

Use the glossary's terms in code, tests, issues and proposals. If a term is missing, check
whether an existing term fits before flagging a gap for `/domain-modeling`.

If your work conflicts with an ADR, name the decision and explain the conflict. If you propose
changing it, give the reason.
