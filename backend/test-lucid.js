
require("dotenv").config();

async function testLucid() {
    try {
        const { Blockfrost, Lucid } =
            await import("@lucid-evolution/lucid");

        const provider = new Blockfrost(
            process.env.CARDANO_BLOCKFROST_URL,
            process.env.DEMETER_API_KEY
        );

        const lucid = await Lucid(provider, "Preprod");

        const parameters = await lucid.config().provider.getProtocolParameters();

        console.log("Lucid Evolution connected successfully!");
        console.log("Network: Cardano Preprod");
        console.log("Protocol parameters received:", !!parameters);
        console.log("Transaction fee coefficient:", parameters.minFeeA);

    } catch (error) {
        console.error("Lucid connection failed:");
        console.error(error);
    }
}

testLucid();
