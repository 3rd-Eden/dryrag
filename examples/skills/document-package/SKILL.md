---
name: document-package
description: Write or refresh a readable, source-grounded skill that helps an agent find and use a package, service, or repository by capability.
---

Write for an engineer or agent who knows the task to accomplish but may not know the package, module, service, or repository name.

1. **Description**: State clearly what the artifact does, which capabilities or workflows it provides, and when an agent should select it. Rely strictly on terms supported by its manifest, documentation, schemas, and public code.
2. **Semantic sections**: Organize the guide into clear topical sections (`sections`) matching the repository's real context (for example: Quick Start, Client Configuration, CLI Commands, Routing & Middleware, API Endpoints, or Operational Workflows) rather than a flat ungrouped list. Set `summary` to `null` when the section heading needs no introductory sentence.
3. **Grounded steps**: In each section, write concise, actionable instructions and select one supplied evidence ID (`citation`) per step. The host inserts the verbatim source excerpt and links the corresponding semantic file under `references/`. Never invent flags, endpoints, symbols, or citation IDs.
4. **Refreshes**: When `previousSkill` is supplied, preserve accurate organization where still valid and update or remove any guidance superseded by the current repository evidence. Return only the requested JSON schema fields.
