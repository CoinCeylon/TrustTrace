import {
  BrowserRouter,
  Routes,
  Route,
  useNavigate
} from "react-router-dom";

import VerifyProduct from "./pages/VerifyProduct";
import { useState, useEffect, useCallback, useMemo } from "react";

import {
  Home,
  Package,
  PlusCircle,
  ShieldCheck,
  Truck,
  Search,
  Bell,
  Menu,
  Leaf,
  ArrowRight,
  ArrowUpRight,
  Clock,
  CheckCircle,
  AlertCircle,
  GitBranch,
  QrCode,
  LogIn,
  LogOut,
  BarChart3,
  Users,
  Settings,
  Layers,
  AlertTriangle,
  MapPin,
  Store,
  SlidersHorizontal,
  ClipboardCheck,
  ChevronDown,
  X,
  Sprout
} from "lucide-react";

import "./App.css";
import ConnectWallet from "./ConnectWallet";
import AuthModal from "./components/AuthModal";
import SupplyChainManager from "./components/SupplyChainManager";
import { IntegrityDonut, Sparkline } from "./components/IntegrityDonut";
import { api, API_BASE_URL, CARDANO_EXPLORER_URL } from "./utils/api";
import { useAuth } from "./context/AuthContext";
import { useWallet } from "./context/WalletContext";

function getGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

function formatActivityTimestamp(dateValue) {
  if (!dateValue) return "";
  const date = new Date(dateValue);
  const now = new Date();
  const todayStr = now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);

  const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === todayStr) return `Today, ${timeStr}`;
  if (date.toDateString() === yesterday.toDateString()) return `Yesterday, ${timeStr}`;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${timeStr}`;
}

function getEventMeta(eventType) {
  switch (eventType) {
    case "PRODUCT_CREATED":
      return {
        headline: "Product registered",
        role: "Producer",
        stageLabel: "Registered",
        Icon: Package
      };
    case "PRODUCT_PROCESSED":
      return {
        headline: "Processing completed",
        role: "Processor",
        stageLabel: "Processing",
        Icon: SlidersHorizontal
      };
    case "PRODUCT_SHIPPED":
      return {
        headline: "Shipment dispatched",
        role: "Distributor",
        stageLabel: "Shipped",
        Icon: Truck
      };
    case "PRODUCT_RECEIVED":
      return {
        headline: "Received by retailer",
        role: "Retailer",
        stageLabel: "Retail received",
        Icon: Store
      };
    case "PRODUCT_INSPECTED":
      return {
        headline: "Quality inspected",
        role: "Inspector",
        stageLabel: "Inspected",
        Icon: ClipboardCheck
      };
    default:
      return {
        headline: String(eventType || "Registered").replaceAll("_", " "),
        role: "Participant",
        stageLabel: "Registered",
        Icon: Package
      };
  }
}

function ProductThumb({ name }) {
  const lower = String(name || "").toLowerCase();
  if (lower.includes("tea")) {
    return (
      <div className="product-thumb thumb-tea" aria-hidden="true">
        <Leaf size={18} />
      </div>
    );
  }
  if (lower.includes("cinnamon") || lower.includes("spice")) {
    return (
      <div className="product-thumb thumb-cinnamon" aria-hidden="true">
        <Sprout size={18} />
      </div>
    );
  }
  return (
    <div className="product-thumb thumb-default" aria-hidden="true">
      <Package size={18} />
    </div>
  );
}

function BlockchainStatusPill({ status }) {
  if (status === "Verified") {
    return (
      <span className="status verified">
        <CheckCircle size={13} /> Anchored
      </span>
    );
  }
  if (status === "Pending") {
    return (
      <span className="status pending">
        <Clock size={13} /> Pending
      </span>
    );
  }
  if (status === "Verification Failed") {
    return (
      <span className="status failed">
        <AlertCircle size={13} /> Failed
      </span>
    );
  }
  if (status === "Partially Verified") {
    return (
      <span className="status pending">
        <AlertCircle size={13} /> Partially Anchored
      </span>
    );
  }
  return (
    <span className="status neutral">
      <Clock size={13} /> Not anchored
    </span>
  );
}

function DashboardApp() {
  const navigate = useNavigate();
  const { user, isAuthenticated, logout } = useAuth();
  const { preprodVerified, networkName, address: walletAddress } = useWallet();

  const [topSearch, setTopSearch] = useState("");
  const [verifySearch, setVerifySearch] = useState("");
  const [active, setActive] = useState("Overview");
  const [selectedBatchId, setSelectedBatchId] = useState("CT-001");

  const [products, setProducts] = useState([]);
  const [dashboardStats, setDashboardStats] = useState({
    totalProducts: 0,
    trackedBatches: 0,
    totalEvents: 0,
    verifiedBatches: 0,
    pendingTransactions: 0,
    confirmedTransactions: 0,
    confirmedEvents: 0,
    pendingEvents: 0,
    failedEvents: 0,
    unanchoredEvents: 0,
    anchoredPercentage: 0
  });
  const [recentActivity, setRecentActivity] = useState([]);
  const [healthStatus, setHealthStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [mobileOpen, setMobileOpen] = useState(false);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [registerModalOpen, setRegisterModalOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [toast, setToast] = useState(null);

  const [form, setForm] = useState({
    name: "",
    origin: "",
    id: "",
    quantity: "",
    unit: "kg",
    description: "",
    createInitialEvent: true
  });
  const [saving, setSaving] = useState(false);

  const notify = useCallback((type, message) => {
    setToast({ type, message });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(timer);
  }, [toast]);

  const fetchDashboardData = useCallback(async () => {
    try {
      setError("");
      const [productsRes, statsRes, healthRes] = await Promise.all([
        api.get("/products"),
        api.get("/dashboard/stats"),
        api.get("/health").catch(() => ({ data: null }))
      ]);

      const formattedProducts = (productsRes.data.products || []).map((product) => ({
        id: product.batch_id,
        name: product.product_name,
        origin: product.origin,
        description: product.description,
        quantity: product.quantity,
        unit: product.unit,
        rawStage: product.latest_stage || "REGISTERED",
        stage: getEventMeta(product.latest_stage).stageLabel,
        status: product.blockchain_status || "Not Yet Anchored",
        eventCount: product.event_count || 0
      }));

      setProducts(formattedProducts);
      if (formattedProducts.length > 0) {
        setSelectedBatchId((prev) =>
          formattedProducts.some((p) => p.id === prev) ? prev : formattedProducts[0].id
        );
      }

      if (statsRes.data?.stats) {
        setDashboardStats(statsRes.data.stats);
      }
      setRecentActivity(statsRes.data?.recentActivity || []);
      if (healthRes?.data) {
        setHealthStatus(healthRes.data);
      } else {
        setHealthStatus({ success: false, database: "unavailable" });
      }
    } catch (err) {
      setError("Unable to load products and statistics from the database.");
      console.error(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchDashboardData();
  }, [fetchDashboardData]);

  const filteredProducts = useMemo(() => {
    const q = topSearch.trim().toLowerCase();
    if (!q) return products;
    return products.filter(
      (p) =>
        p.id.toLowerCase().includes(q) ||
        p.name.toLowerCase().includes(q) ||
        p.origin.toLowerCase().includes(q)
    );
  }, [products, topSearch]);

  async function registerProduct(e) {
    e.preventDefault();

    if (!isAuthenticated) {
      setRegisterModalOpen(false);
      setAuthModalOpen(true);
      notify("info", "Please sign in as a Producer or Admin to register a new batch.");
      return;
    }

    if (!form.name.trim() || !form.origin.trim() || !form.id.trim()) {
      notify("error", "Please fill in Product name, Batch ID, and Origin.");
      return;
    }

    if (!/^[A-Za-z0-9_-]{2,50}$/.test(form.id.trim())) {
      notify("error", "Batch ID must be 2-50 characters (letters, numbers, hyphens, underscores).");
      return;
    }

    if (form.quantity !== "" && (!Number.isFinite(Number(form.quantity)) || Number(form.quantity) < 0)) {
      notify("error", "Quantity must be a non-negative number.");
      return;
    }

    setSaving(true);
    try {
      const response = await api.post("/products", {
        batch_id: form.id.trim(),
        product_name: form.name.trim(),
        origin: form.origin.trim(),
        description: form.description.trim(),
        quantity: form.quantity === "" ? null : Number(form.quantity),
        unit: form.unit.trim() || "kg",
        create_initial_event: form.createInitialEvent
      });

      const createdBatchId = response.data.batch_id;
      setForm({
        name: "",
        origin: "",
        id: "",
        quantity: "",
        unit: "kg",
        description: "",
        createInitialEvent: true
      });
      setRegisterModalOpen(false);
      await fetchDashboardData();
      setSelectedBatchId(createdBatchId);
      setActive("Supply Chain");
      notify("success", `Batch ${createdBatchId} registered successfully!`);
    } catch (err) {
      notify("error", err.response?.data?.message || "Unable to register product.");
    } finally {
      setSaving(false);
    }
  }

  function handleTopSearchSubmit(e) {
    e.preventDefault();
    const q = topSearch.trim();
    if (!q) return;
    const exactMatch = products.find((p) => p.id.toLowerCase() === q.toLowerCase());
    if (exactMatch) {
      navigate(`/verify/${encodeURIComponent(exactMatch.id)}`);
    } else if (filteredProducts.length > 0) {
      setSelectedBatchId(filteredProducts[0].id);
      setActive("Products");
    } else {
      navigate(`/verify/${encodeURIComponent(q)}`);
    }
  }

  function handleVerificationSearch(e) {
    e.preventDefault();
    const batchId = verifySearch.trim();
    if (!batchId) {
      notify("error", "Please enter a batch ID to verify.");
      return;
    }
    navigate(`/verify/${encodeURIComponent(batchId)}`);
  }

  function openBatchInSupplyChain(batchId) {
    setSelectedBatchId(batchId);
    setActive("Supply Chain");
    setMobileOpen(false);
  }

  function openRegisterModal() {
    if (!isAuthenticated) {
      setAuthModalOpen(true);
      notify("info", "Sign in as a Producer or Admin to register a new product batch.");
      return;
    }
    if (user?.role !== "ADMIN" && user?.role !== "PRODUCER") {
      notify("error", `Role ${user?.role || "USER"} cannot register batches. Sign in as a PRODUCER or ADMIN.`);
      return;
    }
    setRegisterModalOpen(true);
  }

  const navItems = [
    { name: "Overview", icon: Home },
    { name: "Products", icon: Package },
    { name: "Supply Chain", icon: GitBranch },
    { name: "Verification", icon: ShieldCheck },
    { name: "Analytics", icon: BarChart3 },
    { name: "Team & Access", icon: Users },
    { name: "Settings", icon: Settings }
  ];

  const kpiCards = [
    {
      label: "Total products",
      value: dashboardStats.totalProducts,
      icon: Package,
      tone: "green",
      sparkline: true,
      sub: `${dashboardStats.totalEvents} recorded events`
    },
    {
      label: "Tracked batches",
      value: dashboardStats.trackedBatches,
      icon: Layers,
      tone: "green",
      sparkline: false,
      sub: "With provenance trail"
    },
    {
      label: "Blockchain anchored",
      value: dashboardStats.confirmedTransactions,
      icon: ShieldCheck,
      tone: "green",
      sparkline: true,
      sub: `${dashboardStats.verifiedBatches} verified batch${dashboardStats.verifiedBatches === 1 ? "" : "es"}`
    },
    {
      label: "Pending verification",
      value: dashboardStats.pendingTransactions,
      icon: AlertTriangle,
      tone: "amber",
      sparkline: true,
      sub: dashboardStats.pendingTransactions > 0 ? "Awaiting Preprod block" : "All submitted txs settled"
    }
  ];

  return (
    <div className="app">
      {/* Dark Emerald Sidebar */}
      <aside className={`sidebar ${mobileOpen ? "open" : ""}`}>
        <div className="brand">
          <div className="brand-icon">
            <Leaf size={21} />
          </div>
          <div>
            <strong>TrustTrace</strong>
            <small>Supply Chain Intelligence</small>
          </div>
        </div>

        <nav className="sidebar-nav" aria-label="Primary navigation">
          {navItems.map((item) => (
            <button
              key={item.name}
              type="button"
              className={`nav-item ${active === item.name ? "active" : ""}`}
              onClick={() => {
                setActive(item.name);
                setMobileOpen(false);
              }}
            >
              <item.icon size={18} />
              <span>{item.name}</span>
            </button>
          ))}
        </nav>

        <div className="sidebar-bottom">
          <ConnectWallet variant="sidebar" />
        </div>
      </aside>

      {mobileOpen && (
        <div className="sidebar-scrim" onClick={() => setMobileOpen(false)} aria-hidden="true" />
      )}

      {/* Main Workspace */}
      <main className="main">
        {/* Top Bar */}
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="mobile-menu"
              onClick={() => setMobileOpen(!mobileOpen)}
              aria-label="Toggle navigation"
            >
              <Menu size={20} />
            </button>

            <div className="breadcrumb-group">
              <span className="breadcrumb">Workspace</span>
              <span className="breadcrumb-sep">/</span>
              <strong>{active}</strong>
            </div>
          </div>

          <form className="topbar-search" onSubmit={handleTopSearchSubmit}>
            <Search size={16} />
            <input
              type="text"
              value={topSearch}
              onChange={(e) => setTopSearch(e.target.value)}
              placeholder="Search batches, products..."
              aria-label="Search batches or products"
            />
          </form>

          <div className="top-actions">
            <div className="topbar-popover-wrap">
              <button
                type="button"
                className="icon-circle-btn"
                onClick={() => {
                  setNotifOpen((v) => !v);
                  setUserMenuOpen(false);
                }}
                aria-label="Notifications"
              >
                <Bell size={19} />
                {(dashboardStats.pendingTransactions > 0 || recentActivity.length > 0) && (
                  <span className="bell-dot" />
                )}
              </button>

              {notifOpen && (
                <div className="topbar-dropdown">
                  <div className="dropdown-head">
                    <strong>Recent Provenance Activity</strong>
                  </div>
                  {recentActivity.slice(0, 4).map((act) => (
                    <button
                      type="button"
                      key={act.id}
                      className="dropdown-item"
                      onClick={() => {
                        setNotifOpen(false);
                        openBatchInSupplyChain(act.batch_id);
                      }}
                    >
                      <strong>{act.batch_id} · {act.event_type.replaceAll("_", " ")}</strong>
                      <small>{act.location}</small>
                    </button>
                  ))}
                  {recentActivity.length === 0 && (
                    <p className="helper" style={{ padding: "10px 12px", margin: 0 }}>
                      No recent activity yet.
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="topbar-popover-wrap">
              <button
                type="button"
                className="user-pill-btn"
                onClick={() => {
                  setUserMenuOpen((v) => !v);
                  setNotifOpen(false);
                }}
              >
                <div className="avatar">
                  {user?.name?.charAt(0).toUpperCase() || "R"}
                </div>
                <ChevronDown size={15} />
              </button>

              {userMenuOpen && (
                <div className="topbar-dropdown">
                  {isAuthenticated && user ? (
                    <>
                      <div className="dropdown-head">
                        <strong>{user.name}</strong>
                        <small>{user.role} · {user.organization}</small>
                      </div>
                      <button
                        type="button"
                        className="dropdown-item"
                        onClick={() => {
                          setUserMenuOpen(false);
                          setActive("Team & Access");
                        }}
                      >
                        Team &amp; Access
                      </button>
                      <button
                        type="button"
                        className="dropdown-item danger-text"
                        onClick={() => {
                          setUserMenuOpen(false);
                          logout();
                          notify("info", "Signed out.");
                        }}
                      >
                        <LogOut size={14} /> Sign Out
                      </button>
                    </>
                  ) : (
                    <>
                      <div className="dropdown-head">
                        <strong>Rovexa Workspace</strong>
                        <small>Sign in to record &amp; anchor batches</small>
                      </div>
                      <button
                        type="button"
                        className="dropdown-item"
                        onClick={() => {
                          setUserMenuOpen(false);
                          setAuthModalOpen(true);
                        }}
                      >
                        <LogIn size={14} /> Sign In / Register
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </header>

        {toast && (
          <div className={`toast-banner toast-${toast.type}`}>
            <span>{toast.message}</span>
            <button type="button" onClick={() => setToast(null)}>×</button>
          </div>
        )}

        {/* OVERVIEW PAGE (Matches Reference Layout with Live TiDB & Cardano Data) */}
        {active === "Overview" && (
          <section className="content">
            <div className="welcome">
              <div>
                <h1>
                  {getGreeting()}, {isAuthenticated && user ? user.name : "Rovexa Team"}
                </h1>
                <p>Visibility and integrity across every product journey.</p>
              </div>

              <button type="button" className="primary" onClick={openRegisterModal}>
                <PlusCircle size={18} />
                Register product
              </button>
            </div>

            {/* 4 KPI Stat Cards */}
            <div className="stats">
              {kpiCards.map((card, idx) => (
                <div className="stat-card" key={card.label}>
                  <div className="stat-card-top">
                    <div className={`stat-icon ${card.tone === "amber" ? "stat-icon-amber" : ""}`}>
                      <card.icon size={19} />
                    </div>
                    <span className="stat-label">{card.label}</span>
                  </div>

                  <div className="stat-card-bottom">
                    <div>
                      <h2>{card.value}</h2>
                      <span className="stat-note">{card.sub}</span>
                    </div>
                    {card.sparkline && (
                      <Sparkline
                        color={card.tone === "amber" ? "#d99b1e" : "#228b52"}
                        id={`spark-${idx}`}
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Middle 2-Column Row: Supply Chain Activity + Blockchain Integrity Donut */}
            <div className="overview-mid-grid">
              <div className="panel-card">
                <div className="card-header-row">
                  <h2>Supply chain activity</h2>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setActive("Supply Chain")}
                  >
                    View all <ArrowRight size={15} />
                  </button>
                </div>

                {recentActivity.length === 0 ? (
                  <p className="helper">No supply-chain events recorded yet.</p>
                ) : (
                  <div className="activity-timeline">
                    {recentActivity.slice(0, 4).map((act) => {
                      const meta = getEventMeta(act.event_type);
                      const EventIcon = meta.Icon;
                      return (
                        <div
                          key={act.id}
                          className="activity-timeline-row"
                          onClick={() => openBatchInSupplyChain(act.batch_id)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") openBatchInSupplyChain(act.batch_id);
                          }}
                        >
                          <div className="timeline-dot-col">
                            <span className="timeline-green-dot" />
                          </div>

                          <div className="activity-icon-tile">
                            <EventIcon size={17} />
                          </div>

                          <div className="activity-main-info">
                            <strong>
                              {act.batch_id} · {act.event_type === "PRODUCT_CREATED" ? act.product_name : meta.headline}
                            </strong>
                            <small>
                              {act.notes || meta.headline} · {act.location}
                            </small>
                          </div>

                          <span className="role-pill">{meta.role}</span>

                          <span className="activity-time">
                            {formatActivityTimestamp(act.created_at)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="panel-card">
                <div className="card-header-row">
                  <h2>Blockchain integrity</h2>
                  <div className="preprod-chip-group">
                    <span className="cardano-mark">✺ Cardano Preprod</span>
                    <span className="testnet-pill">Testnet</span>
                  </div>
                </div>

                <IntegrityDonut
                  confirmed={dashboardStats.confirmedEvents}
                  pending={dashboardStats.pendingEvents}
                  unanchored={dashboardStats.unanchoredEvents}
                  failed={dashboardStats.failedEvents}
                  percentage={dashboardStats.anchoredPercentage}
                />
              </div>
            </div>

            {/* Bottom Card: Recent Product Batches */}
            <div className="panel-card" style={{ marginTop: "20px" }}>
              <div className="card-header-row">
                <h2>Recent product batches</h2>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setActive("Products")}
                >
                  View all <ArrowRight size={15} />
                </button>
              </div>

              {loading ? (
                <p className="helper">Loading products...</p>
              ) : error ? (
                <div className="wallet-alert wallet-alert-error">
                  <AlertCircle size={16} />
                  <span>{error}</span>
                  <button type="button" className="secondary-btn" onClick={fetchDashboardData}>
                    Retry
                  </button>
                </div>
              ) : (
                <ProductTable
                  products={filteredProducts.slice(0, 5)}
                  onManage={openBatchInSupplyChain}
                  onVerify={(id) => navigate(`/verify/${encodeURIComponent(id)}`)}
                />
              )}
            </div>
          </section>
        )}

        {/* PRODUCTS PAGE */}
        {active === "Products" && (
          <section className="content">
            <div className="welcome">
              <div>
                <p className="eyebrow">INVENTORY</p>
                <h1>Products &amp; Batches</h1>
                <p>Manage registered product batches, QR passports, and Cardano Preprod status.</p>
              </div>

              <button type="button" className="primary" onClick={openRegisterModal}>
                <PlusCircle size={18} />
                Register product
              </button>
            </div>

            <div className="panel-card">
              {loading ? (
                <p className="helper">Loading products...</p>
              ) : error ? (
                <div className="wallet-alert wallet-alert-error">
                  <AlertCircle size={16} />
                  <span>{error}</span>
                  <button type="button" className="secondary-btn" onClick={fetchDashboardData}>
                    Retry
                  </button>
                </div>
              ) : (
                <ProductTable
                  products={filteredProducts}
                  onManage={openBatchInSupplyChain}
                  onVerify={(id) => navigate(`/verify/${encodeURIComponent(id)}`)}
                  showActions
                />
              )}
            </div>
          </section>
        )}

        {/* SUPPLY CHAIN & CARDANO ANCHORING PAGE */}
        {active === "Supply Chain" && (
          <section className="content">
            <div className="welcome" style={{ marginBottom: "20px" }}>
              <div>
                <p className="eyebrow">PROVENANCE &amp; ANCHORING</p>
                <h1>Supply-Chain Events &amp; QR Codes</h1>
                <p>
                  Record custody milestones, inspect SHA-256 hash chains, and anchor proofs to Cardano Preprod.
                </p>
              </div>
            </div>

            <SupplyChainManager
              products={products}
              selectedBatchId={selectedBatchId}
              onSelectBatch={setSelectedBatchId}
              onOpenAuth={() => setAuthModalOpen(true)}
              onNotify={notify}
              onDataChanged={fetchDashboardData}
            />
          </section>
        )}

        {/* VERIFICATION PAGE */}
        {active === "Verification" && (
          <section className="content">
            <div className="welcome" style={{ marginBottom: "20px" }}>
              <div>
                <p className="eyebrow">TRUST &amp; TRANSPARENCY</p>
                <h1>Product Verification</h1>
                <p>Search any batch ID to open its public QR verification &amp; Cardano Preprod proof page.</p>
              </div>
            </div>

            <div className="panel-card">
              <form className="search-box" onSubmit={handleVerificationSearch} style={{ marginTop: 0 }}>
                <Search size={18} />
                <input
                  type="text"
                  placeholder="Enter batch ID, e.g. CT-001"
                  value={verifySearch}
                  onChange={(e) => setVerifySearch(e.target.value)}
                />
                <button className="primary" type="submit">
                  Verify Product
                </button>
              </form>

              <div className="quick-batch-grid">
                {products.slice(0, 6).map((p) => (
                  <button
                    type="button"
                    key={p.id}
                    className="quick-batch-card"
                    onClick={() => navigate(`/verify/${encodeURIComponent(p.id)}`)}
                  >
                    <ProductThumb name={p.name} />
                    <div style={{ textAlign: "left", flex: 1 }}>
                      <strong>{p.name}</strong>
                      <small>{p.id} · {p.origin}</small>
                    </div>
                    <ArrowUpRight size={16} />
                  </button>
                ))}
              </div>
            </div>
          </section>
        )}

        {/* ANALYTICS PAGE (Live TiDB Metrics) */}
        {active === "Analytics" && (
          <section className="content">
            <div className="welcome" style={{ marginBottom: "20px" }}>
              <div>
                <p className="eyebrow">LIVE DATABASE TELEMETRY</p>
                <h1>Supply-Chain Analytics</h1>
                <p>Computed directly from TiDB records and Cardano Preprod transaction confirmations.</p>
              </div>
            </div>

            <div className="overview-mid-grid">
              <div className="panel-card">
                <div className="card-header-row">
                  <h2>Anchoring Coverage</h2>
                  <span className="testnet-pill">{dashboardStats.anchoredPercentage}% Anchored</span>
                </div>
                <IntegrityDonut
                  confirmed={dashboardStats.confirmedEvents}
                  pending={dashboardStats.pendingEvents}
                  unanchored={dashboardStats.unanchoredEvents}
                  failed={dashboardStats.failedEvents}
                  percentage={dashboardStats.anchoredPercentage}
                />
              </div>

              <div className="panel-card">
                <div className="card-header-row">
                  <h2>Events per Product Batch</h2>
                </div>
                <div className="bar-list">
                  {products.length === 0 ? (
                    <p className="helper">No product batches registered yet.</p>
                  ) : (
                    products.map((p) => {
                      const maxEvents = Math.max(...products.map((x) => x.eventCount), 1);
                      const pct = Math.round((p.eventCount / maxEvents) * 100);
                      return (
                        <div key={p.id} className="bar-row">
                          <div className="bar-row-head">
                            <span><strong>{p.id}</strong> · {p.name}</span>
                            <span>{p.eventCount} events</span>
                          </div>
                          <div className="bar-track">
                            <div className="bar-fill" style={{ width: `${Math.max(pct, 6)}%` }} />
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </section>
        )}

        {/* TEAM & ACCESS PAGE */}
        {active === "Team & Access" && (
          <section className="content">
            <div className="welcome" style={{ marginBottom: "20px" }}>
              <div>
                <p className="eyebrow">AUTHENTICATION &amp; RBAC</p>
                <h1>Team &amp; Access Control</h1>
                <p>JWT-authenticated supply-chain participants and role-based permissions.</p>
              </div>
              {!isAuthenticated ? (
                <button type="button" className="primary" onClick={() => setAuthModalOpen(true)}>
                  <LogIn size={16} /> Sign In / Register
                </button>
              ) : (
                <button type="button" className="ghost-danger-btn" onClick={logout}>
                  <LogOut size={16} /> Sign Out
                </button>
              )}
            </div>

            <div className="panel-card" style={{ marginBottom: "20px" }}>
              <h3>Current Session</h3>
              {isAuthenticated && user ? (
                <div className="product-meta-grid">
                  <div>
                    <span className="detail-label">Name</span>
                    <strong>{user.name}</strong>
                  </div>
                  <div>
                    <span className="detail-label">Email</span>
                    <strong>{user.email}</strong>
                  </div>
                  <div>
                    <span className="detail-label">Role</span>
                    <span className="role-pill">{user.role}</span>
                  </div>
                  <div>
                    <span className="detail-label">Organization</span>
                    <strong>{user.organization}</strong>
                  </div>
                </div>
              ) : (
                <p className="helper">
                  You are currently viewing public provenance data. Sign in or register a supply-chain account to register batches, add events, or anchor transactions.
                </p>
              )}
            </div>

            <div className="panel-card">
              <h3>Role-Based Authorization Matrix</h3>
              <div className="table-wrap" style={{ marginTop: "12px" }}>
                <table>
                  <thead>
                    <tr>
                      <th>ROLE</th>
                      <th>REGISTER BATCHES</th>
                      <th>RECORD SUPPLY EVENTS</th>
                      <th>ANCHOR TO CARDANO</th>
                      <th>PUBLIC VERIFY</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[
                      ["ADMIN", "Yes", "Yes", "Yes (with Eternl)", "Yes"],
                      ["PRODUCER", "Yes", "Yes", "Yes (with Eternl)", "Yes"],
                      ["PROCESSOR", "No", "Yes", "Yes (with Eternl)", "Yes"],
                      ["DISTRIBUTOR", "No", "Yes", "Yes (with Eternl)", "Yes"],
                      ["RETAILER", "No", "Yes", "Yes (with Eternl)", "Yes"]
                    ].map(([role, reg, evt, anchor, pub]) => (
                      <tr key={role}>
                        <td><strong>{role}</strong></td>
                        <td>{reg}</td>
                        <td>{evt}</td>
                        <td>{anchor}</td>
                        <td>{pub}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}

        {/* SETTINGS PAGE */}
        {active === "Settings" && (
          <section className="content">
            <div className="welcome" style={{ marginBottom: "20px" }}>
              <div>
                <p className="eyebrow">ENVIRONMENT &amp; WALLET</p>
                <h1>Platform Settings</h1>
                <p>Live Cardano Preprod connectivity, Eternl wallet verification, and API endpoints.</p>
              </div>
            </div>

            <ConnectWallet />

            <div className="panel-card" style={{ marginTop: "20px" }}>
              <h3>System &amp; Network Diagnostics</h3>
              <div className="product-meta-grid">
                <div>
                  <span className="detail-label">Backend API</span>
                  <strong>{API_BASE_URL}</strong>
                </div>
                <div>
                  <span className="detail-label">Database Status</span>
                  <strong>
                    {healthStatus === null
                      ? "Checking..."
                      : healthStatus.database === "connected"
                      ? "TiDB Cloud Connected"
                      : "Unavailable / Disconnected"}
                  </strong>
                </div>
                <div>
                  <span className="detail-label">Cardano Network</span>
                  <strong>{networkName || "Cardano Preprod"} ({preprodVerified ? "Verified" : "Wallet Not Verified"})</strong>
                </div>
                <div>
                  <span className="detail-label">Explorer</span>
                  <strong>{CARDANO_EXPLORER_URL}</strong>
                </div>
                {walletAddress && (
                  <div style={{ gridColumn: "1 / -1" }}>
                    <span className="detail-label">Connected Address</span>
                    <code className="mono-hash">{walletAddress}</code>
                  </div>
                )}
              </div>
            </div>
          </section>
        )}
      </main>

      {/* Register Product Modal */}
      {registerModalOpen && (
        <div className="modal-backdrop" role="dialog" aria-modal="true">
          <div className="modal-card modal-card-wide">
            <div className="modal-header">
              <div className="modal-title">
                <PlusCircle size={18} />
                <h3>Register New Product Batch</h3>
              </div>
              <button
                type="button"
                className="icon-close-btn"
                onClick={() => setRegisterModalOpen(false)}
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </div>

            <form className="modal-form" onSubmit={registerProduct}>
              <label>
                Product name
                <input
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="e.g. Ceylon Cinnamon"
                  required
                />
              </label>

              <div className="form-two-col">
                <label>
                  Batch ID
                  <input
                    value={form.id}
                    onChange={(e) => setForm({ ...form, id: e.target.value })}
                    placeholder="e.g. CT-005"
                    required
                  />
                </label>

                <label>
                  Origin
                  <input
                    value={form.origin}
                    onChange={(e) => setForm({ ...form, origin: e.target.value })}
                    placeholder="e.g. Matale, Sri Lanka"
                    required
                  />
                </label>
              </div>

              <div className="form-two-col">
                <label>
                  Quantity (optional)
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={form.quantity}
                    onChange={(e) => setForm({ ...form, quantity: e.target.value })}
                    placeholder="e.g. 100"
                  />
                </label>

                <label>
                  Unit
                  <input
                    value={form.unit}
                    onChange={(e) => setForm({ ...form, unit: e.target.value })}
                    placeholder="e.g. kg"
                  />
                </label>
              </div>

              <label>
                Description (optional)
                <textarea
                  rows={2}
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="Grade, certification, harvest notes..."
                />
              </label>

              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={form.createInitialEvent}
                  onChange={(e) => setForm({ ...form, createInitialEvent: e.target.checked })}
                />
                <span>Record initial PRODUCT_CREATED event with SHA-256 hash</span>
              </label>

              <button className="primary" type="submit" disabled={saving}>
                {saving ? "Registering..." : "Register Batch"}
              </button>
            </form>
          </div>
        </div>
      )}

      <AuthModal
        open={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onSuccess={(loggedUser) =>
          notify("success", `Signed in as ${loggedUser.name} (${loggedUser.role}).`)
        }
      />
    </div>
  );
}

// Product Table Component matching the Reference Image
function ProductTable({ products, onManage, onVerify, showActions = false }) {
  return (
    <div className="table-wrap-clean">
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th>Batch ID</th>
            <th>Origin</th>
            <th>Journey stage</th>
            <th>Blockchain status</th>
            {showActions && <th>Actions</th>}
          </tr>
        </thead>

        <tbody>
          {products.map((p) => {
            const meta = getEventMeta(p.rawStage);
            const StageIcon = meta.Icon;
            return (
              <tr
                key={p.id}
                className="clickable-row"
                onClick={() => onManage(p.id)}
              >
                <td>
                  <div className="product-cell">
                    <ProductThumb name={p.name} />
                    <strong>{p.name}</strong>
                  </div>
                </td>

                <td>
                  <span className="batch-pill">{p.id}</span>
                </td>

                <td>
                  <span className="origin-cell">
                    <MapPin size={14} className="muted-icon" />
                    {p.origin}
                  </span>
                </td>

                <td>
                  <span className="stage-pill">
                    <StageIcon size={13} />
                    {p.stage}
                  </span>
                </td>

                <td>
                  <BlockchainStatusPill status={p.status} />
                </td>

                {showActions && (
                  <td onClick={(e) => e.stopPropagation()}>
                    <div className="table-actions">
                      <button
                        type="button"
                        className="secondary-btn small-btn"
                        onClick={() => onManage(p.id)}
                      >
                        <QrCode size={14} /> Events &amp; QR
                      </button>
                      <button
                        type="button"
                        className="text-button small-btn"
                        onClick={() => onVerify(p.id)}
                      >
                        Verify <ArrowUpRight size={14} />
                      </button>
                    </div>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>

      {products.length === 0 && (
        <p className="helper" style={{ padding: "18px" }}>
          No matching products found.
        </p>
      )}
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/verify/:batchId" element={<VerifyProduct />} />
        <Route path="/*" element={<DashboardApp />} />
      </Routes>
    </BrowserRouter>
  );
}
