import { httpRequests, httpDuration } from '../services/metricsRegistry.js';

// Records one counter increment and one histogram observation per request on
// the main app (the metrics port has no middleware, so /metrics is never
// counted here). Registered in app.js before the routes.

// Health probes are infrastructure noise, not traffic. /api/health is the same
// liveness handler as /healthz, so it is skipped too.
const SKIP = new Set(['/healthz', '/readyz', '/api/health']);

// The matched route pattern, e.g. /api/seasons/:season/status — never the raw
// URL, so a scanner hitting random paths can't create unbounded series.
// req.route.path is the path within a mounted router, so the full pattern is
// req.baseUrl + req.route.path. Anything without a concrete matched route —
// the SPA fallback (whose only wildcard path is /{*path}), the /api 404
// middleware, or a static file — folds into a single `unmatched` label.
function routeLabel(req) {
  const path = req.route?.path;
  if (!path || path.includes('*') || path.includes('{')) return 'unmatched';
  return (req.baseUrl ?? '') + path;
}

export function httpMetrics(req, res, next) {
  if (SKIP.has(req.path)) return next();

  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const route = routeLabel(req);
    httpRequests.inc({ method: req.method, route, status: String(res.statusCode) });
    httpDuration.observe({ method: req.method, route }, Number(process.hrtime.bigint() - start) / 1e9);
  });
  next();
}