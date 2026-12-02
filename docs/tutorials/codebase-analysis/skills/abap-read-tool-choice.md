Pick the ABAP read tool by object type for ABAP source loading.

For a large source on onprem or cloud, first request `part: "size"`.
Use `GetObjectOutline` with `view: "kinds"`, then `view: "parts"` with
the relevant filters. Read only the needed elements with `GetSourcePart`,
using the outline's addresses or refs. On legacy, use supported source
reads and line ranges.
