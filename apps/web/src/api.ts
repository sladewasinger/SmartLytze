function getIngressBasePath(): string {
  if (typeof window === 'undefined') return '/';
  let p = window.location.pathname || '/';
  // Strip trailing filename if served as .../index.html
  if (/\.[a-zA-Z0-9]+$/.test(p)) {
    p = p.slice(0, p.lastIndexOf('/') + 1);
  }
  if (!p.endsWith('/')) {
    p = `${p}/`;
  }
  return p;
}

export function apiUrl(path: string): string {
  if (!path) return path;
  if (path.startsWith('http://') || path.startsWith('https://') || path.startsWith('data:')) {
    return path;
  }
  const base = getIngressBasePath();
  if (base !== '/' && path.startsWith(base)) {
    return path;
  }
  const clean = path.replace(/^\/+/, '');
  return `${base}${clean}`;
}

export function wsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${apiUrl(path)}`;
}

export function isIngressMode(): boolean {
  return typeof window !== 'undefined' && window.location.pathname.includes('/api/hassio_ingress/');
}
