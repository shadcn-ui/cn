---
"cn": patch
---

`createBuilder().changed()` now rebuilds when the configured `tokens` or `safelist` file changes (unless `full` is enabled), even when that file sits outside the content globs.
