'use client';

/**
 * Placeholder for progressive-web-app service-worker registration.
 *
 * `layout.tsx` renders <ServiceWorkerRegistration /> but no service worker
 * (public/sw.js) ships yet, so this intentionally registers nothing and renders
 * nothing — avoiding a 404 on a non-existent /sw.js.
 *
 * To enable a real PWA later: add public/sw.js (with a caching strategy), then
 * register it here from a useEffect guarded on
 * `process.env.NODE_ENV === 'production' && 'serviceWorker' in navigator`, and
 * fail gracefully if registration rejects.
 */
export function ServiceWorkerRegistration() {
  return null;
}

export default ServiceWorkerRegistration;
