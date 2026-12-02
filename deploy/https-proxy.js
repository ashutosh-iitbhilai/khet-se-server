/**
 * HTTPS front door for a server without a domain name or root access.
 *
 * Browsers only allow location (and camera) on https pages, so the site must be served over
 * https. This listens on HTTPS_PORT (default 3443) with the certificate in CERT_DIR and passes:
 *   /api/...   → the API (API_TARGET, default http://127.0.0.1:5000)
 *   everything → the web app (WEB_TARGET, default http://127.0.0.1:3000)
 * It sets X-Forwarded-For to the visitor's address (one hop, so the API's rate limits stay per
 * visitor) and X-Forwarded-Proto: https. No dependencies: plain Node.
 *
 *   node https-proxy.js        (run by pm2 as "khetse-https")
 */
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const PORT = Number(process.env.HTTPS_PORT || 3443);
const CERT_DIR = process.env.CERT_DIR || path.join(__dirname, 'certs');
const API = new URL(process.env.API_TARGET || 'http://127.0.0.1:5000');
const WEB = new URL(process.env.WEB_TARGET || 'http://127.0.0.1:3000');

const server = https.createServer(
  { key: fs.readFileSync(path.join(CERT_DIR, 'key.pem')), cert: fs.readFileSync(path.join(CERT_DIR, 'cert.pem')) },
  (req, res) => {
    const target = req.url.startsWith('/api/') || req.url === '/api' ? API : WEB;
    const headers = { ...req.headers };
    const client = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    // Our own value, never the visitor's: they could otherwise fake their address.
    headers['x-forwarded-for'] = client;
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-host'] = req.headers.host || '';
    const upstream = http.request(
      { hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.setTimeout(120_000, () => upstream.destroy(new Error('upstream timeout')));
    upstream.on('error', (err) => {
      console.error(`${new Date().toISOString()} ${req.method} ${req.url} → ${err.message}`);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('Khet Se is restarting. Please try again in a moment.');
    });
    req.pipe(upstream);
  },
);

server.keepAliveTimeout = 65_000;
server.listen(PORT, '0.0.0.0', () => console.log(`${new Date().toISOString()} https on :${PORT} → api ${API.origin}, web ${WEB.origin}`));
