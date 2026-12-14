---
"cn": patch
---

Match tailwind-merge 3.7.3. The default config is re-vendored, and the engine picks up its validator and parser fixes: `sr-only`, `truncate` and `place-*` override the classes they reset, `flex-(--x)`, `decoration-(--x)`, arbitrary `line-clamp`, `mask-circle`/`mask-ellipse`, `mask-x-*`/`mask-y-*` and `translate-none` merge, arbitrary mask positions and angles merge with their named and numeric forms, lengths accept `Q`, `ic`, `rcap` and the other font-relative units and `--spacing()`, `--alpha()`, `contrast-color()`, `device-cmyk()` and uppercase color functions count as colors, quoted brackets like `data-[label='[']` no longer break parsing, and `!text-lg/7` keeps its line-height modifier.
