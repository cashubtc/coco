import type { Manager } from '@cashu/coco-core';
import { expectTypeOf, it } from 'vitest';
import type {
  useMeltOperation,
  useMintOperation,
  useReceiveOperation,
  useSendOperation,
} from '../index';

type Send = ReturnType<typeof useSendOperation>;
type Receive = ReturnType<typeof useReceiveOperation>;
type Mint = ReturnType<typeof useMintOperation>;
type Melt = ReturnType<typeof useMeltOperation>;
type Ops = Manager['ops'];

it('binds only the operation ID and preserves command arguments and results', () => {
  expectTypeOf<Send['prepare']>().toEqualTypeOf<Ops['send']['prepare']>();
  expectTypeOf<Receive['prepare']>().toEqualTypeOf<Ops['receive']['prepare']>();
  expectTypeOf<Mint['prepare']>().toEqualTypeOf<Ops['mint']['prepare']>();
  expectTypeOf<Melt['prepare']>().toEqualTypeOf<Ops['melt']['prepare']>();
  expectTypeOf<Send['execute']>().toEqualTypeOf<
    (options?: { memo?: string }) => ReturnType<Ops['send']['execute']>
  >();
  expectTypeOf<Receive['execute']>().toEqualTypeOf<() => ReturnType<Ops['receive']['execute']>>();
  expectTypeOf<Mint['checkPayment']>().toEqualTypeOf<
    () => ReturnType<Ops['mint']['checkPayment']>
  >();
  expectTypeOf<Mint['finalize']>().toEqualTypeOf<() => ReturnType<Ops['mint']['finalize']>>();
  expectTypeOf<Melt['execute']>().toEqualTypeOf<() => ReturnType<Ops['melt']['execute']>>();
  type WithReason = (reason?: string) => Promise<void>;
  expectTypeOf<Receive['cancel']>().toEqualTypeOf<WithReason>();
  expectTypeOf<Melt['cancel']>().toEqualTypeOf<WithReason>();
  expectTypeOf<Melt['reclaim']>().toEqualTypeOf<WithReason>();
});

it('limits pending to the commands available on each hook', () => {
  type Common = 'prepare' | 'execute' | 'refresh' | null;
  type Transfer = Common | 'cancel' | 'finalize' | 'reclaim';
  expectTypeOf<Send['pending']>().toEqualTypeOf<Transfer>();
  expectTypeOf<Melt['pending']>().toEqualTypeOf<Transfer>();
  expectTypeOf<Receive['pending']>().toEqualTypeOf<Common | 'cancel'>();
  expectTypeOf<Mint['pending']>().toEqualTypeOf<Common | 'checkPayment' | 'finalize'>();
});

it('exposes a nullable action error on every operation hook', () => {
  expectTypeOf<Send['actionError']>().toEqualTypeOf<Error | null>();
  expectTypeOf<Receive['actionError']>().toEqualTypeOf<Error | null>();
  expectTypeOf<Mint['actionError']>().toEqualTypeOf<Error | null>();
  expectTypeOf<Melt['actionError']>().toEqualTypeOf<Error | null>();
});
