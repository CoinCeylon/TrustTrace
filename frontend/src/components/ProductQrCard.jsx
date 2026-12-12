import { useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Download, Copy, Check, ExternalLink } from "lucide-react";

function ProductQrCard({ batchId, productName }) {
  const qrWrapperRef = useRef(null);
  const [copied, setCopied] = useState(false);

  const verifyUrl = `${window.location.origin}/verify/${encodeURIComponent(batchId)}`;

  const handleDownloadPng = () => {
    const svgEl = qrWrapperRef.current?.querySelector("svg");
    if (!svgEl) return;

    const svgData = new XMLSerializer().serializeToString(svgEl);
    const svgBlob = new Blob([svgData], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(svgBlob);

    const img = new Image();
    img.onload = () => {
      const size = 480;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size + 56;
      const ctx = canvas.getContext("2d");

      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 24, 16, size - 48, size - 48);

      ctx.fillStyle = "#123d32";
      ctx.font = "bold 20px Inter, Arial, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(`TrustTrace · ${batchId}`, size / 2, size + 16);

      ctx.fillStyle = "#567065";
      ctx.font = "14px Inter, Arial, sans-serif";
      ctx.fillText(productName || "Verified Provenance", size / 2, size + 40);

      const pngUrl = canvas.toDataURL("image/png");
      const link = document.createElement("a");
      link.href = pngUrl;
      link.download = `trusttrace-qr-${batchId}.png`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
    };
    img.src = url;
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(verifyUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div className="qr-card">
      <div className="qr-frame" ref={qrWrapperRef}>
        <QRCodeSVG
          value={verifyUrl}
          size={190}
          level="H"
          includeMargin
          bgColor="#ffffff"
          fgColor="#123d32"
        />
      </div>

      <div className="qr-meta">
        <p className="qr-label">Public Verification URL</p>
        <code className="qr-url">{verifyUrl}</code>

        <div className="qr-btn-row">
          <button type="button" className="primary" onClick={handleDownloadPng}>
            <Download size={15} />
            Download QR PNG
          </button>

          <button type="button" className="secondary-btn" onClick={handleCopyUrl}>
            {copied ? <Check size={15} /> : <Copy size={15} />}
            {copied ? "Copied!" : "Copy Link"}
          </button>

          <a
            href={`/verify/${encodeURIComponent(batchId)}`}
            target="_blank"
            rel="noreferrer"
            className="secondary-btn link-btn"
          >
            <ExternalLink size={15} />
            Open Public Page
          </a>
        </div>
      </div>
    </div>
  );
}

export default ProductQrCard;
