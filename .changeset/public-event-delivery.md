---
'@cashu/coco-core': major
---

Coco now invokes `Manager` and `PluginContext` event listeners in registration order without
waiting for their promises. Listeners can await commands on the same operation or mint, and
application listeners can await `dispose()`. If your code depends on a listener finishing, track
and await that work explicitly. Plugin lifecycle hooks and their cleanup functions remain awaited.
