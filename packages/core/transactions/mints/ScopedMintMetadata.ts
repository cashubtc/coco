import { Amount, isBlsKeyset } from '@cashu/cashu-ts';
import { normalizeUnit } from '@core/amounts.ts';
import { ProofValidationError, UnknownMintError } from '@core/models/Error.ts';
import {
  selectActiveOutputKeyset,
  checkOutputKeysets,
  type OutputKeysetPolicy,
} from '@core/proofs/KeysetSelection.ts';
import type { MintMetadataApplyResult, MintMetadataObservation } from '@core/mints/MintMetadata.ts';
import type { MintRepository, KeysetRepository } from '@core/repositories';

/** Mint metadata reads and mutations within an existing transaction; never opens or commits one. */
export interface ScopedMintMetadata {
  activeOutputKeysetId(mintUrl: string, unit: string, policy: OutputKeysetPolicy): Promise<string>;
  assertCanMint(mintUrl: string, method: string, unit: string, amount: Amount): Promise<void>;
  assertCanMelt(mintUrl: string, method: string, unit: string): Promise<void>;
  assertTrusted(mintUrl: string): Promise<void>;
  assertSupports(mintUrl: string, nuts: readonly (7 | 9 | 20)[]): Promise<void>;
  applyObservation(
    observation: MintMetadataObservation,
    options?: { force?: boolean; trustNewMint?: boolean },
  ): Promise<MintMetadataApplyResult>;
  /**
   * Return inactive keysets, including those omitted by the mint. Missing or unverifiable
   * stored keys block authorization without permitting a replacement.
   */
  findInactiveKeysets(
    mintUrl: string,
    unit: string,
    keysetIds: readonly string[],
    policy: OutputKeysetPolicy,
  ): Promise<string[]>;
}

/** Cache persistence shared by owning transactions; remote metadata cannot change mint trust. */
export class RepositoryScopedMintMetadata implements ScopedMintMetadata {
  constructor(
    private readonly mints: MintRepository,
    private readonly keysets: KeysetRepository,
  ) {}

  async activeOutputKeysetId(
    mintUrl: string,
    unit: string,
    policy: OutputKeysetPolicy,
  ): Promise<string> {
    return selectActiveOutputKeyset(
      mintUrl,
      unit,
      await this.keysets.getKeysetsByMintUrl(mintUrl),
      policy,
    ).id;
  }

  async assertCanMint(
    mintUrl: string,
    method: string,
    unit: string,
    amount: Amount,
  ): Promise<void> {
    await this.assertTrusted(mintUrl);
    const mint = await this.mints.findMintByUrl(mintUrl);
    const settings = mint?.mintInfo.nuts['4'];
    const capability = settings?.methods?.find(
      (entry) => entry.method === method && normalizeUnit(entry.unit) === normalizeUnit(unit),
    );
    if (settings?.disabled || !capability)
      throw new ProofValidationError(`NUT-04 method ${method} does not support unit ${unit}`);
    if (
      method !== 'onchain' &&
      ((capability.min_amount != null && amount.lessThan(Amount.from(capability.min_amount))) ||
        (capability.max_amount != null && amount.greaterThan(Amount.from(capability.max_amount))))
    )
      throw new ProofValidationError(`Mint amount is outside NUT-04 limits for ${method} ${unit}`);
  }

  async assertCanMelt(mintUrl: string, method: string, unit: string): Promise<void> {
    await this.assertTrusted(mintUrl);
    const mint = await this.mints.findMintByUrl(mintUrl);
    const settings = mint?.mintInfo.nuts['5'];
    const capability = settings?.methods?.find(
      (entry) => entry.method === method && normalizeUnit(entry.unit) === normalizeUnit(unit),
    );
    if (settings?.disabled || !capability)
      throw new ProofValidationError(`NUT-05 method ${method} does not support unit ${unit}`);
  }

  async assertTrusted(mintUrl: string): Promise<void> {
    if (!(await this.mints.isTrustedMint(mintUrl)))
      throw new UnknownMintError(`Mint ${mintUrl} is not trusted`);
  }

  async assertSupports(mintUrl: string, nuts: readonly (7 | 9 | 20)[]): Promise<void> {
    const mint = await this.mints.findMintByUrl(mintUrl);
    for (const nut of nuts) {
      if (!mint?.mintInfo.nuts[nut]?.supported)
        throw new ProofValidationError(`Mint does not support NUT-${nut}`);
    }
  }

  async findInactiveKeysets(
    mintUrl: string,
    unit: string,
    keysetIds: readonly string[],
    policy: OutputKeysetPolicy,
  ): Promise<string[]> {
    const stored = [];
    for (const id of keysetIds) {
      const keyset = await this.keysets.getKeysetById(mintUrl, id);
      if (keyset) stored.push(keyset);
    }
    return checkOutputKeysets(mintUrl, stored, unit, keysetIds, policy);
  }

  async applyObservation(
    observation: MintMetadataObservation,
    options?: { force?: boolean; trustNewMint?: boolean },
  ): Promise<MintMetadataApplyResult> {
    const current = await this.mints.findMintByUrl(observation.mintUrl);
    // Request timestamps have second precision, so keep the first commit on ties unless the
    // caller forced a refresh (for example, after a keyset rejection invalidated the cache).
    if (
      current &&
      (options?.force
        ? current.updatedAt > observation.observedAt
        : current.updatedAt >= observation.observedAt)
    ) {
      return {
        applied: false,
        metadata: {
          mint: current,
          keysets: (await this.keysets.getKeysetsByMintUrl(current.mintUrl)).filter(
            (keyset) => !isBlsKeyset(keyset.id),
          ),
        },
      };
    }
    // Omission retires a keyset but retains its keys for Restore. A failed verification
    // leaves the last verified entry unchanged, including its activity status.
    const advertised = new Set(
      observation.advertisedKeysetIds ?? observation.keysets.map(({ id }) => id),
    );
    for (const stored of await this.keysets.getKeysetsByMintUrl(observation.mintUrl)) {
      if (stored.active && !isBlsKeyset(stored.id) && !advertised.has(stored.id)) {
        await this.keysets.updateKeyset({ ...stored, active: false });
      }
    }
    for (const keyset of observation.keysets) {
      await this.keysets.addKeyset(keyset);
    }
    const mint = {
      ...(current ?? {
        mintUrl: observation.mintUrl,
        name: observation.mintUrl,
        trusted: options?.trustNewMint ?? false,
        createdAt: observation.observedAt,
      }),
      mintInfo: observation.mintInfo,
      updatedAt: observation.observedAt,
    };
    await this.mints.addOrUpdateMint(mint);
    const keysets = await this.keysets.getKeysetsByMintUrl(mint.mintUrl);
    return {
      applied: true,
      metadata: { mint, keysets: keysets.filter((keyset) => !isBlsKeyset(keyset.id)) },
    };
  }
}
