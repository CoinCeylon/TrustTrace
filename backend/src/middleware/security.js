/**
 * Lightweight security headers and sliding-window rate limiting middleware.
 */

function securityHeaders(req, res, next) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (process.env.NODE_ENV === "production") {
        res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
}

function createRateLimiter({ windowMs = 60_000, max = 120, message = "Too many requests. Please slow down." } = {}) {
    const hits = new Map();

    // Periodic cleanup to avoid unbounded memory growth
    const cleanup = setInterval(() => {
        const cutoff = Date.now() - windowMs;
        for (const [key, timestamps] of hits.entries()) {
            const recent = timestamps.filter((t) => t > cutoff);
            if (recent.length === 0) {
                hits.delete(key);
            } else {
                hits.set(key, recent);
            }
        }
    }, Math.max(windowMs, 60_000));
    if (cleanup.unref) cleanup.unref();

    return function rateLimiter(req, res, next) {
        if (process.env.DISABLE_RATE_LIMIT === "true") {
            return next();
        }
        const key = req.ip || req.socket?.remoteAddress || "unknown";
        const now = Date.now();
        const cutoff = now - windowMs;
        const recent = (hits.get(key) || []).filter((t) => t > cutoff);
        recent.push(now);
        hits.set(key, recent);

        if (recent.length > max) {
            return res.status(429).json({
                success: false,
                message
            });
        }
        return next();
    };
}

function malformedJsonHandler(err, req, res, next) {
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
        return res.status(400).json({
            success: false,
            message: "Malformed JSON request payload."
        });
    }
    return next(err);
}

function safeErrorHandler(err, req, res, next) {
    if (res.headersSent) {
        return next(err);
    }
    if (err && typeof err.message === "string" && err.message.startsWith("Origin ")) {
        return res.status(403).json({
            success: false,
            message: "Origin not permitted by CORS policy."
        });
    }
    console.error("Unhandled API error:", err?.message || err);
    return res.status(500).json({
        success: false,
        message: "An unexpected server error occurred."
    });
}

module.exports = {
    securityHeaders,
    createRateLimiter,
    malformedJsonHandler,
    safeErrorHandler
};
