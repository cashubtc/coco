// Selected fields from the merged Cashu NUTs #443 vectors, grouped by source file.
// https://github.com/cashubtc/nuts/tree/91c7cde16c5dbd16b5aff9251be5b5924f8838c3/tests
// All private keys here are published test values.

// 02-tests.md
export const satKeys = {
  '1': '8d0273f6bf31ed37c3b8d68083ec3d8e20b5f2cc170fa24b9b5be35b34ed013f9a921f1cad1644d4bdb14674247234c8049cd1dbb2d2c3581e54c088135fef36505a6823d61b859437bfc79b617030dc8b40e32bad1fa85b9c0f368af6d38d3c',
  '2': '8bf78a97086750eb166986ed8e428ca1d23ae3bbf8b2ee67451d7dd84445311e8bc8ab558b0bc008199f577195fc39b7152110e866f1a6e8c5348f6e005dbd93de671b7d0fbfa04d6614bcdd27a3cb2a70f0deacb3608ba95226268481a0be7c',
  '4': '8c60dae92451206390e30b5daa7151d63624dee496753c87dd54eadc92dc9602081fae02a1a53bac97e984a571923a5d0a29e38da2d42fd4712052800c7c8dd6e94fd9f506e946068aaac799d60b94c2d7515769ffdd32ea95d3910330ec47de',
  '8': 'a55dafcdf339360f74e3fd32296d062d5e36db3c2570e13a889b38502c0ff71864b19e324bc9c661c29b07c9cc378b5919c1656979648d7c3ef4bd6501fcc96490a34e47fe25afc8b14d60f1c3772138acaf8a0a5e4f940f57206eba74fdc973',
};

export const keysetIds = {
  sat: '022546ab0a2dee9f79510f4e20a4e3d9e894a97361047c594902573a7e64f9d701',
  fee: '027f0dcd008156363a8418b88f38ddd5155a38c46a3f27c15c7eb40ec5f04cb4b3',
  extended: '02702cd6e26896f475e65f8445ed5c461f3749810a3540908db2d0dd44c6122cf7',
  auth: '0245806e75095be59688cdbedb9493988f011dd767ed52f4add9bc845bdebb6574',
};

export const key16 =
  '85d1b90a8e1324cc9ee410bf8aaebbb3a498ecd60231f5bedd4475c6d554adbd1e0a6d8e0a4a67d800d4c0051d9c3aa40ac6a7418e671b2c59446f739db6debd10ecb6ab7683dd580c18f5d1237bf6c6421795b7d1ce7f5377f14bd3880dcf94';

// 13-tests.md
export const seedHex =
  '6e757431332076332074657374207365656400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';

export const derivations = [
  {
    counter: 0,
    secret_key: '930c88ad9dc8531c147862d4ef9c0981200ff1f510c0a9e1c024db725a1d56c6',
    secret: '0240c186f3e19f6f8cd00db81c5266d5c74ddca48ff848efd0e3e125b2846f30d9',
    blinding_factor: '4381a54d5fb006bf9cd63a30e857f0ef4b58a5a123c7cd8909099abe77d5736e',
    nums_offset: 'c4b697b346799e55a80ba7a0b6f7670a7f62a985c97de685dc693e87dc6d137a',
    Y: '90f53b3088936b80ecfcc065a0746c5c1843ffd4527dbe3b9aba5a6109aed338ddc0f109511e9dfd37342aa99dd816d8',
  },
  {
    counter: 1,
    secret_key: 'a2ac179175fc3bb7c8cf05542193017a0d33b3316ea5d8a97777c7660d2a55b6',
    secret: '0385fe6eb0608c6b5241e0fd86ebbd5dd30a6a97a0014a110c0c6297001147e5be',
    blinding_factor: '2349fa461401f98e1ffa80d34baf1c11bbe62014bbd076985229f0706cda83f1',
    nums_offset: '1b864ba8bba906c1bd1b56e58c1b0fe4ee8d3bea42849309102c81a8854f312d',
  },
  {
    counter: 2,
    secret_key: 'fec1f9c77a85ea144b6ea2ecd90a61a226855b4ed692a7e8c7db7afb600f7205',
    secret: '0390617487ad222beef9f247dbfbd5993313a2d5235add388bd868969c594794a2',
    blinding_factor: '7121cd4ce638011afaea356eefe1834b03a86080064c7c28f1eab45c32d7b06e',
    nums_offset: 'b19ab48593e7ad6fc3c68c23697b6b2544920a1949ca234a6d10a2cdb6455922',
  },
  {
    counter: 3,
    secret_key: '1aa7018e67ac4655d3d6dd120a2c715adb6bcd6b54dbf90a685ae452916edb61',
    secret: '039e49f114e0ab5f616b996e93f04ae265e29282df093c08996c093f1fcbb4385f',
    blinding_factor: '46186ec0f98f00aaf51a7cb59472c65e35a33f94e2785b6b384d1666b9c1759c',
    nums_offset: '3ee8a5612ad8ff4a6f5b7bcf5b6bef7c7a2379fc789401e8e03afbf32da6dfad',
  },
];

export const leafKeys = [
  {
    counter: 0,
    index: 0,
    privkey: 'e6573de10fb740e60350346f7a90e15dfff01efb476c745018f59b6ab5132644',
    pubkey: '036ed2c40140c79e5080a15e88cb55f7c08c0107b465cfef8ddcfe66a2ba3532f9',
  },
  {
    counter: 0,
    index: 1,
    privkey: '2ab582bed4c0a4c0d746b8bfbe906cf7d7becf88f4dfe66cd194851c64d44bb1',
    pubkey: '0369e4632867bd810a4a7065494b48c7fda2dd6ec4eba4fd93ce545bd32d5c45df',
  },
  {
    counter: 0,
    index: 2,
    privkey: '520f39607492fad03cf0b2c44929680ef3b0955adf20a9b2d9b64b18bffaeaa4',
    pubkey: '037864253663cfeadc8bd3d5d573ca1858378951bbd7fe971712940f38c4c47c86',
  },
];

// 20-test.md
export const quoteMnemonic =
  'half depart obvious quality work element tank gorilla view sugar picture humble';

export const quotePubkeys = [
  '03062837166e56114b59a4d1fd3a5a812bf7aadc1dde758428cf943d80acd41539',
  '02b47d9d41725f5ce6f08c874835cef25376cb1e95f6cb073fef52ca8fd986cf15',
  '029acbd3a46fd75bc05ba0226d0b4d909b2fb6e96c80544a094a1a3567737e44d3',
  '0373e4a42fbe0a4e18aadb57cf500b655f2446b4071ee579121d2ed8905bcc49c2',
  '02b8709bfce17c10f1864f5218844533ae60930d52089669b317d8b5f474eec071',
];

// 00-tests.md
export const tokens = [
  {
    secret: '0240c186f3e19f6f8cd00db81c5266d5c74ddca48ff848efd0e3e125b2846f30d9',
    C: 'a33dd4de26ea950060ae5c45bdc408d72aaf51ba9f4ccdeee4a040df067ca87c799a406fec88c2a328b75b290e27f7b6',
    spend_info: {
      k: '930c88ad9dc8531c147862d4ef9c0981200ff1f510c0a9e1c024db725a1d56c6',
    },
    token:
      'cashuBo2FtcWh0dHBzOi8vbWludC50ZXN0YXVjc2F0YXSBomFpSAIlRqsKLe6fYXCBpGFhCGFzeEIwMjQwYzE4NmYzZTE5ZjZmOGNkMDBkYjgxYzUyNjZkNWM3NGRkY2E0OGZmODQ4ZWZkMGUzZTEyNWIyODQ2ZjMwZDlhY1gwoz3U3ibqlQBgrlxFvcQI1yqvUbqfTM3u5KBA3wZ8qHx5mkBv7IjCoyi3WykOJ_e2YnNpoWFrWCCTDIitnchTHBR4YtTvnAmBIA_x9RDAqeHAJNtyWh1Wxg',
  },
  {
    secret: '03a3e12cc077e5605f36441046f50c114fcc883b079a34028bed66732e3a419e51',
    C: '8ebb4624404a3ea52ae2eed274c2997ad6c698505cacf2011e521c915c59690981c36c1a2cb8453e37de7d4ce58b2336',
    spend_info: {
      E: '022f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4',
    },
    token:
      'cashuBo2FtcWh0dHBzOi8vbWludC50ZXN0YXVjc2F0YXSBomFpSAIlRqsKLe6fYXCBpGFhCGFzeEIwM2EzZTEyY2MwNzdlNTYwNWYzNjQ0MTA0NmY1MGMxMTRmY2M4ODNiMDc5YTM0MDI4YmVkNjY3MzJlM2E0MTllNTFhY1gwjrtGJEBKPqUq4u7SdMKZetbGmFBcrPIBHlIckVxZaQmBw2waLLhFPjfefUzliyM2YnNpoWFlWCECL4veTRoHIJNVtKclClxRKOiLhL3cYZq3y6jVabJA7-Q',
  },
  {
    secret: '02d310a4d661e3158e7d360617e739d6bacbf015431b24a43168db0ab99ef8f828',
    C: '84da102b0f13957bbea4a92665c31bff64a8c7a5c00867c3f54dae1579ad7c641ba87c35de54db0868934a0b966e3d4c',
    spend_info: {
      E: '022f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4',
      tree: [
        '00020200010104002102e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd1306000468a3be80',
      ],
    },
    token:
      'cashuBo2FtcWh0dHBzOi8vbWludC50ZXN0YXVjc2F0YXSBomFpSAIlRqsKLe6fYXCBpGFhCGFzeEIwMmQzMTBhNGQ2NjFlMzE1OGU3ZDM2MDYxN2U3MzlkNmJhY2JmMDE1NDMxYjI0YTQzMTY4ZGIwYWI5OWVmOGY4MjhhY1gwhNoQKw8TlXu-pKkmZcMb_2Sox6XACGfD9U2uFXmtfGQbqHw13lTbCGiTSguWbj1MYnNpomFlWCECL4veTRoHIJNVtKclClxRKOiLhL3cYZq3y6jVabJA7-RhdIFYMQACAgABAQQAIQLkk9vxwQ2A81geSQSTCxQEzGwTkA7gdYR0-pSr6MTNEwYABGijvoA',
  },
  {
    secret: '02d310a4d661e3158e7d360617e739d6bacbf015431b24a43168db0ab99ef8f828',
    C: '84da102b0f13957bbea4a92665c31bff64a8c7a5c00867c3f54dae1579ad7c641ba87c35de54db0868934a0b966e3d4c',
    spend_info: {
      K: '03a3e12cc077e5605f36441046f50c114fcc883b079a34028bed66732e3a419e51',
      tree: [
        '00020200010104002102e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd1306000468a3be80',
      ],
    },
    token:
      'cashuBo2FtcWh0dHBzOi8vbWludC50ZXN0YXVjc2F0YXSBomFpSAIlRqsKLe6fYXCBpGFhCGFzeEIwMmQzMTBhNGQ2NjFlMzE1OGU3ZDM2MDYxN2U3MzlkNmJhY2JmMDE1NDMxYjI0YTQzMTY4ZGIwYWI5OWVmOGY4MjhhY1gwhNoQKw8TlXu-pKkmZcMb_2Sox6XACGfD9U2uFXmtfGQbqHw13lTbCGiTSguWbj1MYnNpomFpWCEDo-EswHflYF82RBBG9QwRT8yIOweaNAKL7WZzLjpBnlFhdIFYMQACAgABAQQAIQLkk9vxwQ2A81geSQSTCxQEzGwTkA7gdYR0-pSr6MTNEwYABGijvoA',
  },
  {
    secret: '035f02db4e3b429de04669e8fba1e786719de8336cedeff3048e944ebcfaf08e23',
    C: '96a00e75fb006e1ebbeae860e0a0953c9da1aef46ba4616611c99191a31a96edf2a809cf365de4a4febc26413cb914cf',
    spend_info: {
      K: '031ed5e2846820073c39cca136f69aa3509b88b8f7f0e9f30159dea1178fa725f5',
      u: 'c4b697b346799e55a80ba7a0b6f7670a7f62a985c97de685dc693e87dc6d137a',
      tree: [
        '00020200010104002102e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd1306000468a3be80',
      ],
    },
    token:
      'cashuBo2FtcWh0dHBzOi8vbWludC50ZXN0YXVjc2F0YXSBomFpSAIlRqsKLe6fYXCBpGFhCGFzeEIwMzVmMDJkYjRlM2I0MjlkZTA0NjY5ZThmYmExZTc4NjcxOWRlODMzNmNlZGVmZjMwNDhlOTQ0ZWJjZmFmMDhlMjNhY1gwlqAOdfsAbh676uhg4KCVPJ2hrvRrpGFmEcmRkaMalu3yqAnPNl3kpP68JkE8uRTPYnNpo2FpWCEDHtXihGggBzw5zKE29pqjUJuIuPfw6fMBWd6hF4-nJfVhdVggxLaXs0Z5nlWoC6egtvdnCn9iqYXJfeaF3Gk-h9xtE3phdIFYMQACAgABAQQAIQLkk9vxwQ2A81geSQSTCxQEzGwTkA7gdYR0-pSr6MTNEwYABGijvoA',
  },
];

export const blindedMessages = [
  'b42a0bcc39598db1dca617aeea6bc367f2566636826dc961a54faae15b3b8d10afc1cb0206e70ab3b0e12c2b9478cd55',
  'a14669f181e074cc466e2a165c47ab7db5b3939e42b349f1201874033943ef279f36476e627ab1c937e8ea6a76448fc2',
];

export const swapDigest = '88a664e4f25fbd76baf5846221aa8f9d95beb0341f67d5458332e4f6809abcde';

export const mixedSwap = {
  legacy: {
    amount: 2,
    id: '00456a94ab4e1c46',
    secret: 'd341ee4871f1f889041e63cf0d3823c713eea6aff01e80f1719f08f9e5be98f6',
    C: '02a9acc1e48c25eeeb9289b5031cc57da9fe72f3fe2861d264bdc074209b107ba2',
  },
  transcript:
    '11008e01000108020021022546ab0a2dee9f79510f4e20a4e3d9e894a97361047c594902573a7e64f9d70103003090f53b3088936b80ecfcc065a0746c5c1843ffd4527dbe3b9aba5a6109aed338ddc0f109511e9dfd37342aa99dd816d8040030a33dd4de26ea950060ae5c45bdc408d72aaf51ba9f4ccdeee4a040df067ca87c799a406fec88c2a328b75b290e27f7b61100570100010202000800456a94ab4e1c46030021029ef117210f475254efd911de93a9d22d471e356f5b1e3f00df8c24bbb37bd3ae04002102a9acc1e48c25eeeb9289b5031cc57da9fe72f3fe2861d264bdc074209b107ba221004b01000108020021022546ab0a2dee9f79510f4e20a4e3d9e894a97361047c594902573a7e64f9d701030020567b4ba980dd0c51c80919633b384c0764b30e5250c4a8b8e3957c9f4208cdee21004b01000102020021022546ab0a2dee9f79510f4e20a4e3d9e894a97361047c594902573a7e64f9d7010300200081a8744c8f3309419a09b08f3ae7e8cdaaaaad64309b78f6fd91f61dfaf502',
  input:
    '11008e01000108020021022546ab0a2dee9f79510f4e20a4e3d9e894a97361047c594902573a7e64f9d70103003090f53b3088936b80ecfcc065a0746c5c1843ffd4527dbe3b9aba5a6109aed338ddc0f109511e9dfd37342aa99dd816d8040030a33dd4de26ea950060ae5c45bdc408d72aaf51ba9f4ccdeee4a040df067ca87c799a406fec88c2a328b75b290e27f7b6',
  inputDigest: '94a0d329d7c66c55e0c968bbb680fbb4c7f4d01f6a29f93d6a5975dd15812776',
};

export const partialMintDigest = '7754960e452ae522213f1112c6eb5946b0bac278b0a307e38927d59531ed558e';

export const meltDigests = {
  noChange: 'e5bde063cdeb9187aafc8e521a63c3463188836ff8e1c6575e60c5a045f620b6',
  change: 'b30a18aa22aabb380329dbf7e2c7915662b26a6f4b901f8799b068fb4ec2fc2f',
  fee0: 'ff335ab70d725a2c0120bcb5ac0cf123bae1782d33945c4e9f2740fc9f1caa98',
  fee1: '645620b705612d2164dec1a1f4d36777acd247288f63e19dc07de30846855575',
};

export const feeOptions = [
  {
    fee_index: 0,
    fee_reserve: 3,
    estimated_blocks: 1,
  },
  {
    fee_index: 1,
    fee_reserve: 3,
    estimated_blocks: 6,
  },
];

// 29-tests.md
export const batchQuotes = [
  {
    quote: 'quote-mint-0002',
    pubkey: '0292905560a6a511a13e383ee27e220aeffc85b7a7bc293e6935b1d3678d209812',
    privkey: '8140af6b627ddf38f9148c7266dca12d396de9266859648df699727c5b205a99',
    inputDigest: '5b87defd8dadbd2b0faf359f53b00a74b0642e5b91dd4046e0183738a812ed13',
  },
  {
    quote: 'quote-mint-0003',
    pubkey: '02b357c1ec7bdd73e4ede25d68619ee607c632409e89bcc518a82370b3f499615d',
    privkey: '5980da641d9391abed79f528dbea0b85a61cff419bc93bce744d105779413b7a',
    inputDigest: 'ac0d58749a343394a0fe5605771be16466ece1ecb331fa1aae0c92ac00136c13',
  },
] as const;

// 10-tests.md, receiver-keyed proof with a refund leaf
export const refund = {
  pubkey: '02e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13',
  leaf: '00020200010104002102e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd1306000468a3be80',
  inputDigest: 'e1d7170b89a2b6eedec90453e32b6c320dfadd590e6a6454bddec95a0e3834cd',
  scriptDigest: 'e3b48916cf9e794ad1242edf3120d354cdd252057e2f685f4afef082fe9b5545',
  signature:
    '8e78d060669184b2aad25d26dc7b332c3c75c4f669d3cfcb39c203e84ebaa8db61e8b28e161b2009b524c3bd8f554aaa498e7bf583b2870948b2c17bbca0dc7e',
};

// 22-tests.md
export const blindAuth = [
  {
    method: 'POST',
    target: '/v1/swap',
    secret: '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
    digest: 'aaa50f1820f34bc7109b375c9a41e444ce362aabbb5aa6a18b2dbff75d03a54d',
  },
  {
    method: 'GET',
    target: '/v1/mint/quote/bolt11/quote123?b=2&a=1&q=a%20b',
    secret: '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
    digest: 'ccddd0edd33747425ab506ed56ab5c0f8e83e3fd24b67282239cec87b2e98ec2',
  },
] as const;
