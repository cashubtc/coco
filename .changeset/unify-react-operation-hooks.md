---
'@cashu/coco-react': major
---

Migrate `useSendOperation`, `useReceiveOperation`, `useMintOperation` and `useMeltOperation`
to a shared contract. Components observing the same operation on a Manager share its latest record.

- Render `operation` in place of `currentOperation`. Use the return value of `execute()` in place
  of `executeResult`. Send accepts `execute({ memo })`. Receive and Melt accept `cancel(reason)`,
  and Melt accepts `reclaim(reason)`.
- Replace `status`, `isError` and `error` with `pending` for the running command and `readError`
  for read failures. `isLoading` covers the first read without a record. Catch rejected commands
  on their promises. A failed follow-up read preserves the command outcome and last record.
- Use `useManager().ops` for list and quote queries. Derive query types from the Manager methods
  and command names from the hook's `pending` field. The query aliases and `OperationHookStatus`
  are removed.
- Change the argument's ID to follow another operation or call `prepare(input)` to select a
  new one. Changing selection or calling `reset()` leaves submitted work running.
- Passing a different Manager to either provider remounts its children. Pass a persisted ID
  to resume work in the new Coco Session. `CocoCashuProvider` still reads `config` only on mount.
