---
'@cashu/coco-core': major
---

Coco now starts all event listeners synchronously in registration order, including those registered
through `Manager` and `PluginContext`. Commands, later listeners and disposal no longer wait for
listener promises. Listener failures are reported by event name only.

If your code depends on a listener finishing, track and await that work explicitly. Listeners
can await commands on the same operation or mint, and application listeners can await `dispose()`.
Coco still awaits plugin lifecycle hooks and their cleanup functions.
