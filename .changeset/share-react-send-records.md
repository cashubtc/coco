---
'@cashu/coco-react': patch
---

Share the latest Send record across `useSendOperation` observers on the same Manager.
Concurrent observers reuse one initial read, older revisions cannot replace newer records,
and changing Managers reloads the selected Send.
