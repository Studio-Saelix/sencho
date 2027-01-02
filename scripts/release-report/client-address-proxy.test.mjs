/** Run: node --test scripts/release-report/client-address-proxy.test.mjs */

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { createProxy } from './client-address-proxy.mjs'

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))

describe('client-address-proxy', () => {
  const app = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('set-cookie', ['a=1', 'b=2'])
    res.end(JSON.stringify({ from: req.headers['x-forwarded-for'], host: req.headers.host, body }))
  })
  app.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.pipe(socket)
  })
  let proxy
  let port

  before(async () => {
    proxy = createProxy(`http://127.0.0.1:${await listen(app)}`)
    port = await listen(proxy)
  })
  after(() => {
    for (const server of [proxy, app]) { server.close(); server.closeAllConnections() }
  })

  const request = async (path, init) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, init)
    return { res, seen: await res.json() }
  }

  it('gives each sign-in its own address and everything else one', async () => {
    const signIn = () => request('/api/auth/login', { method: 'POST', body: '{"u":1}' })
    const first = await signIn()
    const second = await signIn()
    assert.notEqual(first.seen.from, second.seen.from)
    assert.equal(first.seen.body, '{"u":1}')
    const reads = [await request('/api/stacks'), await request('/api/auth/login')]
    assert.equal(reads[0].seen.from, reads[1].seen.from)
  })

  it('replaces a forwarded address sent by the client and keeps the host', async () => {
    const { res, seen } = await request('/api/stacks', { headers: { 'x-forwarded-for': '203.0.113.9' } })
    assert.notEqual(seen.from, '203.0.113.9')
    assert.equal(seen.host, `127.0.0.1:${port}`)
    assert.deepEqual(res.headers.getSetCookie(), ['a=1', 'b=2'])
  })

  it('passes a WebSocket upgrade through in both directions', async () => {
    const socket = net.connect(port, '127.0.0.1')
    socket.write('GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    let seen = ''
    for await (const chunk of socket) {
      const upgraded = seen.includes('\r\n\r\n')
      seen += chunk
      if (!upgraded && seen.includes('\r\n\r\n')) socket.write('ping')
      if (seen.endsWith('ping')) break
    }
    assert.match(seen, /^HTTP\/1\.1 101 /)
  })
})
