---
id: wake-scoped-ledger-recovery
title: Preserve shared conversation records when a Wake finds a damaged ledger
kind: fixed
areas: ["local-agents", "spaces"]
audiences: ["users", "operators"]
---

If a Wake with its own conversation encounters a damaged local ledger,
OpenMeld reports the failure and leaves the ledger in place for recovery.
The Wake can no longer reset other conversations and pending work in that ledger.
