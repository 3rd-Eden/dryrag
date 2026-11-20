---
name: create-repository-skill
description: Create or refresh an agent skill that explains how to run a repository's test suite.
---

Author a repository testing skill. Use the current package and test inventory as evidence.
Return JSON. The description is a short catalog entry that identifies the repository test suite.
In whenToUse, explain which changes warrant running this suite. Use plain prose. Keep commands in the command field.
The command is the current npm invocation. Map every current test path to one sentence about what it covers.
If repairing a stale skill, replace obsolete instructions, including the command.
