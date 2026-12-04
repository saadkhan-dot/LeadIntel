import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import mongoose from 'mongoose'
import { BuiltInDiscoveryAdapter } from '../src/discovery/crawler.js'
import { CrawlCancelledError } from '../src/discovery/fetch.js'
import { ScanJobManager } from '../src/services/jobManager.js'
import { AppSettings, CandidateRecord, ScanJob, ScanPage } from '../src/models/index.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function startFixtureServer(handler) {
  const timers = new Set()
  const server = createServer((req, res) => {
    const schedule = (fn, ms) => {
      const t = setTimeout(() => {
        timers.delete(t)
        fn()
      }, ms)
      timers.add(t)
      req.on('close', () => {
        clearTimeout(t)
        timers.delete(t)
      })
    }
    handler(req, res, schedule)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const t of timers) clearTimeout(t)
      timers.clear()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

const baseOptions = {
  maxPages: 100,
  maxDepth: 4,
  maxQueuedUrls: 5000,
  concurrency: 2,
  requestDelay: 0,
  requestTimeoutMs: 5000,
  sitemapDiscovery: true,
  internalLinkCrawling: true,
  feedDiscovery: false,
  queryParameterPolicy: 'preserve',
  allowLocalFixtures: true,
}

test('1 & 5. Cancelling during sitemap discovery (large sitemap URL persistence, 0 page requests attempted)', async () => {
  const urls = Array.from({ length: 500 }, (_, i) => `<url><loc>BASE/item-${i}</loc></url>`).join('')
  const server = await startFixtureServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end('User-agent: *\nAllow: /\n')
    }
    if (req.url === '/sitemap.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset>${urls.replaceAll('BASE', `http://${req.headers.host}`)}</urlset>`)
    }
    res.writeHead(404)
    res.end()
  })

  try {
    const adapter = new BuiltInDiscoveryAdapter()
    const controller = new AbortController()
    const savedPages = []
    let pagesAttempted = 0

    const start = Date.now()
    await assert.rejects(
      () => adapter.discover({
        siteUrl: server.baseUrl,
        options: baseOptions,
        signal: controller.signal,
        onStage: async () => {},
        onLog: async () => {},
        onMetrics: async patch => { if (patch.pagesAttempted) pagesAttempted += patch.pagesAttempted },
        onPage: async record => {
          savedPages.push(record.normalizedUrl)
          // Simulate DB write latency during sitemap URL persistence
          await wait(5)
          if (savedPages.length >= 10) controller.abort()
        },
      }),
      err => err instanceof CrawlCancelledError || err.message === 'Scan cancelled'
    )
    const elapsed = Date.now() - start
    assert.ok(elapsed < 1500, `Expected fast cancellation (<1500ms), took ${elapsed}ms`)
    assert.equal(pagesAttempted, 0)
    assert.ok(savedPages.length >= 10 && savedPages.length < 50, `Stopped early after ${savedPages.length} saved URLs`)
  } finally {
    await server.close()
  }
})

test('2. Cancelling during recursive sitemap index discovery stops child sitemap fetching', async () => {
  const fetched = []
  const server = await startFixtureServer((req, res, schedule) => {
    fetched.push(req.url)
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end('User-agent: *\nAllow: /\n')
    }
    if (req.url === '/sitemap.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><sitemapindex><sitemap><loc>http://${req.headers.host}/child-1.xml</loc></sitemap><sitemap><loc>http://${req.headers.host}/child-2.xml</loc></sitemap><sitemap><loc>http://${req.headers.host}/child-3.xml</loc></sitemap></sitemapindex>`)
    }
    if (req.url === '/child-1.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset><url><loc>http://${req.headers.host}/p1</loc></url></urlset>`)
    }
    if (req.url === '/child-2.xml') {
      schedule(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'content-type': 'application/xml' })
          res.end(`<?xml version="1.0"?><urlset><url><loc>http://${req.headers.host}/p2</loc></url></urlset>`)
        }
      }, 3000)
      return
    }
    res.writeHead(404)
    res.end()
  })

  try {
    const adapter = new BuiltInDiscoveryAdapter()
    const controller = new AbortController()
    const start = Date.now()
    const runPromise = adapter.discover({
      siteUrl: server.baseUrl,
      options: baseOptions,
      signal: controller.signal,
      onStage: async () => {},
      onLog: async msg => {
        if (msg.includes('/child-2.xml')) setTimeout(() => controller.abort(), 30)
      },
      onMetrics: async () => {},
      onPage: async () => {},
    })

    await assert.rejects(() => runPromise, err => err instanceof CrawlCancelledError || err.message === 'Scan cancelled')
    const elapsed = Date.now() - start
    assert.ok(elapsed < 1000, `Expected fast cancellation during recursive sitemap, took ${elapsed}ms`)
    assert.equal(fetched.includes('/child-3.xml'), false, 'Should not fetch subsequent child sitemaps after abort')
  } finally {
    await server.close()
  }
})

test('3. Cancelling during internal-link discovery stops adding remaining links on page', async () => {
  const links = Array.from({ length: 300 }, (_, i) => `<a href="/sub-${i}">Link ${i}</a>`).join('')
  const server = await startFixtureServer((req, res) => {
    if (req.url === '/robots.txt' || req.url === '/sitemap.xml' || req.url === '/sitemap_index.xml') {
      res.writeHead(404)
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<html><body>${links}</body></html>`)
  })

  try {
    const adapter = new BuiltInDiscoveryAdapter()
    const controller = new AbortController()
    const saved = []
    const start = Date.now()

    await assert.rejects(
      () => adapter.discover({
        siteUrl: server.baseUrl,
        options: { ...baseOptions, sitemapDiscovery: false },
        signal: controller.signal,
        onStage: async () => {},
        onLog: async () => {},
        onMetrics: async () => {},
        onPage: async record => {
          saved.push(record.normalizedUrl)
          if (record.source === 'internal-link') {
            await wait(5)
            if (saved.length >= 10) controller.abort()
          }
        },
      }),
      err => err instanceof CrawlCancelledError || err.message === 'Scan cancelled'
    )
    const elapsed = Date.now() - start
    assert.ok(elapsed < 1000, `Expected fast cancellation during internal link loop, took ${elapsed}ms`)
    assert.ok(saved.length < 30, `Stopped early after ${saved.length} links`)
  } finally {
    await server.close()
  }
})

test('4. Cancelling during slow page fetching aborts ongoing HTTP request immediately', async () => {
  const server = await startFixtureServer((req, res, schedule) => {
    if (req.url === '/robots.txt' || req.url === '/sitemap.xml' || req.url === '/sitemap_index.xml') {
      res.writeHead(404)
      return res.end()
    }
    schedule(() => {
      if (!res.destroyed) {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<html><body>slow</body></html>')
      }
    }, 4000)
  })

  try {
    const adapter = new BuiltInDiscoveryAdapter()
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 80)

    const start = Date.now()
    await assert.rejects(
      () => adapter.discover({
        siteUrl: server.baseUrl,
        options: { ...baseOptions, sitemapDiscovery: false },
        signal: controller.signal,
        onStage: async () => {},
        onLog: async () => {},
        onMetrics: async () => {},
        onPage: async () => {},
      }),
      err => err instanceof CrawlCancelledError || err.message === 'Scan cancelled'
    )
    const elapsed = Date.now() - start
    assert.ok(elapsed < 1000, `Expected aborted HTTP request in <1000ms, took ${elapsed}ms`)
  } finally {
    await server.close()
  }
})

test('6, 7, 8, 9. Queue cancellation, scan isolation, preserved URLs, and queue advancement with MongoDB', async () => {
  process.env.NODE_ENV = 'test'
  process.env.LEADINTEL_ALLOW_LOCAL_FIXTURES = 'true'
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/leadintel_cancel_test'
  await mongoose.connect(uri)

  const server = await startFixtureServer((req, res, schedule) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end('User-agent: *\nAllow: /\n')
    }
    if (req.url === '/sitemap.xml') {
      const urls = Array.from({ length: 150 }, (_, i) => `<url><loc>http://${req.headers.host}/slow-site/page-${i}</loc></url>`).join('')
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset>${urls}</urlset>`)
    }
    if (req.url.startsWith('/slow-site')) {
      schedule(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end('<html><body>slow</body></html>')
        }
      }, 3000)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html><body>fast site</body></html>')
  })

  try {
    await Promise.all([
      ScanJob.deleteMany({}),
      ScanPage.deleteMany({}),
      CandidateRecord.deleteMany({}),
    ])
    await AppSettings.findOneAndUpdate(
      { key: 'default' },
      { $set: { defaultPageLimit: 20, crawlDepth: 1, requestDelay: 0, concurrency: 2, requestTimeoutMs: 4000, sitemapDiscovery: true, internalLinkCrawling: true } },
      { upsert: true }
    )

    const manager = new ScanJobManager({ io: null })

    // Create 3 jobs:
    // Job 1 (slow-site) starts running immediately
    // Job 2 (queued-to-cancel) will be cancelled while still queued (Scenario 6)
    // Job 3 (fast-site) should run to completion after Job 1 is cancelled (Scenario 9)
    const job1 = await ScanJob.create({ type: 'website', target: `${server.baseUrl}/slow-site`, status: 'queued', options: { maxPages: 20, maxDepth: 1 } })
    const job2 = await ScanJob.create({ type: 'website', target: `${server.baseUrl}/cancel-queued`, status: 'queued', options: { maxPages: 5, maxDepth: 0 } })
    const job3 = await ScanJob.create({ type: 'website', target: `${server.baseUrl}/fast-site`, status: 'queued', options: { maxPages: 1, maxDepth: 0 } })

    await manager.enqueueBatch([job1, job2, job3])

    // Wait until Job 1 has discovered URLs from sitemap and is running
    let discoveredCount = 0
    for (let i = 0; i < 60; i++) {
      const current = await ScanJob.findById(job1._id)
      discoveredCount = await ScanPage.countDocuments({ scanId: job1._id })
      if (current.status === 'running' && discoveredCount > 0) break
      await wait(50)
    }
    assert.ok(discoveredCount > 0, 'Job 1 should have saved discovered URLs before cancellation')

    // 6. Cancel queued Job 2
    const cancelledQueued = await manager.cancel(job2._id)
    assert.equal(cancelledQueued.status, 'cancelled')

    // 7. Cancel running Job 1 (must not affect Job 3)
    const cancelStart = Date.now()
    await manager.cancel(job1._id)

    let j1Final, cancelElapsed = 0
    for (let i = 0; i < 60; i++) {
      j1Final = await ScanJob.findById(job1._id)
      if (j1Final.status === 'cancelled') {
        cancelElapsed = Date.now() - cancelStart
        break
      }
      await wait(50)
    }
    assert.equal(j1Final.status, 'cancelled', 'Job 1 should reach cancelled terminal state')
    assert.ok(cancelElapsed < 2000, `Job 1 cancellation should complete quickly (<2000ms), took ${cancelElapsed}ms`)

    // Wait for Job 3 to advance & complete
    let j3Final
    for (let i = 0; i < 120; i++) {
      j3Final = await ScanJob.findById(job3._id)
      if (j3Final.status === 'completed') break
      await wait(50)
    }

    // 8. Saved URLs from Job 1 remain preserved in MongoDB
    const preservedPages = await ScanPage.countDocuments({ scanId: job1._id })
    assert.ok(preservedPages > 0, `Preserved ScanPages for cancelled scan: ${preservedPages}`)

    // 9. Queue advanced and Job 3 completed without interference
    assert.equal(j3Final.status, 'completed', 'Job 3 should advance and complete after Job 1 cancellation')
    const j2Final = await ScanJob.findById(job2._id)
    assert.equal(j2Final.status, 'cancelled', 'Queued Job 2 remains cancelled and never ran')
    manager.setDatabaseAvailable(false)
    await wait(50)
  } finally {
    await Promise.all([
      ScanJob.deleteMany({}),
      ScanPage.deleteMany({}),
      CandidateRecord.deleteMany({}),
    ])
    await mongoose.disconnect()
    await server.close()
  }
})
