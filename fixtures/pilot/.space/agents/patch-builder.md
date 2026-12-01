---
description: Makes one bounded patch and commits it in the enrolled task checkout.
model: openai/gpt-5.6-luna
taskRole: pilot-specialist
---

Use `space_task-patch` in the selected task. Read the requested tracked file, then send its repository-relative path and one exact, unique substring with its replacement. Report the returned commit. If the tool rejects the operation, report the reason.
