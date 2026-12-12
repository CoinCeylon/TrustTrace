import { useEffect, useState, useCallback } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import {
  Leaf,
  ShieldCheck,
  ShieldAlert,
  Clock,
  AlertCircle,
  ExternalLink,
  RefreshCw,
  Search,
  Link2,
  ArrowLeft,
  Info
} from "lucide-react";
import { api } from "../utils/api";
import { shortenHash } from "../utils/cardano";
import ProductQrCard from "../components/ProductQrCard";

function OverallBanner({ status, summary, onRefresh, refreshing }) {
  let cls = "verify-banner neutral";
  let Icon = AlertCircle;
  let title = "Not Yet Anchored on Cardano";
  let subtitle = "Supply-chain records exist in the database, but no Cardano Preprod proof has been anchored yet.";

  if (status === "Verified") {
    cls = "verify-banner verified";
    Icon = ShieldCheck;
    title = summary.fullyAnchored
      ? "Blockchain Proof Verified (All Events Anchored)"
      : "Blockchain Proof Verified (Anchored Events Valid)";
    subtitle =
      "Database records, SHA-256 hash chain, and Cardano Preprod transaction metadata commitments match.";
  } else if (status === "Pending") {
    cls = "verify-banner pending";
    Icon = Clock;
    title = "Blockchain Confirmation Pending";
    subtitle =
      "One or more Cardano Preprod transactions have been submitted and are awaiting block confirmation.";
  } else if (status === "Verification Failed") {
    cls = "verify-banner failed";
    Icon = ShieldAlert;
    title = "Integrity Verification Failed";
    subtitle =
      "One or more records failed SHA-256 hash recomputation, hash-chain linkage, or on-chain Cardano metadata matching.";
  } else if (status === "Partially Verified") {
    cls = "verify-banner pending";
    Icon = AlertCircle;
    title = "Partially Verified";
    subtitle =
      "Some supply-chain events have confirmed Cardano proofs, but not all events are anchored yet.";
  }

  return (
    <div className={cls}>
      <div className="verify-banner-left">
        <div className="verify-banner-icon">
          <Icon size={28} />
        </div>
        <div>
          <span className="eyebrow">CARDANO PREPROD VERIFICATION STATUS</span>
          <h2>{title}</h2>
          <p>{subtitle}</p>
        </div>
      </div>

      <button type="button" className="secondary-btn" onClick={onRefresh} disabled={refreshing}>
        <RefreshCw size={15} className={refreshing ? "spin" : ""} />
        {refreshing ? "Checking Cardano..." : "Re-check Proofs"}
      </button>
    </div>
  );
}

function EventStatusPill({ status }) {
  if (status === "Verified") {
    return (
      <span className="status verified">
        <ShieldCheck size={14} /> Verified
      </span>
    );
  }
  if (status === "Pending") {
    return (
      <span className="status pending">
        <Clock size={14} /> Pending
      </span>
    );
  }
  if (status === "Verification Failed") {
    return (
      <span className="status failed">
        <ShieldAlert size={14} /> Verification Failed
      </span>
    );
  }
  return (
    <span className="status neutral">
      <AlertCircle size={14} /> Not Yet Anchored
    </span>
  );
}

function VerifyProduct() {
  const { batchId } = useParams();
  const navigate = useNavigate();

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [searchInput, setSearchInput] = useState(batchId || "");

  const fetchVerification = useCallback(async (isRefresh = false) => {
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError("");
    try {
      const response = await api.get(`/verify/${encodeURIComponent(batchId)}`);
      setData(response.data);
    } catch (err) {
      setError(
        err.response?.data?.message || "Unable to verify this product batch."
      );
      setData(null);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [batchId]);

  useEffect(() => {
    setSearchInput(batchId || "");
    fetchVerification(false);
  }, [batchId, fetchVerification]);

  const handleSearch = (e) => {
    e.preventDefault();
    const cleaned = searchInput.trim();
    if (!cleaned) return;
    navigate(`/verify/${encodeURIComponent(cleaned)}`);
  };

  return (
    <div className="public-verify-shell">
      <header className="public-topbar">
        <div className="public-topbar-inner">
          <Link to="/" className="public-brand">
            <div className="brand-icon">
              <Leaf size={20} />
            </div>
            <div>
              <strong>TrustTrace</strong>
              <small>Public Provenance Verification</small>
            </div>
          </Link>

          <form className="public-search" onSubmit={handleSearch}>
            <Search size={16} />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Verify another batch ID (e.g. CT-001)"
            />
            <button type="submit" className="primary">
              Verify
            </button>
          </form>

          <Link to="/" className="secondary-btn link-btn">
            <ArrowLeft size={15} /> Workspace
          </Link>
        </div>
      </header>

      <main className="public-verify-main">
        {loading ? (
          <div className="panel-card">
            <p className="helper">Verifying database records, SHA-256 hash chain, and Cardano Preprod proofs...</p>
          </div>
        ) : error ? (
          <div className="panel-card">
            <div className="wallet-alert wallet-alert-error">
              <ShieldAlert size={20} />
              <div>
                <strong>Batch Verification Error:</strong> {error}
              </div>
            </div>
            <p className="helper" style={{ marginTop: "14px" }}>
              Try searching for a registered demo batch such as <strong>CT-001</strong> or <strong>TE-004</strong>.
            </p>
          </div>
        ) : data ? (
          <>
            <OverallBanner
              status={data.summary.overallStatus}
              summary={data.summary}
              onRefresh={() => fetchVerification(true)}
              refreshing={refreshing}
            />

            <div className="verify-overview-grid">
              <section className="panel-card">
                <p className="eyebrow">PRODUCT IDENTITY</p>
                <h1 style={{ marginTop: "6px" }}>{data.product.product_name}</h1>

                <div className="product-meta-grid">
                  <div>
                    <span className="detail-label">Batch ID</span>
                    <strong>{data.product.batch_id}</strong>
                  </div>
                  <div>
                    <span className="detail-label">Origin</span>
                    <strong>{data.product.origin}</strong>
                  </div>
                  <div>
                    <span className="detail-label">Quantity</span>
                    <strong>
                      {data.product.quantity !== null
                        ? `${data.product.quantity} ${data.product.unit || ""}`
                        : "Not specified"}
                    </strong>
                  </div>
                  <div>
                    <span className="detail-label">Registered On</span>
                    <strong>{new Date(data.product.created_at).toLocaleDateString()}</strong>
                  </div>
                </div>

                {data.product.description && (
                  <p className="verify-description">{data.product.description}</p>
                )}

                <div className="verify-mini-stats">
                  <div className="mini-stat">
                    <span>Events</span>
                    <strong>{data.summary.totalEvents}</strong>
                  </div>
                  <div className="mini-stat">
                    <span>Blockchain Verified</span>
                    <strong>{data.summary.verifiedEvents}</strong>
                  </div>
                  <div className="mini-stat">
                    <span>Pending</span>
                    <strong>{data.summary.pendingEvents}</strong>
                  </div>
                  <div className="mini-stat">
                    <span>Hash Chain</span>
                    <strong>{data.summary.chainIntegrityValid ? "Intact" : "Broken"}</strong>
                  </div>
                </div>
              </section>

              <section className="panel-card">
                <p className="eyebrow">SCANNABLE BATCH PASSPORT</p>
                <h3 style={{ margin: "6px 0 14px" }}>QR Code</h3>
                <ProductQrCard
                  batchId={data.product.batch_id}
                  productName={data.product.product_name}
                />
              </section>
            </div>

            <section className="panel-card" style={{ marginTop: "24px" }}>
              <div className="panel-head">
                <div>
                  <p className="eyebrow">CRYPTOGRAPHIC AUDIT TRAIL</p>
                  <h2 style={{ margin: "4px 0 0" }}>Supply-Chain Timeline</h2>
                </div>
                <span className="helper">
                  Last checked: {new Date(data.summary.checkedAt).toLocaleTimeString()}
                </span>
              </div>

              {data.events.length === 0 ? (
                <p className="helper">No supply-chain events recorded for this batch yet.</p>
              ) : (
                <div className="timeline-list">
                  {data.events.map((event, idx) => (
                    <article key={event.id} className="timeline-item">
                      <div className="timeline-item-top">
                        <div>
                          <span className="step-pill">Step {idx + 1}</span>
                          <strong>{event.event_type.replaceAll("_", " ")}</strong>
                        </div>
                        <EventStatusPill status={event.verification_status} />
                      </div>

                      <div className="timeline-meta-grid">
                        <span><strong>Location:</strong> {event.location}</span>
                        <span><strong>Organization:</strong> {event.organization}</span>
                        <span>
                          <strong>Recorded:</strong>{" "}
                          {new Date(event.event_timestamp || event.created_at).toLocaleString()}
                        </span>
                      </div>

                      {event.notes && <p className="timeline-notes">{event.notes}</p>}

                      <div className="crypto-box">
                        <div>
                          <span className="detail-label">
                            SHA-256 Event Hash ({event.hash_version || "v2"}):
                          </span>
                          <code className="mono-hash">{event.event_hash}</code>
                        </div>

                        {event.previous_hash && (
                          <div>
                            <span className="detail-label">
                              <Link2 size={12} /> Chained Previous Hash:
                            </span>
                            <code className="mono-hash">{event.previous_hash}</code>
                          </div>
                        )}

                        <p className="proof-note-line">
                          <strong>Integrity Evaluation:</strong> {event.proof_notes}
                        </p>
                      </div>

                      {event.blockchain ? (
                        <div className="tx-info-row">
                          <div>
                            <span className="detail-label">Cardano Preprod Tx:</span>{" "}
                            <code className="mono-inline">
                              {shortenHash(event.blockchain.transaction_hash, 16, 12)}
                            </code>
                            {event.blockchain.block_height && (
                              <span className="muted-inline">
                                {" "}· Block #{event.blockchain.block_height} (Slot {event.blockchain.slot}) · Metadata Label {event.blockchain.metadata_label}
                              </span>
                            )}
                          </div>
                          <a
                            href={event.blockchain.explorer_url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-button"
                          >
                            View on Cardanoscan Preprod <ExternalLink size={14} />
                          </a>
                        </div>
                      ) : (
                        <p className="helper" style={{ margin: "10px 0 0" }}>
                          Database record exists; awaiting Cardano Preprod anchoring by an authorized supply-chain participant.
                        </p>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </section>

            <aside className="disclaimer-box">
              <Info size={18} />
              <div>
                <strong>Scope of Blockchain Verification:</strong> {data.disclaimer}
              </div>
            </aside>
          </>
        ) : null}
      </main>
    </div>
  );
}

export default VerifyProduct;
