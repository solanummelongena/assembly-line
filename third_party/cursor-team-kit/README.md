# Cursor Team Kit skills

These are the skills and subagent definitions from the **Cursor Team Kit** plugin, copied
from <https://github.com/cursor/plugins/tree/main/cursor-team-kit> at commit `c6a1d76`
(plugin version 1.2.0). They are under the MIT license in [LICENSE](LICENSE), copyright
Cursor.

The files are unchanged. Left out: the plugin's `rules/`, `assets/` and its own README.
`catalog.yaml` and this file were added so assembly-line can list the skills.

"Cursor" is its owner's name. This copy is not affiliated with or endorsed by Cursor.

```bash
asm skill list --catalog cursor-team-kit
asm skill add cursor-team-kit/deslop
```

Some pstack skills call `deslop`, `control-cli` and `control-ui` from this kit.
