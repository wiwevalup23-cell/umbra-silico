import { registerSW } from 'virtual:pwa-register'

export const updateServiceWorker = registerSW({
  immediate: true,
  onNeedReload() {
    // Workbox has already activated the new worker. A mounted workspace
    // owns navigation while it finishes local writes or asks the user.
    if (window.dispatchEvent(new Event('umbra:before-update', { cancelable: true }))) {
      window.location.reload()
    }
  },
  onOfflineReady() {
    document.documentElement.dataset.pwaOfflineReady = 'true'
  },
  onRegisteredSW() {
    document.documentElement.dataset.pwaRegistered = 'true'
  },
  onRegisterError() {
    document.documentElement.dataset.pwaRegistration = 'error'
  },
})

