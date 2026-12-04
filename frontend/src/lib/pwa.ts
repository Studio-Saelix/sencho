import { toast } from '@/components/ui/toast-store'

let promptedWorker: ServiceWorker | null = null
let updateToastId: string | null = null

export interface RegisterServiceWorkerOptions {
  /** Overrides the page reload so tests can observe it. */
  reloadPage?: () => void
}

/**
 * Registers the app-shell service worker when the browser and context support
 * it. Registration is optional: plain-HTTP deployments and browsers without
 * service workers keep loading the app normally, without console noise.
 */
export function registerServiceWorker(options: RegisterServiceWorkerOptions = {}): void {
  // The dev server serves the unbuilt worker with a fixed cache name. Installing
  // it in a developer browser hides edits, so only production builds register.
  if (!import.meta.env.PROD) return
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return
  if (!('serviceWorker' in navigator) || !navigator.serviceWorker) return
  if (!window.isSecureContext) return

  const reloadPage = options.reloadPage ?? (() => window.location.reload())

  const start = () => {
    void navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        const promptForUpdate = () => {
          const waiting = registration.waiting
          if (!waiting || !navigator.serviceWorker.controller) return
          if (promptedWorker === waiting) return
          promptedWorker = waiting
          if (updateToastId) toast.dismiss(updateToastId)
          updateToastId = toast.info('A new version of Sencho is ready.', {
            duration: Infinity,
            action: {
              label: 'Reload',
              onClick: () => {
                // Read the current waiting worker at click time: another
                // update may have replaced the one that opened this toast.
                const activeWaiting = registration.waiting
                if (!activeWaiting) {
                  reloadPage()
                  return
                }
                navigator.serviceWorker.addEventListener('controllerchange', reloadPage, {
                  once: true,
                })
                activeWaiting.postMessage({ type: 'SKIP_WAITING' })
              },
            },
          })
        }

        promptForUpdate()
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing
          if (!installing) return
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed') promptForUpdate()
          })
        })
      })
      .catch(() => {
        // The service worker is an enhancement. A failed registration must not
        // interrupt the app, and an insecure context must not log on every load.
      })
  }

  if (document.readyState === 'complete') start()
  else window.addEventListener('load', start, { once: true })
}
