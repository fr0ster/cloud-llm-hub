---
name: abap-read-source
description: Load ABAP source evidence via MCP, reading large sources by outline and selected elements before analysis
---

# abap-read-source

## Steps

1. Use `GetProgram` with `part: "size"` to assess the main source on onprem or cloud.
2. Use `GetIncludesList` to identify the report's includes.
3. For large sources, use `GetObjectOutline` with `view: "kinds"`, then
   `view: "parts"` and filters to find the relevant elements.
4. Use `GetSourcePart` with the selected refs or addresses for the evidence
   needed. Use `GetProgram` or `GetInclude` for small sources or when a whole
   source is explicitly required. On legacy, use supported source and range reads.

## Output

List every loaded artifact:
- main program
- includes (name + type)
- enhancements / BAdIs found (name + implementation class/FM)
- anything inaccessible — mark as missing, never invent

## If MCP returns an error

If any step fails with an authorization error (401, "Nicht autorisiert", or similar):
- Stop immediately.
- Report the error to the user: which tool failed, what the error was, what access is needed.
- Do NOT proceed to analysis. Do NOT produce a document with "unknown" or "undetermined" sections.
