
require("dotenv").config();

async function testCardanoConnection() {
    try {
        const endpoint = process.env.CARDANO_BLOCKFROST_URL;
        const apiKey = process.env.DEMETER_API_KEY;

        if (!endpoint || !apiKey) {
            throw new Error("Cardano endpoint or API key is missing.");
        }

        console.log("Connecting to Cardano Preprod through Demeter...");

        const response = await fetch(`${endpoint}/health`, {
            method: "GET",
            headers: {
                project_id: apiKey
            }
        });

        const data = await response.json();

        console.log("HTTP Status:", response.status);
        console.log("Response:", data);

        if (!response.ok) {
            throw new Error("Cardano connection test failed.");
        }

        console.log("Successfully connected to Cardano Preprod!");
    } catch (error) {
        console.error("Connection error:", error.message);
    }
}

testCardanoConnection();
