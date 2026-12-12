import axios from "axios";

export const API_BASE_URL = (
  import.meta.env.VITE_API_URL || "http://localhost:5000/api"
).replace(/\/+$/, "");

export const CARDANO_EXPLORER_URL = (
  import.meta.env.VITE_CARDANO_EXPLORER_URL || "https://preprod.cardanoscan.io"
).replace(/\/+$/, "");

export const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 30000
});

api.interceptors.request.use((config) => {
  const token = localStorage.getItem("trusttrace_token");
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

export function getExplorerTxUrl(txHash) {
  if (!txHash) return null;
  return `${CARDANO_EXPLORER_URL}/transaction/${txHash}`;
}
