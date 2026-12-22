# Governance Policy

## Commit Trailers

Governance trailers are optional. No check fails a commit or pull request for lacking them.
Maintainers may add them to high-risk commits (migrations, handlers, services):

```
Governed-By: <ADR-ID or ledger entry reference>
Resolves-Request: <governance request ID>
```

Keep governance trailers in one contiguous block at the end of the commit message.
Do not insert a blank line between governance trailers and other trailers like Co-Authored-By.

## Change Classification

Changes are classified as:
- **SURFACE**: Docs, comments, naming - no code logic
- **LOCAL**: Single service, contained impact
- **CROSS_CUTTING**: Multiple services, data model, API contracts

## Exception Path

Use documented exception requests when policy cannot be applied directly.
Capture waiver reason, approver, and expiration.

## Escalation & Approval

Cross-cutting changes require architectural review before merge.
Escalate ambiguous or high-risk decisions for explicit approval.

## Agent Standards Compatibility

`CLAUDE.md` and `AGENTS.md` are compiled from `.ai/` by Charter. Edit `.ai/` and recompile; never edit them by hand.
This repository does not use other agent instruction files.
