const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
const test = require("node:test");
const assert = require("node:assert/strict");
const {
    validatePreprodAddress,
    collectAllowedWalletAddresses,
    verifyPreprodWallet,
    buildProvenanceMetadata,
    prepareAnchorTransaction,
    assembleAndSubmitTransaction
} = require("../src/services/cardanoService");

test("validatePreprodAddress and collectAllowedWalletAddresses reject Mainnet and malformed addresses", async () => {
    const mainnetAddr =
        "addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";

    await assert.rejects(() => validatePreprodAddress(mainnetAddr), /Mainnet address detected/);
    await assert.rejects(() => validatePreprodAddress("not-an-address"), /Invalid Cardano testnet address/);

    const { Lucid, Emulator, generateEmulatorAccount } = await import("@lucid-evolution/lucid");
    const acc = generateEmulatorAccount({ lovelace: 10_000_000n });
    const emulator = new Emulator([acc]);
    const lucid = await Lucid(emulator, "Preprod");
    lucid.selectWallet.fromSeed(acc.seedPhrase);
    const validAddr = await lucid.wallet().address();

    await assert.rejects(
        () =>
            collectAllowedWalletAddresses({
                address: validAddr,
                walletAddresses: [validAddr, mainnetAddr]
            }),
        /Mainnet address detected/
    );
});

test("collectAllowedWalletAddresses deduplicates primary, used, and change addresses", async () => {
    const { Lucid, Emulator, generateEmulatorAccount } = await import("@lucid-evolution/lucid");
    const acc1 = generateEmulatorAccount({ lovelace: 10_000_000n });
    const acc2 = generateEmulatorAccount({ lovelace: 5_000_000n });
    const emulator = new Emulator([acc1, acc2]);
    const lucid = await Lucid(emulator, "Preprod");

    lucid.selectWallet.fromSeed(acc1.seedPhrase);
    const addr1 = await lucid.wallet().address();
    lucid.selectWallet.fromSeed(acc2.seedPhrase);
    const addr2 = await lucid.wallet().address();

    const collected = await collectAllowedWalletAddresses({
        address: addr1,
        changeAddress: addr2,
        walletAddresses: [addr1, addr2, addr1]
    });

    assert.equal(collected.primaryAddress, addr1);
    assert.equal(collected.changeAddress, addr2);
    assert.equal(collected.addressList.length, 2);
    assert.ok(collected.allowedAddresses.has(addr1));
    assert.ok(collected.allowedAddresses.has(addr2));
});

test("buildProvenanceMetadata enforces Cardano 64-byte metadata string limit", () => {
    const meta = buildProvenanceMetadata(
        {
            event_type: "PRODUCT_INSPECTED",
            event_hash: "a".repeat(64),
            previous_hash: "GENESIS",
            event_timestamp: "2026-12-11T12:00:00.000Z",
            hash_version: "v2"
        },
        {
            batch_id: "VERY-LONG-BATCH-ID-" + "X".repeat(80)
        }
    );

    assert.equal(meta.app, "TrustTrace");
    assert.equal(meta.v, 2);
    assert.ok(Buffer.byteLength(meta.batch, "utf8") <= 64);
    assert.ok(Buffer.byteLength(meta.hash, "utf8") <= 64);
    assert.ok(Buffer.byteLength(meta.prev, "utf8") <= 64);
    assert.ok(Buffer.byteLength(meta.ts, "utf8") <= 64);
});

test("Multi-address Eternl wallet UTxO selection spends wallet UTxOs and routes change to changeAddress", async () => {
    const { CML, Lucid, Emulator, generateEmulatorAccount, generateSeedPhrase } = await import("@lucid-evolution/lucid");

    // Simulate HD wallet: addrPrimary has 0 UTxOs, addrFunded has 15 tADA, addrChange is change address
    const accFunded = generateEmulatorAccount({ lovelace: 15_000_000n });
    const accOutsider = generateEmulatorAccount({ lovelace: 50_000_000n });

    const emulator = new Emulator([accFunded, accOutsider]);
    const lucid = await Lucid(emulator, "Preprod");

    lucid.selectWallet.fromSeed(generateSeedPhrase());
    const addrPrimary = await lucid.wallet().address();
    lucid.selectWallet.fromSeed(generateSeedPhrase());
    const addrChange = await lucid.wallet().address();
    lucid.selectWallet.fromSeed(accFunded.seedPhrase);
    const addrFunded = await lucid.wallet().address();
    lucid.selectWallet.fromSeed(accOutsider.seedPhrase);
    const addrOutsider = await lucid.wallet().address();

    // 1. Verify multi-address wallet balances are discovered even when addrPrimary has 0 tADA
    const verification = await verifyPreprodWallet({
        address: addrPrimary,
        changeAddress: addrChange,
        walletAddresses: [addrPrimary, addrFunded, addrChange],
        lucidInstance: lucid
    });

    assert.equal(verification.verified, true);
    assert.equal(verification.utxoCount, 1);
    assert.equal(verification.balanceAda, "15.000000");
    assert.deepEqual(verification.fundedAddresses, [addrFunded]);

    // 2. Prepare transaction: must spend UTxO from addrFunded and send output + change to addrChange
    const prepared = await prepareAnchorTransaction({
        eventRecord: {
            event_type: "PRODUCT_INSPECTED",
            event_hash: "c".repeat(64),
            previous_hash: "GENESIS",
            event_timestamp: "2026-12-11T12:00:00.000Z",
            hash_version: "v2"
        },
        productRecord: { batch_id: "CT-001" },
        walletAddress: addrPrimary,
        changeAddress: addrChange,
        walletAddresses: [addrPrimary, addrFunded, addrChange],
        lucidInstance: lucid
    });

    assert.equal(prepared.changeAddress, addrChange);
    assert.equal(prepared.selectedUtxoCount, 1);

    // Inspect prepared CBOR outputs: every output must go to addrChange (never outsider)
    const tx = CML.Transaction.from_cbor_hex(prepared.unsignedTxCbor);
    const outputs = tx.body().outputs();
    assert.ok(outputs.len() >= 1);
    for (let i = 0; i < outputs.len(); i++) {
        const outAddr = outputs.get(i).address().to_bech32();
        assert.equal(outAddr, addrChange);
        assert.notEqual(outAddr, addrOutsider);
    }

    // 3. Sign with accFunded key (simulating Eternl signing for the wallet's input) & submit via assemble
    lucid.selectWallet.fromSeed(accFunded.seedPhrase);
    const witnessHex = await lucid.fromTx(prepared.unsignedTxCbor).partialSign.withWallet();
    const submitted = await assembleAndSubmitTransaction({
        unsignedTxCbor: prepared.unsignedTxCbor,
        witnessSetHex: witnessHex,
        expectedEvent: {
            batch_id: "CT-001",
            event_type: "PRODUCT_INSPECTED",
            event_hash: "c".repeat(64),
            previous_hash: "GENESIS"
        },
        lucidInstance: lucid
    });

    assert.match(submitted.txHash, /^[0-9a-f]{64}$/);
    emulator.awaitBlock(1);

    const changeUtxos = await lucid.utxosAt(addrChange);
    assert.ok(changeUtxos.length >= 1);
    const changeTotal = changeUtxos.reduce((s, u) => s + BigInt(u.assets.lovelace), 0n);
    assert.ok(changeTotal > 14_000_000n && changeTotal < 15_000_000n);
});

test("prepareAnchorTransaction never spends UTxOs belonging to an unrelated wallet address", async () => {
    const { Lucid, Emulator, generateEmulatorAccount, generateSeedPhrase } = await import("@lucid-evolution/lucid");
    const accOutsider = generateEmulatorAccount({ lovelace: 50_000_000n });
    const emulator = new Emulator([accOutsider]);
    const lucid = await Lucid(emulator, "Preprod");

    lucid.selectWallet.fromSeed(generateSeedPhrase());
    const addrEmpty = await lucid.wallet().address();

    // Even if outsider address has 50 tADA, passing only addrEmpty must fail with no spendable UTxOs
    await assert.rejects(
        () =>
            prepareAnchorTransaction({
                eventRecord: {
                    event_type: "PRODUCT_INSPECTED",
                    event_hash: "d".repeat(64),
                    previous_hash: "GENESIS",
                    event_timestamp: "2026-12-11T12:00:00.000Z",
                    hash_version: "v2"
                },
                productRecord: { batch_id: "CT-001" },
                walletAddress: addrEmpty,
                changeAddress: addrEmpty,
                walletAddresses: [addrEmpty],
                lucidInstance: lucid
            }),
        /No spendable UTxOs found/
    );
});

test("assembleAndSubmitTransaction rejects CBOR with mismatched event_type or previous_hash metadata", async () => {
    const { Lucid, Emulator, generateEmulatorAccount } = await import("@lucid-evolution/lucid");
    const acc = generateEmulatorAccount({ lovelace: 15_000_000n });
    const emulator = new Emulator([acc]);
    const lucid = await Lucid(emulator, "Preprod");
    lucid.selectWallet.fromSeed(acc.seedPhrase);
    const addr = await lucid.wallet().address();

    const prepared = await prepareAnchorTransaction({
        eventRecord: {
            event_type: "PRODUCT_INSPECTED",
            event_hash: "e".repeat(64),
            previous_hash: "GENESIS",
            event_timestamp: "2026-12-11T12:00:00.000Z",
            hash_version: "v2"
        },
        productRecord: { batch_id: "CT-001" },
        walletAddress: addr,
        changeAddress: addr,
        walletAddresses: [addr],
        lucidInstance: lucid
    });

    lucid.selectWallet.fromSeed(acc.seedPhrase);
    const witnessHex = await lucid.fromTx(prepared.unsignedTxCbor).partialSign.withWallet();

    await assert.rejects(
        () =>
            assembleAndSubmitTransaction({
                unsignedTxCbor: prepared.unsignedTxCbor,
                witnessSetHex: witnessHex,
                expectedEvent: {
                    batch_id: "CT-001",
                    event_type: "PRODUCT_SHIPPED",
                    event_hash: "e".repeat(64),
                    previous_hash: "GENESIS"
                },
                lucidInstance: lucid
            }),
        /event type does not match/
    );

    await assert.rejects(
        () =>
            assembleAndSubmitTransaction({
                unsignedTxCbor: prepared.unsignedTxCbor,
                witnessSetHex: witnessHex,
                expectedEvent: {
                    batch_id: "CT-001",
                    event_type: "PRODUCT_INSPECTED",
                    event_hash: "e".repeat(64),
                    previous_hash: "f".repeat(64)
                },
                lucidInstance: lucid
            }),
        /previous_hash does not match/
    );
});

test("Offline Cardano Preprod emulator initializes via Lucid Evolution without provider access", async () => {
    const { Lucid, Emulator, generateEmulatorAccount } = await import("@lucid-evolution/lucid");
    const account = generateEmulatorAccount({ lovelace: 10_000_000n });
    const emulator = new Emulator([account]);
    const lucid = await Lucid(emulator, "Preprod");
    lucid.selectWallet.fromSeed(account.seedPhrase);

    const address = await lucid.wallet().address();
    assert.match(address, /^addr_test1/);
    assert.doesNotThrow(() => lucid.config());
});
