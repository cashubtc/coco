---
'@cashu/coco-react': patch
---

Share the latest Send record across `useSendOperation` observers on the same Manager.
Concurrent observers reuse one initial read. Older revisions cannot replace newer records.
