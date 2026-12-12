import { useState, useEffect, useCallback } from "react";
import {
  Anchor,
  CheckCircle,
  Clock,
  AlertCircle,
  ExternalLink,
  PlusCircle,
  RefreshCw,
  ShieldCheck,
  Link2,
  Lock
} from "lucide-react";
import { api } from "../utils/api";
import { shortenHash } from "../utils/cardano";
import { useAuth } from "../context/AuthContext";
import { useWallet } from "../context/WalletContext";
import ProductQrCard from "./ProductQrCard";
import ConnectWallet from "../ConnectWallet";

const EVENT_TYPES = [
  "PRODUCT_CREATED",
  "PRODUCT_PROCESSED",
  "PRODUCT_SHIPPED",
  "PRODUCT_RECEIVED",
  "PRODUCT_INSPECTED"
];

const ROLE_ALLOWED_EVENT_TYPES = {
  ADMIN: EVENT_TYPES,
  PRODUCER: ["PRODUCT_CREATED", "PRODUCT_INSPECTED"],
  PROCESSOR: ["PRODUCT_PROCESSED", "PRODUCT_INSPECTED"],
  DISTRIBUTOR: ["PRODUCT_SHIPPED", "PRODUCT_INSPECTED"],
  RETAILER: ["PRODUCT_RECEIVED", "PRODUCT_INSPECTED"]
};

function StatusBadge({ status }) {
  if (status === "CONFIRMED" || status === "Verified") {
    return (
      <span className="status verified">
        <CheckCircle size={14} /> Confirmed on Cardano
      </span>
    );
  }
  if (status === "PENDING" || status === "Pending") {
    return (
      <span className="status pending">
        <Clock size={14} /> Pending Confirmation
      </span>
    );
  }
  if (status === "FAILED" || status === "Verification Failed") {
    return (
      <span className="status failed">
        <AlertCircle size={14} /> Failed
      </span>
    );
  }
  if (status === "Partially Verified") {
    return (
      <span className="status pending">
        <AlertCircle size={14} /> Partially Anchored
      </span>
    );
  }
  return (
    <span className="status neutral">
      <AlertCircle size={14} /> Not Yet Anchored
    </span>
  );
}

function SupplyChainManager({
  products,
  selectedBatchId,
  onSelectBatch,
  onOpenAuth,
  onNotify,
  onDataChanged
}) {
  const { user, isAuthenticated } = useAuth();
  const {
    isConnected,
    preprodVerified,
    address: walletAddress,
    getPreparePayload,
    signTransaction
  } = useWallet();

  const [events, setEvents] = useState([]);
  const [selectedProduct, setSelectedProduct] = useState(null);
  const [loadingEvents, setLoadingEvents] = useState(false);

  const [eventType, setEventType] = useState("PRODUCT_INSPECTED");
  const [location, setLocation] = useState("");
  const [organization, setOrganization] = useState("");
  const [notes, setNotes] = useState("");
  const [submittingEvent, setSubmittingEvent] = useState(false);

  const [anchoringEventId, setAnchoringEventId] = useState(null);
  const [anchorStep, setAnchorStep] = useState("");
  const [pollingTxHash, setPollingTxHash] = useState("");
  const [checkingTxHash, setCheckingTxHash] = useState("");
  const [syncedUserKey, setSyncedUserKey] = useState("");

  const userSyncKey = user
    ? `${user.id || ""}:${user.organization || ""}:${user.role || ""}`
    : "";

  if (userSyncKey !== syncedUserKey) {
    setSyncedUserKey(userSyncKey);

    // Always synchronize organization, including clearing it on logout
    setOrganization(user?.organization || "");

    // Reset event type if it is not allowed for the current role
    const allowed = ROLE_ALLOWED_EVENT_TYPES[user?.role] || EVENT_TYPES;

    if (!allowed.includes(eventType)) {
      setEventType(allowed[0]);
    }
  }

  const fetchBatchDetails = useCallback(async (batchId) => {
    if (!batchId) {
      setSelectedProduct(null);
      setEvents([]);
      return;
    }
    setLoadingEvents(true);
    try {
      const [prodRes, evtRes] = await Promise.all([
        api.get(`/products/${encodeURIComponent(batchId)}`),
        api.get(`/products/${encodeURIComponent(batchId)}/events`)
      ]);
      setSelectedProduct(prodRes.data.product);
      setEvents(evtRes.data.events || []);
    } catch (err) {
      onNotify("error", err.response?.data?.message || "Failed to load batch supply-chain events.");
    } finally {
      setLoadingEvents(false);
    }
  }, [onNotify]);

  useEffect(() => {
    fetchBatchDetails(selectedBatchId);
  }, [selectedBatchId, fetchBatchDetails]);

  // Poll Cardano Preprod status when a tx is pending
  useEffect(() => {
    if (!pollingTxHash) return;
    const interval = setInterval(async () => {
      try {
        const res = await api.get(`/blockchain/tx/${pollingTxHash}/status`);
        if (res.data.status === "CONFIRMED") {
          setPollingTxHash("");
          onNotify("success", `Transaction confirmed on Cardano Preprod (Block #${res.data.blockHeight})!`);
          await fetchBatchDetails(selectedBatchId);
          if (onDataChanged) onDataChanged();
        }
      } catch {
        // Keep polling quietly on transient RPC failure
      }
    }, 10000);

    return () => clearInterval(interval);
  }, [pollingTxHash, selectedBatchId, fetchBatchDetails, onNotify, onDataChanged]);

  const handleAddEvent = async (e) => {
    e.preventDefault();
    if (!selectedBatchId) return;
    if (!isAuthenticated) {
      onOpenAuth();
      return;
    }

    setSubmittingEvent(true);
    try {
      const res = await api.post(`/products/${encodeURIComponent(selectedBatchId)}/events`, {
        event_type: eventType,
        location: location.trim(),
        organization: organization.trim(),
        notes: notes.trim()
      });
      onNotify("success", `Event ${res.data.event?.event_type || eventType} recorded with SHA-256 hash chain.`);
      setLocation("");
      setNotes("");
      await fetchBatchDetails(selectedBatchId);
      if (onDataChanged) onDataChanged();
    } catch (err) {
      onNotify("error", err.response?.data?.message || "Failed to record supply-chain event.");
    } finally {
      setSubmittingEvent(false);
    }
  };

  const handleAnchorEvent = async (eventId) => {
    if (!isAuthenticated) {
      onOpenAuth();
      return;
    }
    if (!isConnected || !preprodVerified) {
      onNotify("error", "Connect your Eternl wallet on Cardano Preprod (with Preprod tADA) before anchoring.");
      return;
    }

    setAnchoringEventId(eventId);
    try {
      setAnchorStep("1/3 Preparing Cardano transaction...");
      const walletPayload = await getPreparePayload();
      const prepRes = await api.post("/blockchain/prepare", {
        eventId,
        ...walletPayload
      });

      const { unsignedTxCbor, changeAddress: preparedChangeAddress } = prepRes.data;

      setAnchorStep("2/3 Waiting for Eternl signature...");
      const witnessSetHex = await signTransaction(unsignedTxCbor);

      setAnchorStep("3/3 Submitting signed tx to Cardano Preprod...");
      const submitRes = await api.post("/blockchain/submit", {
        eventId,
        unsignedTxCbor,
        witnessSetHex,
        walletAddress: preparedChangeAddress || walletPayload.walletAddress || walletAddress
      });

      const txHash = submitRes.data.transactionHash;
      setPollingTxHash(txHash);
      onNotify(
        "success",
        `Anchored to Cardano Preprod! Tx ${shortenHash(txHash)} is pending confirmation.`
      );
      await fetchBatchDetails(selectedBatchId);
      if (onDataChanged) onDataChanged();
    } catch (err) {
      onNotify("error", err.response?.data?.message || err.message || "Blockchain anchoring failed.");
    } finally {
      setAnchoringEventId(null);
      setAnchorStep("");
    }
  };

  const handleCheckTxNow = async (txHash) => {
    setCheckingTxHash(txHash);
    try {
      const res = await api.get(`/blockchain/tx/${txHash}/status`);
      if (res.data.status === "CONFIRMED") {
        onNotify("success", `Confirmed on Cardano Preprod at Block #${res.data.blockHeight}.`);
        await fetchBatchDetails(selectedBatchId);
        if (onDataChanged) onDataChanged();
      } else {
        onNotify("info", "Transaction is still pending block confirmation on Cardano Preprod.");
      }
    } catch (err) {
      onNotify("error", err.response?.data?.message || "Unable to check transaction status.");
    } finally {
      setCheckingTxHash("");
    }
  };

  return (
    <div className="supply-manager">
      <ConnectWallet compact />

      <div className="panel-card batch-selector-card">
        <div>
          <label className="inline-select-label">
            <span>Select Product Batch</span>
            <select
              value={selectedBatchId || ""}
              onChange={(e) => onSelectBatch(e.target.value)}
            >
              <option value="" disabled>
                Choose a product batch...
              </option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.id} — {p.name} ({p.origin})
                </option>
              ))}
            </select>
          </label>
        </div>

        {selectedProduct && (
          <div className="batch-pill-meta">
            <span><strong>Origin:</strong> {selectedProduct.origin}</span>
            {selectedProduct.quantity !== null && (
              <span><strong>Qty:</strong> {selectedProduct.quantity} {selectedProduct.unit || ""}</span>
            )}
            <button
              type="button"
              className="secondary-btn"
              onClick={() => fetchBatchDetails(selectedBatchId)}
            >
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        )}
      </div>

      {selectedProduct && (
        <div className="supply-grid">
          {/* Left column: Record new event + QR Code */}
          <div className="supply-col">
            <div className="panel-card">
              <div className="panel-head">
                <h3>Record Supply-Chain Event</h3>
                {!isAuthenticated && (
                  <button type="button" className="text-button" onClick={onOpenAuth}>
                    <Lock size={14} /> Sign in required
                  </button>
                )}
              </div>

              <form className="stack-form" onSubmit={handleAddEvent}>
                <label>
                  Event Type
                  <select value={eventType} onChange={(e) => setEventType(e.target.value)}>
                    {(user?.role && ROLE_ALLOWED_EVENT_TYPES[user.role]
                      ? ROLE_ALLOWED_EVENT_TYPES[user.role]
                      : EVENT_TYPES
                    ).map((type) => (
                      <option key={type} value={type}>
                        {type}
                      </option>
                    ))}
                  </select>
                </label>

                <label>
                  Location
                  <input
                    value={location}
                    onChange={(e) => setLocation(e.target.value)}
                    placeholder="e.g. Colombo Export Terminal, Sri Lanka"
                    required
                  />
                </label>

                <label>
                  Organization
                  <input
                    value={organization}
                    onChange={(e) => setOrganization(e.target.value)}
                    placeholder="e.g. Rovexa Logistics"
                    required
                  />
                </label>

                <label>
                  Notes
                  <textarea
                    rows={3}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Inspection details, batch temperature, seal number..."
                  />
                </label>

                <button
                  type="submit"
                  className="primary"
                  disabled={submittingEvent}
                >
                  <PlusCircle size={16} />
                  {submittingEvent ? "Hashing & Recording..." : "Record Event (SHA-256)"}
                </button>
              </form>
            </div>

            <div className="panel-card">
              <div className="panel-head">
                <h3>Batch QR Code</h3>
              </div>
              <ProductQrCard
                batchId={selectedProduct.batch_id}
                productName={selectedProduct.product_name}
              />
            </div>
          </div>

          {/* Right column: Event Timeline & Cardano Anchoring */}
          <div className="panel-card">
            <div className="panel-head">
              <div>
                <h3>Supply-Chain Journey &amp; Cardano Proofs</h3>
                <p className="helper" style={{ margin: "4px 0 0" }}>
                  Each event stores a SHA-256 hash chained to the previous event. Anchor events on Cardano Preprod for public tamper detection.
                </p>
              </div>
            </div>

            {loadingEvents ? (
              <p className="helper">Loading supply-chain timeline...</p>
            ) : events.length === 0 ? (
              <div className="empty-state">
                <p>No supply-chain events recorded for {selectedProduct.batch_id} yet.</p>
              </div>
            ) : (
              <div className="timeline-list">
                {events.map((evt, idx) => (
                  <article className="timeline-item" key={evt.id}>
                    <div className="timeline-item-top">
                      <div>
                        <span className="step-pill">Step {idx + 1}</span>
                        <strong>{evt.event_type}</strong>
                      </div>
                      <StatusBadge status={evt.blockchain?.status || "NOT_ANCHORED"} />
                    </div>

                    <div className="timeline-meta-grid">
                      <span><strong>Location:</strong> {evt.location}</span>
                      <span><strong>Organization:</strong> {evt.organization}</span>
                      <span>
                        <strong>Recorded:</strong>{" "}
                        {new Date(evt.event_timestamp || evt.created_at).toLocaleString()}
                      </span>
                    </div>

                    {evt.notes && <p className="timeline-notes">{evt.notes}</p>}

                    <div className="crypto-box">
                      <div>
                        <span className="detail-label">Event SHA-256 ({evt.hash_version || "v2"}):</span>
                        <code className="mono-hash">{evt.event_hash}</code>
                      </div>
                      {evt.previous_hash && (
                        <div>
                          <span className="detail-label">
                            <Link2 size={12} /> Chained Previous Hash:
                          </span>
                          <code className="mono-hash">{evt.previous_hash}</code>
                        </div>
                      )}
                    </div>

                    {evt.blockchain ? (
                      <div className="tx-info-row">
                        <div>
                          <span className="detail-label">Cardano Tx Hash:</span>{" "}
                          <code className="mono-inline">{shortenHash(evt.blockchain.transaction_hash, 14, 10)}</code>
                          {evt.blockchain.block_height && (
                            <span className="muted-inline"> · Block #{evt.blockchain.block_height}</span>
                          )}
                        </div>
                        <div className="tx-action-links">
                          {evt.blockchain.status === "PENDING" && (
                            <button
                              type="button"
                              className="secondary-btn"
                              onClick={() => handleCheckTxNow(evt.blockchain.transaction_hash)}
                              disabled={checkingTxHash === evt.blockchain.transaction_hash}
                            >
                              <RefreshCw
                                size={13}
                                className={checkingTxHash === evt.blockchain.transaction_hash ? "spin" : ""}
                              />
                              {checkingTxHash === evt.blockchain.transaction_hash ? "Checking..." : "Check Status"}
                            </button>
                          )}
                          {evt.blockchain.status === "FAILED" && (
                            <button
                              type="button"
                              className="primary anchor-btn"
                              onClick={() => handleAnchorEvent(evt.id)}
                              disabled={anchoringEventId !== null}
                            >
                              <Anchor size={14} />
                              {anchoringEventId === evt.id ? anchorStep : "Retry Anchor"}
                            </button>
                          )}
                          <a
                            href={evt.blockchain.explorer_url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-button"
                          >
                            Cardanoscan <ExternalLink size={13} />
                          </a>
                        </div>
                      </div>
                    ) : (
                      <div className="anchor-action-row">
                        <button
                          type="button"
                          className="primary anchor-btn"
                          onClick={() => handleAnchorEvent(evt.id)}
                          disabled={anchoringEventId !== null}
                        >
                          <Anchor size={15} />
                          {anchoringEventId === evt.id
                            ? anchorStep
                            : "Anchor on Cardano Preprod"}
                        </button>
                        {!preprodVerified && (
                          <span className="helper">
                            <ShieldCheck size={13} style={{ verticalAlign: "middle" }} /> Connect verified Preprod Eternl wallet above
                          </span>
                        )}
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default SupplyChainManager;
