import { createCn } from "cn/config";

// Generated shadcn-vue components import `cn` from this module. The stock table
// does not know PiX's own scales, so a caller's value would survive next to the
// variant's and stylesheet order would decide. `createCn` keeps clsx input
// forms and every standard conflict rule.
export const cn = createCn({
  extend: {
    classGroups: {
      z: [
        {
          z: ["node-draft", "panel", "sprite", "menu", "overlay", "dialog", "banner", "toast", "loading", "preview"],
        },
      ],
      h: [{ h: ["control", "control-sm", "control-lg"] }],
      size: [{ size: ["control", "control-sm", "control-lg"] }],
    },
  },
});
