import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import mongoose from 'mongoose'
import { BuiltInDiscoveryAdapter, calculateUrlPriority, CRAWL_PRIORITY } from '../src/discovery/crawler.js'
import { CrawlCancelledError } from '../src/discovery/fetch.js'
import { ScanJobManager } from '../src/services/jobManager.js'
import { AppSettings, CandidateRecord, ScanJob, ScanPage } from '../src/models/index.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function startFixtureServer(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

test('Priority: founders, profiles, portfolio, contact, about, team, leadership, people, staff are prioritized', () => {
  const usefulPaths = ['/contact', '/about', '/team', '/leadership', '/founders', '/people', '/profiles', '/staff', '/portfolio']
  for (const path of usefulPaths) {
    assert.equal(
      calculateUrlPriority({ url: `https://ex.test${path}`, source: 'sitemap' }),
      CRAWL_PRIORITY.RELEVANT_SITEMAP,
      `Expected ${path} to have RELEVANT_SITEMAP priority`
    )
    assert.equal(
      calculateUrlPriority({ url: `https://ex.test${path}`, source: 'internal-link' }),
      CRAWL_PRIORITY.RELEVANT_INTERNAL,
      `Expected ${path} to have RELEVANT_INTERNAL priority`
    )
  }
  assert.equal(calculateUrlPriority({ url: 'https://ex.test/blog/2025-update', source: 'sitemap' }), CRAWL_PRIORITY.GENERIC_SITEMAP_OR_FEED)
})

test('Sitemap truncation preserves useful pages placed at the end of a large sitemap', async () => {
  const server = await startFixtureServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end('User-agent: *\nAllow: /\n')
    }
    if (req.url === '/sitemap.xml') {
      const blogUrls = Array.from({ length: 300 }, (_, i) => `<url><loc>http://${req.headers.host}/blog/post-${i}</loc></url>`).join('')
      const usefulUrls = ['founders', 'team', 'contact', 'portfolio', 'leadership']
        .map(p => `<url><loc>http://${req.headers.host}/${p}</loc></url>`)
        .join('')
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset>${blogUrls}${usefulUrls}</urlset>`)
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html><body>ok</body></html>')
  })

  try {
    const adapter = new BuiltInDiscoveryAdapter()
    const discovered = new Set()
    await adapter.discover({
      siteUrl: server.baseUrl,
      options: {
        maxPages: 10,
        maxDepth: 1,
        maxQueuedUrls: 50,
        concurrency: 2,
        requestDelay: 0,
        requestTimeoutMs: 3000,
        sitemapDiscovery: true,
        internalLinkCrawling: true,
        feedDiscovery: false,
        allowLocalFixtures: true,
      },
      signal: new AbortController().signal,
      onStage: async () => {},
      onLog: async () => {},
      onMetrics: async () => {},
      onPage: async record => { discovered.add(record.normalizedUrl) },
      onPagesBatch: async records => { for (const r of records) discovered.add(r.normalizedUrl) },
    })

    const discoveredList = [...discovered]
    assert.ok(discoveredList.length <= 50, `Discovered URLs bounded to <= 50 (got ${discoveredList.length})`)
    for (const useful of ['/founders', '/team', '/contact', '/portfolio', '/leadership']) {
      assert.ok(discoveredList.some(u => u.endsWith(useful)), `Expected ${useful} to be preserved despite truncation`)
    }
  } finally {
    await server.close()
  }
})

test('Batched persistence uses ScanPage.bulkWrite, preserves deduplication, and respects cancellation between batches', async () => {
  process.env.NODE_ENV = 'test'
  process.env.LEADINTEL_ALLOW_LOCAL_FIXTURES = 'true'
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/leadintel_perf_test')

  const server = await startFixtureServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end('User-agent: *\nAllow: /\n')
    }
    if (req.url === '/sitemap.xml') {
      // Include duplicate URLs to verify deduplication
      const urls = Array.from({ length: 240 }, (_, i) => `<url><loc>http://${req.headers.host}/p-${i % 180}</loc></url>`).join('')
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset>${urls}</urlset>`)
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html><body>ok</body></html>')
  })

  const origBulkWrite = ScanPage.bulkWrite.bind(ScanPage)
  let bulkCalls = 0
  ScanPage.bulkWrite = (...args) => {
    bulkCalls++
    return origBulkWrite(...args)
  }

  try {
    await Promise.all([ScanJob.deleteMany({}), ScanPage.deleteMany({}), CandidateRecord.deleteMany({})])
    await AppSettings.findOneAndUpdate(
      { key: 'default' },
      { $set: { defaultPageLimit: 10, crawlDepth: 1, requestDelay: 0, concurrency: 2, requestTimeoutMs: 4000, sitemapDiscovery: true, internalLinkCrawling: true } },
      { upsert: true }
    )

    const manager = new ScanJobManager({ io: null })
    const job = await ScanJob.create({ type: 'website', target: server.baseUrl, status: 'queued', options: { maxPages: 10, maxDepth: 1 } })
    await manager.enqueue(job)

    let finalJob
    for (let i = 0; i < 100; i++) {
      finalJob = await ScanJob.findById(job._id)
      if (['completed', 'failed', 'cancelled'].includes(finalJob.status)) break
      await wait(40)
    }

    assert.equal(finalJob.status, 'completed')
    assert.ok(bulkCalls >= 1 && bulkCalls <= 5, `Expected batched bulkWrite calls (1-5), got ${bulkCalls}`)
    const pageCount = await ScanPage.countDocuments({ scanId: job._id })
    assert.equal(pageCount, 181, 'Should persist 180 unique sitemap URLs + 1 seed URL without duplicates')
    assert.equal(finalJob.progress?.urlsDiscovered, 181)
    assert.equal(finalJob.progress?.pagesAttempted, 10)

    // Verify batch cancellation stops between chunks
    const adapter = new BuiltInDiscoveryAdapter()
    const controller = new AbortController()
    let batchesFlushed = 0
    await assert.rejects(
      () => adapter.discover({
        siteUrl: server.baseUrl,
        options: {
          maxPages: 10,
          maxDepth: 1,
          maxQueuedUrls: 250,
          concurrency: 2,
          requestDelay: 0,
          requestTimeoutMs: 3000,
          sitemapDiscovery: true,
          internalLinkCrawling: false,
          feedDiscovery: false,
          allowLocalFixtures: true,
        },
        signal: controller.signal,
        onStage: async () => {},
        onLog: async () => {},
        onMetrics: async () => {},
        onPage: async () => {},
        onPagesBatch: async () => {
          batchesFlushed++
          controller.abort()
        },
      }),
      err => err instanceof CrawlCancelledError || err.message === 'Scan cancelled'
    )
    assert.equal(batchesFlushed, 1, 'Should abort between 100-URL chunks')

    manager.setDatabaseAvailable(false)
    await wait(50)
  } finally {
    ScanPage.bulkWrite = origBulkWrite
    await Promise.all([ScanJob.deleteMany({}), ScanPage.deleteMany({}), CandidateRecord.deleteMany({})])
    await mongoose.disconnect()
    await server.close()
  }
})
