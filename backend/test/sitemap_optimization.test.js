import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { discoverSitemaps, getSitemapSourcePriority } from '../src/discovery/sitemaps.js'
import { CrawlCancelledError } from '../src/discovery/fetch.js'

async function startSitemapServer(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

test('1 & 2. Child sitemap prioritization ranks person/founder/team/leadership ahead of post/category sitemaps', async () => {
  assert.ok(getSitemapSourcePriority('https://ex.test/ieos_person-sitemap.xml') > getSitemapSourcePriority('https://ex.test/about-sitemap.xml'))
  assert.ok(getSitemapSourcePriority('https://ex.test/about-sitemap.xml') > getSitemapSourcePriority('https://ex.test/page-sitemap.xml'))
  assert.ok(getSitemapSourcePriority('https://ex.test/page-sitemap.xml') > getSitemapSourcePriority('https://ex.test/post-sitemap.xml'))
  assert.ok(getSitemapSourcePriority('https://ex.test/founders-sitemap.xml') > getSitemapSourcePriority('https://ex.test/category-sitemap.xml'))

  const fetchOrder = []
  const server = await startSitemapServer((req, res) => {
    fetchOrder.push(req.url)
    if (req.url === '/sitemap_index.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><sitemapindex>
        <sitemap><loc>http://${req.headers.host}/post-sitemap.xml</loc></sitemap>
        <sitemap><loc>http://${req.headers.host}/category-sitemap.xml</loc></sitemap>
        <sitemap><loc>http://${req.headers.host}/about-sitemap.xml</loc></sitemap>
        <sitemap><loc>http://${req.headers.host}/ieos_person-sitemap.xml</loc></sitemap>
      </sitemapindex>`)
    }
    if (req.url === '/ieos_person-sitemap.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset><url><loc>http://${req.headers.host}/p/jane-doe</loc></url></urlset>`)
    }
    if (req.url === '/about-sitemap.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset><url><loc>http://${req.headers.host}/about</loc></url></urlset>`)
    }
    res.writeHead(200, { 'content-type': 'application/xml' })
    res.end(`<?xml version="1.0"?><urlset><url><loc>http://${req.headers.host}/blog/1</loc></url></urlset>`)
  })

  try {
    const res = await discoverSitemaps(server.baseUrl, {
      sitemapUrls: [`${server.baseUrl}/sitemap_index.xml`],
      allowLocalFixtures: true,
      signal: new AbortController().signal,
    })
    const personIdx = fetchOrder.indexOf('/ieos_person-sitemap.xml')
    const aboutIdx = fetchOrder.indexOf('/about-sitemap.xml')
    const postIdx = fetchOrder.indexOf('/post-sitemap.xml')
    assert.ok(personIdx > -1 && aboutIdx > -1 && postIdx > -1)
    assert.ok(personIdx < aboutIdx && aboutIdx < postIdx, `Expected person < about < post, got ${JSON.stringify(fetchOrder)}`)
    assert.ok(res.pages.some(p => p.url.endsWith('/p/jane-doe')))
  } finally {
    await server.close()
  }
})

test('3 & 4. Discovery stops immediately once maxQueuedUrls is reached without fetching remaining child sitemaps', async () => {
  const fetched = []
  const server = await startSitemapServer((req, res) => {
    fetched.push(req.url)
    if (req.url === '/sitemap_index.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><sitemapindex>
        <sitemap><loc>http://${req.headers.host}/post-sitemap1.xml</loc></sitemap>
        <sitemap><loc>http://${req.headers.host}/post-sitemap2.xml</loc></sitemap>
        <sitemap><loc>http://${req.headers.host}/post-sitemap3.xml</loc></sitemap>
        <sitemap><loc>http://${req.headers.host}/founders-sitemap.xml</loc></sitemap>
      </sitemapindex>`)
    }
    if (req.url === '/founders-sitemap.xml') {
      const urls = Array.from({ length: 13 }, (_, i) => `<url><loc>http://${req.headers.host}/p/f-${i}</loc></url>`).join('')
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset>${urls}</urlset>`)
    }
    if (req.url === '/post-sitemap1.xml') {
      const urls = Array.from({ length: 100 }, (_, i) => `<url><loc>http://${req.headers.host}/post-${i}</loc></url>`).join('')
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset>${urls}</urlset>`)
    }
    res.writeHead(200, { 'content-type': 'application/xml' })
    res.end(`<?xml version="1.0"?><urlset><url><loc>http://${req.headers.host}/extra</loc></url></urlset>`)
  })

  try {
    const res = await discoverSitemaps(server.baseUrl, {
      sitemapUrls: [`${server.baseUrl}/sitemap_index.xml`],
      allowLocalFixtures: true,
      signal: new AbortController().signal,
      limits: { maxQueuedUrls: 50 },
    })
    assert.equal(res.pages.length, 50)
    assert.equal(res.pages.filter(p => p.url.includes('/p/f-')).length, 13, 'All 13 founder URLs captured before post-sitemap1 truncated')
    assert.equal(fetched.includes('/post-sitemap2.xml'), false, 'Should not fetch post-sitemap2 after limit reached')
    assert.equal(fetched.includes('/post-sitemap3.xml'), false, 'Should not fetch post-sitemap3 after limit reached')
  } finally {
    await server.close()
  }
})

test('5. Redirected sitemap aliases are deduplicated and not parsed twice', async () => {
  const logs = []
  let indexFetches = 0
  let childFetches = 0
  const server = await startSitemapServer((req, res) => {
    if (req.url === '/sitemap.xml') {
      res.writeHead(301, { location: '/sitemap_index.xml' })
      return res.end()
    }
    if (req.url === '/sitemap_index.xml') {
      indexFetches++
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><sitemapindex><sitemap><loc>http://${req.headers.host}/team-sitemap.xml</loc></sitemap></sitemapindex>`)
    }
    if (req.url === '/team-sitemap.xml') {
      childFetches++
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset><url><loc>http://${req.headers.host}/team/alex</loc></url></urlset>`)
    }
    res.writeHead(404)
    res.end()
  })

  try {
    const res = await discoverSitemaps(server.baseUrl, {
      sitemapUrls: [`${server.baseUrl}/sitemap_index.xml`],
      allowLocalFixtures: true,
      signal: new AbortController().signal,
      log: async msg => logs.push(msg),
    })
    assert.equal(indexFetches, 2) // 1 direct + 1 HTTP 301 target before response.url check cancels body parse
    assert.equal(childFetches, 1)
    assert.ok(logs.some(m => m.includes('skipping duplicate')), 'Should log skipped duplicate redirect')
    assert.equal(res.pages.length, 1)
  } finally {
    await server.close()
  }
})

test('6 & 8. Recursive sitemap index respects maxQueuedUrls, deduplicates URLs, and tracks sourceUrl', async () => {
  const fetched = []
  const server = await startSitemapServer((req, res) => {
    fetched.push(req.url)
    if (req.url === '/sitemap_index.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><sitemapindex><sitemap><loc>http://${req.headers.host}/nested-index.xml</loc></sitemap><sitemap><loc>http://${req.headers.host}/post-tail.xml</loc></sitemap></sitemapindex>`)
    }
    if (req.url === '/nested-index.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><sitemapindex><sitemap><loc>http://${req.headers.host}/people-child.xml</loc></sitemap></sitemapindex>`)
    }
    if (req.url === '/people-child.xml') {
      const urls = Array.from({ length: 15 }, (_, i) => `<url><loc>http://${req.headers.host}/people/p-${i % 10}</loc></url>`).join('')
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset>${urls}</urlset>`)
    }
    if (req.url === '/post-tail.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(`<?xml version="1.0"?><urlset><url><loc>http://${req.headers.host}/blog/tail</loc></url></urlset>`)
    }
    res.writeHead(404)
    res.end()
  })

  try {
    const res = await discoverSitemaps(server.baseUrl, {
      sitemapUrls: [`${server.baseUrl}/sitemap_index.xml`],
      allowLocalFixtures: true,
      signal: new AbortController().signal,
      limits: { maxQueuedUrls: 10 },
    })
    assert.equal(res.pages.length, 10)
    assert.ok(res.pages.every(p => p.sourceUrl.endsWith('/people-child.xml')))
    assert.equal(fetched.includes('/post-tail.xml'), false, 'Should stop before /post-tail.xml once nested people-child fills limit')
  } finally {
    await server.close()
  }
})

test('7. Cancellation during sitemap discovery aborts immediately', async () => {
  const server = await startSitemapServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/xml' })
    res.end(`<?xml version="1.0"?><urlset><url><loc>http://${req.headers.host}/a</loc></url></urlset>`)
  })

  try {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () => discoverSitemaps(server.baseUrl, { allowLocalFixtures: true, signal: controller.signal }),
      err => err instanceof CrawlCancelledError
    )
  } finally {
    await server.close()
  }
})
