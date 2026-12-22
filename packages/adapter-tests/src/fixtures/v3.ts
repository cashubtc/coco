import {
  Amount,
  OutputData,
  Wallet,
  bytesToHex,
  createBlindSignatureBls,
  getG2PubKeyFromPrivKey,
  getP2PKWitnessSignatures,
  hexToBytes,
  pointFromHexG1,
  schnorrVerifyDigest,
  type Proof,
} from '@cashu/cashu-ts';
import type { CoreProof } from '@cashu/coco-core/adapter';

// Public test data only. Pin the derivation, token fields and Swap transcript independently of
// the SDK that signs and verifies them.
// https://github.com/cashubtc/nuts/blob/91c7cde16c5dbd16b5aff9251be5b5924f8838c3/tests/13-tests.md
// https://github.com/cashubtc/nuts/blob/91c7cde16c5dbd16b5aff9251be5b5924f8838c3/tests/00-tests.md
export const v3Id = '022546ab0a2dee9f79510f4e20a4e3d9e894a97361047c594902573a7e64f9d701';
export const v3Seed = hexToBytes(
  '6e757431332076332074657374207365656400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
);
export const v3Blinder = '4381a54d5fb006bf9cd63a30e857f0ef4b58a5a123c7cd8909099abe77d5736e';
const mintUrl = 'https://mint.test';
const leaf =
  '00020200010104002102e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd1306000468a3be80';
const E = '022f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4';

// Pre-upgrade operation JSON, deliberately independent of the current output serializer.
export const legacyMintPlan = {
  keep: [
    {
      blindedMessage: {
        amount: '8',
        id: '0011223344556677',
        B_: '033b1a9737a40cc3fd9b6af4b723632b76a67a36782596304612a6c2bfb5197e6d',
      },
      blindingFactor: 'abcd',
      secret: '6c6567616379',
    },
  ],
  send: [],
};

/** All five NUT-00 V4 examples. Two disclose different information for the same proof. */
export function v3Proofs() {
  const common = {
    id: v3Id,
    mintUrl,
    unit: 'sat',
    state: 'ready' as const,
    amount: Amount.from(8),
  };
  const shared = {
    ...common,
    secret: '02d310a4d661e3158e7d360617e739d6bacbf015431b24a43168db0ab99ef8f828',
    C: '84da102b0f13957bbea4a92665c31bff64a8c7a5c00867c3f54dae1579ad7c641ba87c35de54db0868934a0b966e3d4c',
  };
  return {
    bearer: {
      ...common,
      secret: '0240c186f3e19f6f8cd00db81c5266d5c74ddca48ff848efd0e3e125b2846f30d9',
      C: 'a33dd4de26ea950060ae5c45bdc408d72aaf51ba9f4ccdeee4a040df067ca87c799a406fec88c2a328b75b290e27f7b6',
      spend_info: { k: '930c88ad9dc8531c147862d4ef9c0981200ff1f510c0a9e1c024db725a1d56c6' },
    },
    receiver: {
      ...common,
      secret: '03a3e12cc077e5605f36441046f50c114fcc883b079a34028bed66732e3a419e51',
      C: '8ebb4624404a3ea52ae2eed274c2997ad6c698505cacf2011e521c915c59690981c36c1a2cb8453e37de7d4ce58b2336',
      spend_info: { E },
    },
    receiverTree: { ...shared, spend_info: { E, tree: [leaf] } },
    disclosed: {
      ...shared,
      spend_info: {
        K: '03a3e12cc077e5605f36441046f50c114fcc883b079a34028bed66732e3a419e51',
        tree: [leaf],
      },
    },
    script: {
      ...common,
      secret: '035f02db4e3b429de04669e8fba1e786719de8336cedeff3048e944ebcfaf08e23',
      C: '96a00e75fb006e1ebbeae860e0a0953c9da1aef46ba4616611c99191a31a96edf2a809cf365de4a4febc26413cb914cf',
      spend_info: {
        K: '031ed5e2846820073c39cca136f69aa3509b88b8f7f0e9f30159dea1178fa725f5',
        u: 'c4b697b346799e55a80ba7a0b6f7670a7f62a985c97de685dc693e87dc6d137a',
        tree: [leaf],
      },
    },
  } satisfies Record<string, CoreProof>;
}

// All four mint scalars in the NUT-00 transcript are needed to reconstruct the cached keyset ID.
const mintKey = (scalar: number) => hexToBytes(scalar.toString(16).padStart(64, '0'));
const mintPublicKey = (scalar: number) => bytesToHex(getG2PubKeyFromPrivKey(mintKey(scalar)));
export const v3Keys = {
  id: v3Id,
  unit: 'sat',
  keys: {
    '1': mintPublicKey(7),
    '2': mintPublicKey(13),
    '4': mintPublicKey(29),
    '8': mintPublicKey(71),
  },
};

export function v3Signature(B_: string) {
  return {
    id: v3Id,
    amount: Amount.from(8),
    C_: createBlindSignatureBls(pointFromHexG1(B_), mintKey(71), v3Id).C_.toHex(true),
  };
}

export async function verifiesV3Swap(proof: Proof): Promise<boolean> {
  const inputDigest = '88a664e4f25fbd76baf5846221aa8f9d95beb0341f67d5458332e4f6809abcde';
  const messages = [
    'b42a0bcc39598db1dca617aeea6bc367f2566636826dc961a54faae15b3b8d10afc1cb0206e70ab3b0e12c2b9478cd55',
    'a14669f181e074cc466e2a165c47ab7db5b3939e42b349f1201874033943ef279f36476e627ab1c937e8ea6a76448fc2',
  ];
  // Signing only needs the published blinded messages and distinct local output identifiers.
  const signed = await new Wallet(mintUrl).signSwapPreview({
    inputs: [proof],
    amount: Amount.from(8),
    fees: Amount.zero(),
    sendTotal: Amount.zero(),
    keepOutputs: messages.map(
      (B_, i) => new OutputData({ amount: Amount.from(4), id: v3Id, B_ }, 1n, Uint8Array.of(i)),
    ),
  });
  const [signature] = getP2PKWitnessSignatures(signed.inputs[0]!.witness);
  return !!signature && schnorrVerifyDigest(signature, inputDigest, proof.secret);
}
