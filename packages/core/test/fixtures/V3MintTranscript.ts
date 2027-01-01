import { taggedHash } from '@cashu/cashu-ts';
import { concatBytes, hexToBytes, numberToBytesBE } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';

// Independent NUT-00 encoding for the HTTP test mint. Fixture amounts are safe integers.
function record(type: number, value: Uint8Array) {
  return concatBytes(Uint8Array.of(type), numberToBytesBE(value.length, 2), value);
}

function amount(value: number) {
  if (value === 0) return new Uint8Array();
  return numberToBytesBE(BigInt(value), Math.ceil(value.toString(16).length / 2));
}

export function v3MintTranscript(
  quoteId: string,
  lockKey: string,
  draw: number,
  issued: number,
  outputs: { id: string; amount: number; B_: string }[],
) {
  const { transcript, digest, inputs } = v3BatchMintTranscript(
    [{ quoteId, lockKey, draw, issued }],
    outputs,
  );
  return { transcript, digest, ...inputs[0]! };
}

export function v3BatchMintTranscript(
  members: { quoteId: string; lockKey: string; draw: number; issued: number }[],
  outputs: { id: string; amount: number; B_: string }[],
) {
  const records = members.map(({ quoteId, lockKey, draw, issued }) =>
    record(
      0x12,
      concatBytes(
        record(1, amount(draw)),
        record(2, new TextEncoder().encode(quoteId)),
        record(3, hexToBytes(lockKey)),
        record(4, amount(issued)),
      ),
    ),
  );
  const transcript = concatBytes(
    ...records,
    ...outputs.map((output) =>
      record(
        0x21,
        concatBytes(
          record(1, amount(output.amount)),
          record(2, hexToBytes(output.id)),
          record(3, sha256(hexToBytes(output.B_))),
        ),
      ),
    ),
  );
  const digest = sha256(transcript);
  const inputs = records.map((input) => {
    const inputId = sha256(input);
    return { inputId, inputDigest: taggedHash('Cashu_TransactionInput', digest, inputId) };
  });
  return { transcript, digest, inputs };
}
