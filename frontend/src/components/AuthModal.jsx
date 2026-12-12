import { useState } from "react";
import { X, Lock, UserPlus, LogIn, AlertCircle } from "lucide-react";
import { useAuth } from "../context/AuthContext";

const ROLES = [
  { value: "PRODUCER", label: "Producer (Origin / Farm)" },
  { value: "PROCESSOR", label: "Processor (Grading / Packaging)" },
  { value: "DISTRIBUTOR", label: "Distributor (Logistics / Export)" },
  { value: "RETAILER", label: "Retailer (Storefront / Inspection)" }
];

function AuthModal({ open, onClose, initialMode = "login", onSuccess }) {
  const { login, register } = useAuth();
  const [mode, setMode] = useState(initialMode);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [organization, setOrganization] = useState("");
  const [role, setRole] = useState("PRODUCER");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [wasOpen, setWasOpen] = useState(open);

  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setError("");
      setPassword("");
      setMode(initialMode);
    }
  }

  if (!open) return null;

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      let loggedUser;
      if (mode === "login") {
        loggedUser = await login(email, password);
      } else {
        loggedUser = await register({
          name,
          email,
          password,
          organization,
          role
        });
      }
      if (onSuccess) onSuccess(loggedUser);
      onClose();
    } catch (err) {
      setError(err.response?.data?.message || err.message || "Authentication failed.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className="modal-card">
        <div className="modal-header">
          <div className="modal-title">
            <Lock size={18} />
            <h3>{mode === "login" ? "Sign In to TrustTrace" : "Create Supply-Chain Account"}</h3>
          </div>
          <button type="button" className="icon-close-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="auth-tabs">
          <button
            type="button"
            className={`auth-tab ${mode === "login" ? "active" : ""}`}
            onClick={() => {
              setMode("login");
              setError("");
            }}
          >
            <LogIn size={15} /> Sign In
          </button>
          <button
            type="button"
            className={`auth-tab ${mode === "register" ? "active" : ""}`}
            onClick={() => {
              setMode("register");
              setError("");
            }}
          >
            <UserPlus size={15} /> Register
          </button>
        </div>

        <form className="modal-form" onSubmit={handleSubmit}>
          {mode === "register" && (
            <>
              <label>
                Full Name
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Kasun Perera"
                  required
                />
              </label>

              <label>
                Organization
                <input
                  type="text"
                  value={organization}
                  onChange={(e) => setOrganization(e.target.value)}
                  placeholder="e.g. Matale Spice Cooperative"
                  required
                />
              </label>

              <label>
                Supply-Chain Role
                <select value={role} onChange={(e) => setRole(e.target.value)}>
                  {ROLES.map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}

          <label>
            Email Address
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@organization.com"
              required
            />
          </label>

          <label>
            Password
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === "register" ? "Minimum 8 characters" : "Enter your password"}
              minLength={mode === "register" ? 8 : undefined}
              required
            />
          </label>

          {error && (
            <div className="wallet-alert wallet-alert-error">
              <AlertCircle size={16} />
              <span>{error}</span>
            </div>
          )}

          <button type="submit" className="primary" disabled={submitting}>
            {submitting
              ? "Please wait..."
              : mode === "login"
              ? "Sign In"
              : "Create Account"}
          </button>
        </form>
      </div>
    </div>
  );
}

export default AuthModal;
