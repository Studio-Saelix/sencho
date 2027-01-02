#!/usr/bin/env node
/**
 * Forward a local port to a Sencho container, giving each sign-in its own
 * client address.
 *
 * A production image allows five sign-ins per address every 15 minutes, and the
 * browser journeys sign in on almost every test. The container is told to trust
 * this proxy, as it would a real reverse proxy, so the image under test runs
 * unmodified with its limiter on.
 *
 *   --listen <port> --target <http://host:port>
 */

import http from 'node:http'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const SIGN_IN = /^\/api\/auth\/(login|setup)(\?|$)/
const SHARED_ADDRESS = '192.0.2.1'

export function createProxy(target) {
  const { hostname, port } = new URL(target)
  let signIns = 0

  const forward = (req) => {
    let address = SHARED_ADDRESS
    if (req.method === 'POST' && SIGN_IN.test(req.url)) {
      signIns += 1
      address = `10.${(signIns >> 16) & 255}.${(signIns >> 8) & 255}.${signIns & 255}`
    }
    return http.request({
      hostname, port, method: req.method, path: req.url,
      headers: { ...req.headers, 'x-forwarded-for': address },
      // A new connection each time: a pooled one the app has just closed would
      // surface as a failed request that the image did not cause.
      agent: false,
    })
  }

  const server = http.createServer((req, res) => {
    const upstream = forward(req)
    upstream.on('response', (reply) => {
      res.writeHead(reply.statusCode, reply.rawHeaders)
      reply.pipe(res)
      reply.on('error', () => res.destroy())
    })
    upstream.on('error', (error) => {
      // A browser that navigated away also lands here; only a live request is news.
      if (!res.destroyed) console.error(`${new Date().toISOString()} upstream request failed: ${error.code}`)
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(502, { 'content-type': 'text/plain' }).end(`upstream: ${error.message}`)
    })
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  })

  server.on('upgrade', (req, socket, head) => {
    const upstream = forward(req)
    upstream.on('upgrade', (reply, upstreamSocket, upstreamHead) => {
      const headers = []
      for (let i = 0; i < reply.rawHeaders.length; i += 2) headers.push(`${reply.rawHeaders[i]}: ${reply.rawHeaders[i + 1]}`)
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join('\r\n')}\r\n\r\n`)
      if (upstreamHead.length > 0) socket.write(upstreamHead)
      if (head.length > 0) upstreamSocket.write(head)
      upstreamSocket.on('error', () => socket.destroy())
      socket.on('close', () => upstreamSocket.destroy())
      upstreamSocket.pipe(socket).pipe(upstreamSocket)
    })
    // A refused upgrade arrives as an ordinary response.
    upstream.on('response', (reply) => {
      socket.end(`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}\r\nConnection: close\r\n\r\n`)
      reply.resume()
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
    upstream.end()
  })

  return server
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values: args } = parseArgs({ options: { listen: { type: 'string' }, target: { type: 'string' } } })
  createProxy(args.target).listen(Number(args.listen), () => console.log(`forwarding port ${args.listen} to ${args.target}`))
}
