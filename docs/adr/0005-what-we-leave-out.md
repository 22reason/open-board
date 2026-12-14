# 0005: What open-board leaves out

Status: accepted, 2026-11-19. Amended 2026-11-20: watchers are kept, pulled by their callers (SPEC.md, Watchers); only waking them is left out.

| Feature                                                                                                                   | Answer                                                                                      | Why                                                                  |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Slack, GitHub, Linear sync and its records (`/sync/*`, `/inbox`, `/sources`, `/links`, typing, `POST /messages/:id/sync`) | 403 `forbidden` for sync records (no token holds `sync`), 404 `not_synced_here` for sources | Needs Vercel Connect and platform apps                               |
| Grants (`/grants*`)                                                                                                       | 501 `no_grants`                                                                             | See 0004                                                             |
| Waking watchers (`url` or `path` in `POST /watchers`, `POST /wake`)                                                       | 501 `no_wake_by_url`, 501 `no_wake_by_path`; `POST /wake` 404                               | Waking a URL or a deployment is Vercel's. Callers pull their matches |
| Direct uploads over 4 MB, without an R2 bucket (0009)                                                                     | 501 `no_direct_uploads`                                                                     | Needs signed URLs into object storage, and R2 needs billing set up   |
| Team roles, apps, Vercel OIDC, `sandboxPolicy()`                                                                          | none                                                                                        | Vercel-only. `x-board-can` narrows any proxy the same way            |

Each answer is one the protocol defines for a board that doesn't keep the feature, so `vb conformance` skips those checks instead of failing them.
