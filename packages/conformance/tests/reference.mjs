// Independent upstream engine with the documented cn grammar additions.
// Keep this separate from the vendoring implementation so parity catches drift.
import { extendTailwindMerge, fromTheme } from "tailwind-merge"

export const ref = extendTailwindMerge({
  extend: {
    classGroups: {
      "auto-cols": [{ "auto-cols": [fromTheme("spacing")] }],
      "auto-rows": [{ "auto-rows": [fromTheme("spacing")] }],
    },
  },
})
