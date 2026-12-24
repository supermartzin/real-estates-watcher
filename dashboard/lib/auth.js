import crypto from 'node:crypto';

function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) {
    // Compare against self to keep constant-time behavior before returning false
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createBasicAuth({ username, password } = {}) {
  const enabled = Boolean(username && password);

  return {
    enabled,
    authenticate(req, res) {
      if (!enabled) return true;

      const authHeader = req.headers.authorization;
      if (typeof authHeader === 'string' && authHeader.startsWith('Basic ')) {
        const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
        const colonIdx = decoded.indexOf(':');
        if (colonIdx >= 0) {
          const providedUser = decoded.slice(0, colonIdx);
          const providedPass = decoded.slice(colonIdx + 1);
          const userOk = timingSafeEqualString(providedUser, username);
          const passOk = timingSafeEqualString(providedPass, password);
          if (userOk && passOk) {
            return true;
          }
        }
      }

      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="Real Estates Watcher Dashboard", charset="UTF-8"',
        'Content-Type': 'application/json; charset=utf-8'
      });
      res.end(JSON.stringify({ error: 'Authentication required' }));
      return false;
    }
  };
}
