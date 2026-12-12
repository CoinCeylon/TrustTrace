import { useState } from "react";
import {
  Wallet,
  ShieldCheck,
  AlertTriangle,
  RefreshCw,
  LogOut,
  Copy,
  Check,
  ExternalLink,
  ChevronDown,
  ChevronUp
} from "lucide-react";
import { useWallet } from "./context/WalletContext";
import { shortenAddress } from "./utils/cardano";

function ConnectWallet({ compact = false, variant = "card" }) {
  const {
    isEternlInstalled,
    isConnected,
    address,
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
    refreshWalletStatus
  } = useWallet();

  const [copied, setCopied] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const handleCopy = async (e) => {
    if (e) e.stopPropagation();
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleRefresh = async (e) => {
    if (e) e.stopPropagation();
    setRefreshing(true);
    await refreshWalletStatus();
    setRefreshing(false);
  };

  if (variant === "sidebar") {
    return (
      <div className="sidebar-wallet-card">
        <div
          className="sidebar-wallet-head"
          onClick={() => (isConnected || needsFunding ? setExpanded((v) => !v) : connectWallet())}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (isConnected || needsFunding) setExpanded((v) => !v);
              else connectWallet();
            }
          }}
        >
          <div className="sidebar-wallet-badge">E</div>
          <div className="sidebar-wallet-meta">
            <strong>Eternl Wallet</strong>
            <span className="sidebar-wallet-status">
              <span
                className={`dot ${
                  preprodVerified ? "dot-green" : needsFunding ? "dot-amber" : "dot-muted"
                }`}
              />
              {connecting
                ? "Verifying..."
                : preprodVerified
                ? "Connected"
                : needsFunding
                ? "Needs tADA"
                : isEternlInstalled
                ? "Click to connect"
                : "Not detected"}
            </span>
          </div>
          {isConnected || needsFunding ? (
            expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />
          ) : null}
        </div>

        {(isConnected || needsFunding) && address && (
          <div className="sidebar-wallet-addr-row">
            <span className="sidebar-wallet-addr" title={address}>
              {shortenAddress(address, 9, 5)}
            </span>
            <button
              type="button"
              className="sidebar-copy-btn"
              onClick={handleCopy}
              title="Copy Bech32 address"
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
            </button>
          </div>
        )}

        {expanded && (isConnected || needsFunding) && (
          <div className="sidebar-wallet-drawer">
            <div className="sidebar-wallet-kv">
              <span>Network</span>
              <strong>{networkName || "Preprod"}</strong>
            </div>
            <div className="sidebar-wallet-kv">
              <span>Balance</span>
              <strong>{balanceAda} tADA</strong>
            </div>
            <div className="sidebar-wallet-drawer-actions">
              <button type="button" onClick={handleRefresh} disabled={refreshing}>
                <RefreshCw size={12} className={refreshing ? "spin" : ""} /> Refresh
              </button>
              <button type="button" onClick={disconnectWallet}>
                <LogOut size={12} /> Disconnect
              </button>
            </div>
          </div>
        )}

        {error && <p className="sidebar-wallet-error">{error}</p>}
      </div>
    );
  }

  return (
    <div className={`wallet-card ${compact ? "wallet-card-compact" : ""}`}>
      <div className="wallet-header">
        <div className="wallet-title-group">
          <div className="wallet-icon-box">
            <Wallet size={20} />
          </div>
          <div>
            <strong>Eternl Cardano Wallet (CIP-30)</strong>
            <small className="wallet-subtitle">
              Required to sign &amp; anchor supply-chain proofs to Cardano Preprod
            </small>
          </div>
        </div>

        <div className="wallet-actions">
          {!isConnected && !needsFunding ? (
            <button
              type="button"
              className="primary"
              onClick={connectWallet}
              disabled={connecting}
            >
              <Wallet size={16} />
              {connecting ? "Verifying Preprod..." : "Connect Eternl"}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="secondary-btn"
                onClick={handleRefresh}
                disabled={refreshing}
                title="Refresh Preprod UTxOs and balance"
              >
                <RefreshCw size={15} className={refreshing ? "spin" : ""} />
                Refresh
              </button>
              <button
                type="button"
                className="ghost-danger-btn"
                onClick={disconnectWallet}
              >
                <LogOut size={15} />
                Disconnect
              </button>
            </>
          )}
        </div>
      </div>

      {!isEternlInstalled && !isConnected && (
        <div className="wallet-alert wallet-alert-warn">
          <AlertTriangle size={16} />
          <span>
            Eternl browser extension was not detected.{" "}
            <a href="https://eternl.io/" target="_blank" rel="noreferrer">
              Install Eternl <ExternalLink size={12} style={{ verticalAlign: "middle" }} />
            </a>{" "}
            and switch it to <strong>Cardano Preprod</strong> before connecting.
          </span>
        </div>
      )}

      {(isConnected || needsFunding) && address && (
        <div className="wallet-details">
          <div className="wallet-detail-item">
            <span className="detail-label">Network Status</span>
            <span className={`status ${preprodVerified ? "verified" : "pending"}`}>
              {preprodVerified ? <ShieldCheck size={14} /> : <AlertTriangle size={14} />}
              {networkName || "Cardano Preprod"}
            </span>
          </div>

          <div className="wallet-detail-item">
            <span className="detail-label">Bech32 Address</span>
            <span className="mono-inline" title={address}>
              {shortenAddress(address, 16, 10)}
              <button
                type="button"
                className="icon-copy-btn"
                onClick={handleCopy}
                title="Copy full Cardano address"
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </span>
          </div>

          <div className="wallet-detail-item">
            <span className="detail-label">Preprod Balance</span>
            <strong>{balanceAda} tADA</strong>
            <small className="muted-inline">({utxoCount} UTxO{utxoCount === 1 ? "" : "s"})</small>
          </div>
        </div>
      )}

      {statusMessage && preprodVerified && !error && (
        <p className="wallet-note-ok">
          <ShieldCheck size={14} /> {statusMessage} Keys remain safely inside Eternl.
        </p>
      )}

      {error && (
        <div className="wallet-alert wallet-alert-error">
          <AlertTriangle size={16} />
          <div>
            <strong>Wallet Verification Notice:</strong> {error}
            {needsFunding && (
              <div style={{ marginTop: "6px" }}>
                <a
                  href="https://docs.cardano.org/cardano-testnets/tools/faucet/"
                  target="_blank"
                  rel="noreferrer"
                >
                  Request Preprod test ADA from Cardano Faucet{" "}
                  <ExternalLink size={12} style={{ verticalAlign: "middle" }} />
                </a>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default ConnectWallet;
