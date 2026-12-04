import { afterEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/components/ui/toast-store'
import { registerServiceWorker } from './pwa'

vi.mock('@/components/ui/toast-store', () => ({
  toast: { info: vi.fn(), dismiss: vi.fn() },
}))

const serviceWorkerDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
const secureContextDescriptor = Object.getOwnPropertyDescriptor(window, 'isSecureContext')
const readyStateDescriptor = Object.getOwnPropertyDescriptor(document, 'readyState')

function setServiceWorker(value: unknown) {
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value })
}

function setSecureContext(value: boolean) {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value })
}

function setReadyState(value: DocumentReadyState) {
  Object.defineProperty(document, 'readyState', { configurable: true, value })
}

function enableProduction() {
  vi.stubEnv('PROD', true)
}

afterEach(() => {
  if (serviceWorkerDescriptor) {
    Object.defineProperty(navigator, 'serviceWorker', serviceWorkerDescriptor)
  } else {
    Reflect.deleteProperty(navigator, 'serviceWorker')
  }
  if (secureContextDescriptor) {
    Object.defineProperty(window, 'isSecureContext', secureContextDescriptor)
  } else {
    Reflect.deleteProperty(window, 'isSecureContext')
  }
  if (readyStateDescriptor) {
    Object.defineProperty(document, 'readyState', readyStateDescriptor)
  } else {
    Reflect.deleteProperty(document, 'readyState')
  }
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('registerServiceWorker', () => {
  it('does nothing outside a production build', () => {
    vi.stubEnv('PROD', false)
    const register = vi.fn()
    setServiceWorker({ register, controller: {} })
    setSecureContext(true)
    setReadyState('complete')

    registerServiceWorker()

    expect(register).not.toHaveBeenCalled()
  })

  it('does nothing when the browser has no service worker support', () => {
    enableProduction()
    setServiceWorker(undefined)
    const addEventListener = vi.spyOn(window, 'addEventListener')

    expect(() => registerServiceWorker()).not.toThrow()
    expect(addEventListener).not.toHaveBeenCalled()
  })

  it('does nothing in an insecure context', () => {
    enableProduction()
    const register = vi.fn()
    setServiceWorker({ register, controller: {} })
    setSecureContext(false)
    setReadyState('complete')

    registerServiceWorker()

    expect(register).not.toHaveBeenCalled()
  })

  it('registers the shell worker from a secure context', async () => {
    enableProduction()
    const registration = {
      waiting: null,
      installing: null,
      addEventListener: vi.fn(),
    }
    const register = vi.fn().mockResolvedValue(registration)
    setServiceWorker({ register, controller: {} })
    setSecureContext(true)
    setReadyState('complete')

    registerServiceWorker()

    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/' })
  })

  it('prompts for a waiting update, activates it and reloads once', async () => {
    enableProduction()
    const waiting = { postMessage: vi.fn() }
    const registration = {
      waiting,
      installing: null,
      addEventListener: vi.fn(),
    }
    const controllerListeners: Array<() => void> = []
    const serviceWorker = {
      register: vi.fn().mockResolvedValue(registration),
      controller: {},
      addEventListener: vi.fn((type: string, listener: () => void) => {
        if (type === 'controllerchange') controllerListeners.push(listener)
      }),
    }
    const reload = vi.fn()
    setServiceWorker(serviceWorker)
    setSecureContext(true)
    setReadyState('complete')

    registerServiceWorker({ reloadPage: reload })

    await vi.waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
    const options = vi.mocked(toast.info).mock.calls[0][1]
    expect(options?.action?.label).toBe('Reload')
    options?.action?.onClick()
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' })
    expect(reload).not.toHaveBeenCalled()

    for (const listener of controllerListeners) listener()
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
