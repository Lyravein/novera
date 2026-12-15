# Identity and memory lifecycle

[Session index](START-HERE.md) · One shared user profile with role-specific experience. Preserve agent origin and tag relevant capabilities rather than binding every lesson to an agent name.

## Scope and trust

Prefer current instructions over learned behavior. For equally applicable memories prefer session, then project, then global user preferences. Keep project facts, code, paths, internal names, decisions and checkpoints local to the project. Promote only generalized patterns supported across independent projects after removing identifying details.

Resolve an internal project UUID using OpenCode ID, canonical real path, workspace/worktree and normalized VCS metadata. A matching remote is insufficient to merge forks or clones. Isolate ambiguous locations; allow manual relinking after moves. Keep worktree progress separate.

Learn communication style, technical environment, workflow, interests, goals and decision preferences with applicability conditions. One request for a detailed report does not replace a general preference for concise answers. Never infer sensitive personal traits automatically.

## Memory lifecycle

1. Observe an allowed signal. Sanitize before storing or scheduling work.
2. Classify preference, semantic fact, episodic experience, procedure, decision or lesson. Attach source, scope, time, confidence and importance.
3. Deduplicate by source identity and normalized key/hash. Use FTS5 to shortlist related claims, not as proof of equivalence.
4. Explicit durable instructions can become active directly. Inferred habits require repeated independent evidence. Silence is not approval.
5. Reinforce verified reuse, not retrieval frequency. Separate reliability from usefulness and recency.
6. Stronger corrections supersede old claims with validity intervals. Quarantine unresolved conflicts. Distinguish a wrong solution from one valid on a previous dependency version.
7. Consolidate, demote and archive stale information. Purge on retention policy or explicit deletion.

## Starting retention policy

| Record | Retention |
|---|---|
| Raw transcripts, file contents, tool output | No Novera copy |
| Unconfirmed candidates | 30 days |
| Sanitized episode summaries | 90 days; preserve validated lessons first |
| Open tasks | Until completed |
| Completed checkpoints | 30 days |
| Durable preferences, decisions, validated knowledge | Long term, subject to correction and deletion |
| Skills | Active version plus five previous versions proposed |

`forget` differs from archive. Remove associated index/cache entries, revisit derived records and disable unsupported skills. Prevent bootstrap from reviving forgotten sources. Explain the separate lifecycle of original OpenCode history and existing backups.
