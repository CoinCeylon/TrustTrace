import { createContext, useContext, useState, useEffect, useCallback } from "react";
import { api } from "../utils/api";
import { cip30HexAddressToBech32 } from "../utils/cardano";

const WalletContext = createContext(null);

async function readCip30WalletSnapshot(cip30Api) {
  const netId = await cip30Api.getNetworkId();

  // Reject Mainnet immediately
  if (netId === 1) {
    throw new Error(
      "Cardano Mainnet detected. TrustTrace demo only allows Cardano Preprod Testnet. Please switch Eternl to Preprod."
    );
  }
  if (netId !== 0) {
    throw new Error("Unable to identify Cardano network from Eternl (CIP-30 networkId invalid).");
  }

  const [usedRaw, unusedRaw, changeRaw, rawUtxos] = await Promise.all([
    cip30Api.getUsedAddresses().catch(() => []),
    cip30Api.getUnusedAddresses().catch(() => []),
    cip30Api.getChangeAddress().catch(() => ""),
    cip30Api.getUtxos().catch(() => [])
  ]);

  const allHex = [
    ...(Array.isArray(usedRaw) ? usedRaw : []),
    ...(Array.isArray(unusedRaw) ? unusedRaw : []),
    ...(changeRaw ? [changeRaw] : [])
  ].filter(Boolean);

  if (allHex.length === 0) {
    throw new Error("No Cardano address returned by Eternl wallet.");
  }

  const bech32Set = new Set();
  const walletAddresses = [];
  for (const hex of allHex.slice(0, 50)) {
    const bech32 = cip30HexAddressToBech32(hex);
    if (!bech32.startsWith("addr_test1")) {
      throw new Error("Connected address is not a Cardano testnet address (addr_test1...).");
    }
    if (!bech32Set.has(bech32)) {
      bech32Set.add(bech32);
      walletAddresses.push(bech32);
    }
  }

  const changeAddress = changeRaw
    ? cip30HexAddressToBech32(changeRaw)
    : walletAddresses[0];
  const primaryHex = (usedRaw && usedRaw[0]) || changeRaw || allHex[0];
  const primaryAddress = cip30HexAddressToBech32(primaryHex);

  return {
    netId,
    primaryHex,
    primaryAddress,
    changeAddress,
    walletAddresses,
    utxoCbors: Array.isArray(rawUtxos) ? rawUtxos.slice(0, 50) : []
  };
}

export function WalletProvider({ children }) {
  const [isEternlInstalled, setIsEternlInstalled] = useState(false);
  const [walletApi, setWalletApi] = useState(null);
  const [address, setAddress] = useState("");
  const [changeAddress, setChangeAddress] = useState("");
  const [walletAddresses, setWalletAddresses] = useState([]);
  const [hexAddress, setHexAddress] = useState("");
  const [networkId, setNetworkId] = useState(null);
  const [networkName, setNetworkName] = useState("");
  const [preprodVerified, setPreprodVerified] = useState(false);
  const [needsFunding, setNeedsFunding] = useState(false);
  const [balanceAda, setBalanceAda] = useState("0.000000");
  const [utxoCount, setUtxoCount] = useState(0);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");

  useEffect(() => {
    const checkEternl = () => {
      setIsEternlInstalled(Boolean(window.cardano?.eternl));
    };
    checkEternl();
    const timer = setTimeout(checkEternl, 600);
    return () => clearTimeout(timer);
  }, []);

  const disconnectWallet = useCallback(() => {
    setWalletApi(null);
    setAddress("");
    setChangeAddress("");
    setWalletAddresses([]);
    setHexAddress("");
    setNetworkId(null);
    setNetworkName("");
    setPreprodVerified(false);
    setNeedsFunding(false);
    setBalanceAda("0.000000");
    setUtxoCount(0);
    setError("");
    setStatusMessage("");
  }, []);

  const connectWallet = useCallback(async () => {
    setConnecting(true);
    setError("");
    setStatusMessage("");
    setNeedsFunding(false);

    try {
      if (!window.cardano?.eternl) {
        setIsEternlInstalled(false);
        throw new Error(
          "Eternl wallet extension not detected. Please install or enable Eternl in your browser."
        );
      }

      setIsEternlInstalled(true);
      const cip30Api = await window.cardano.eternl.enable();
      const snapshot = await readCip30WalletSnapshot(cip30Api);

      const verifyRes = await api.post("/blockchain/verify-network", {
        address: snapshot.primaryAddress,
        changeAddress: snapshot.changeAddress,
        walletAddresses: snapshot.walletAddresses,
        networkId: snapshot.netId,
        utxoCbors: snapshot.utxoCbors
      });

      const verification = verifyRes.data;
      const displayAddress =
        (verification.fundedAddresses && verification.fundedAddresses[0]) ||
        verification.address ||
        snapshot.primaryAddress;

      setWalletApi(cip30Api);
      setHexAddress(snapshot.primaryHex);
      setAddress(displayAddress);
      setChangeAddress(verification.changeAddress || snapshot.changeAddress);
      setWalletAddresses(snapshot.walletAddresses);
      setNetworkId(snapshot.netId);
      setNetworkName(verification.network || "Cardano Preprod");
      setPreprodVerified(Boolean(verification.verified));
      setNeedsFunding(Boolean(verification.needsFunding));
      setBalanceAda(verification.balanceAda || "0.000000");
      setUtxoCount(verification.utxoCount || 0);
      setStatusMessage(verification.message || "Connected to Cardano Preprod.");
    } catch (err) {
      const serverData = err.response?.data;
      if (serverData && serverData.needsFunding) {
        setAddress(serverData.address || "");
        setChangeAddress(serverData.changeAddress || serverData.address || "");
        setNetworkId(0);
        setNetworkName(serverData.network || "Cardano Preprod (Unfunded)");
        setPreprodVerified(false);
        setNeedsFunding(true);
        setError(serverData.message);
      } else {
        disconnectWallet();
        setError(
          serverData?.message ||
          err.message ||
          "Eternl wallet connection failed."
        );
      }
    } finally {
      setConnecting(false);
    }
  }, [disconnectWallet]);

  const refreshWalletStatus = useCallback(async () => {
    if (!walletApi) return;
    try {
      const snapshot = await readCip30WalletSnapshot(walletApi);
      const res = await api.post("/blockchain/verify-network", {
        address: snapshot.primaryAddress,
        changeAddress: snapshot.changeAddress,
        walletAddresses: snapshot.walletAddresses,
        networkId: snapshot.netId,
        utxoCbors: snapshot.utxoCbors
      });
      const displayAddress =
        (res.data.fundedAddresses && res.data.fundedAddresses[0]) ||
        res.data.address ||
        snapshot.primaryAddress;

      setAddress(displayAddress);
      setChangeAddress(res.data.changeAddress || snapshot.changeAddress);
      setWalletAddresses(snapshot.walletAddresses);
      setPreprodVerified(Boolean(res.data.verified));
      setNeedsFunding(Boolean(res.data.needsFunding));
      setBalanceAda(res.data.balanceAda || "0.000000");
      setUtxoCount(res.data.utxoCount || 0);
      setNetworkName(res.data.network || "Cardano Preprod");
      setStatusMessage(res.data.message || "");
      setError("");
    } catch (err) {
      const msg = err.response?.data?.message || err.message;
      setError(msg);
      if (err.response?.data?.verified === false && !err.response?.data?.needsFunding) {
        setPreprodVerified(false);
      }
    }
  }, [walletApi]);

  const getPreparePayload = useCallback(async () => {
    if (!walletApi) {
      throw new Error("Please connect your Eternl wallet first.");
    }
    const snapshot = await readCip30WalletSnapshot(walletApi);
    return {
      walletAddress: address || snapshot.primaryAddress,
      changeAddress: snapshot.changeAddress,
      walletAddresses: snapshot.walletAddresses,
      utxoCbors: snapshot.utxoCbors
    };
  }, [walletApi, address]);

  const signTransaction = useCallback(
    async (unsignedTxCbor) => {
      if (!walletApi) {
        throw new Error("Please connect your Eternl wallet first.");
      }
      if (!preprodVerified) {
        throw new Error(
          "Your wallet is not verified on Cardano Preprod with spendable tADA. Switch to Preprod and fund your wallet."
        );
      }
      try {
        const witnessSetHex = await walletApi.signTx(unsignedTxCbor, true);
        if (!witnessSetHex) {
          throw new Error("Wallet did not return a signature witness set.");
        }
        return witnessSetHex;
      } catch (err) {
        if (err?.code === 2 || /declined|cancel|reject/i.test(err?.info || err?.message || "")) {
          throw new Error("Transaction signing was cancelled in Eternl.");
        }
        throw new Error(err?.info || err?.message || "Failed to sign transaction with Eternl.");
      }
    },
    [walletApi, preprodVerified]
  );

  return (
    <WalletContext.Provider
      value={{
        isEternlInstalled,
        isConnected: Boolean(walletApi && address),
        walletApi,
        address,
        changeAddress,
        walletAddresses,
        hexAddress,
        networkId,
        networkName,
        preprodVerified,
        needsFunding,
        balanceAda,
        utxoCount,
        connecting,
        error,
        statusMessage,
        connectWallet,
        disconnectWallet,
        refreshWalletStatus,
        getPreparePayload,
        signTransaction
      }}
    >
      {children}
    </WalletContext.Provider>
  );
}

export function useWallet() {
  const ctx = useContext(WalletContext);
  if (!ctx) {
    throw new Error("useWallet must be used within a WalletProvider");
  }
  return ctx;
}
