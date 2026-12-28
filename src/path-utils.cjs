const path = require('node:path');

function isInsideRoot(resolvedRoot, candidate) {
  if (candidate === resolvedRoot) return true;
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  return candidate.startsWith(prefix);
}

function safeJoin(root, requestPath) {
  if (typeof requestPath !== 'string' || requestPath.length === 0) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;

  decoded = decoded.replace(/\\/g, '/');

  const resolvedRoot = path.resolve(root);

  if (path.isAbsolute(decoded)) {
    const absoluteCandidate = path.resolve(decoded);
    if (isInsideRoot(resolvedRoot, absoluteCandidate)) return absoluteCandidate;
  }

  const relative = decoded.replace(/^\/+/, '');
  const candidate = path.resolve(resolvedRoot, relative);
  if (!isInsideRoot(resolvedRoot, candidate)) return null;
  return candidate;
}

function toPosixRelative(root, absolutePath) {
  return path.relative(root, absolutePath).split(path.sep).join('/');
}

module.exports = {
  safeJoin,
  toPosixRelative,
};
