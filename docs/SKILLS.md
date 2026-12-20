# Skills (`SKILL.md`)

ForgeX discovers local Agent Skills metadata at runtime and loads a skill's Markdown instructions only when the task matches its description. CLI and desktop use the same runtime.

## Locations and precedence

ForgeX scans direct skill subdirectories under these roots:

| Scope | Search path | Priority |
| --- | --- | --- |
| Project | `<workspace>/.agents/skills/<name>/SKILL.md` | Highest |
| Project | `<workspace>/.forgex/skills/<name>/SKILL.md` | 2 |
| User | `~/.agents/skills/<name>/SKILL.md` | 3 |
| User | `~/.forgex/skills/<name>/SKILL.md` | Lowest |

Project skills override user skills with the same name. If two roots in the same scope contain the same name, the first path in the table wins and ForgeX logs a warning. A remote workspace omits project skill roots and keeps user-level skills.

## Skill file

Each skill folder has one `SKILL.md` with YAML frontmatter and Markdown instructions:

```markdown
---
name: review-typescript
description: Reviews TypeScript changes for correctness, type safety, and project conventions. Use when reviewing TypeScript code.
---

# TypeScript review

Check the changed code against the repository's TypeScript conventions.
```

`name` must be 1–64 lowercase letters, digits, or hyphens, with no leading, trailing, or repeated hyphens; it must match the folder name. `description` is required and limited to 1,024 characters. Optional frontmatter fields are parsed but do not change ForgeX permissions or tool access.

The runtime puts names and descriptions in the `load_skill` tool description. When a description fits the user task, the model can call this read-only tool to load the Markdown body. No skills means no skill catalog or tool. Discovery reads at most 512 directory entries and considers at most 128 skill folders per root, with a total limit of 32 skills and 64 KiB per `SKILL.md`; symbolic links are skipped and resolved paths must stay inside the configured root.

Skill metadata, instructions, and reference documents are local file content. ForgeX treats them as untrusted task guidance: they cannot change higher-priority instructions, permission rules, or security boundaries. Skills do not grant tools, approvals, filesystem access, or command execution. ForgeX does not execute bundled scripts or load `assets/` files.

## Reference files

When `load_skill` first loads a skill body, it also returns up to 64 Markdown paths under that skill's `references/` directory. The bounded scan inspects at most 128 entries and eight directory levels. The Agent can call `load_skill` again with the exact `reference_path` shown by the first result; reference contents are read only for that call. Paths must stay inside `references/`, use Markdown files, contain no `..` segments, and cannot traverse symbolic links. Each reference is limited to 64 KiB. Oversized or unsafe files fail closed and are reported in `reference_warnings`.

## Diagnostics

Use `forgex skills list` to show skills visible to the current workspace and user. It accepts `--config <path>` to resolve the same workspace root used by the Agent, and `--json` for automation. `forgex skills validate` reports discovered metadata, filesystem warnings, and reference-file issues such as unsafe links, unreadable or oversized Markdown, invalid paths, or reference scan limits; it exits with status `1` when it finds a problem. Unknown actions return status `2`. The command checks what ForgeX can discover; folders outside the supported roots are not included.

## Use

Add a skill folder in one of the locations above, then start a new ForgeX session. Ask for a task that matches the description; ForgeX will expose the catalog and can load the instructions on demand. The skill name and description are read at startup, so restart the session after changing metadata.
