# Product decisions A–S

[Session index](START-HERE.md) · Agreed direction, not shipped features.

One global plugin, one consistent user identity, multiple specialized agents. Novera learns automatically within existing permissions. It does not train weights, modify OpenCode, require Hermes, or run a separate daemon. The user's current instructions override learned preferences.

| ID | Decision | Default behavior |
|---|---|---|
| A | Adaptive retention | Retain durable lessons; consolidate short-lived episodes. |
| B | Cross-project learning | Promote only verified, abstract patterns without project details. |
| C | Hybrid intelligence | Share identity; specialize experience by role and task. Capability tags are a proposed implementation. |
| D | Inference | `auto` by default; `custom`, `local`, `offline` supported in design. BYOK through OpenCode. |
| E | Skill augmentation | Learn companion guidance without modifying third-party or manual skills. |
| F | Adaptive reflection | Focus on complex tasks, corrections, recovery and novel solutions. |
| G | Minimal notifications | Surface significant changes; keep details in the dashboard. |
| H | Behavioral adaptation | Learn communication and collaboration preferences automatically. |
| I | Recent bootstrap | Process the previous 30 days incrementally on first use. |
| J | Portability | Compressed ZIP import, export, backup and restore. |
| K | Technical-first, general-purpose | Support engineering, research, writing, planning and relevant personal goals. |
| L | Proactive help | Offer high-confidence suggestions; prefer silent context assistance. |
| M | License | Apache-2.0. |
| N | Plug and play | Global registration, internal defaults and optional settings overrides. |
| O | Language | English code, comments, documentation, commits, UI and diagnostics. Preserve source language in memory. Adapt interaction language to the user. |
| P | No additional runtime installation | Target a compatible OpenCode host and writable local storage only. |
| Q | Graceful degradation | Keep OpenCode usable if any Novera component fails. |
| R | Cross-platform | Linux first; design for Windows, WSL2 and macOS. Validate before claiming support. |
| S | Novera Doctor | Automatic lightweight checks, optional advice, explicit consent for repairs. |

Full automation applies to learning, validation, consolidation, learned skill activation, improvement and rollback. Optional semi-automatic and manual modes restrict promotion. Automation does not authorize environment changes, new provider connections, or arbitrary project actions.
