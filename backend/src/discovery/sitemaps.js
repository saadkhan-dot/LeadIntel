import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { normalizeUrl } from './url.js'
import { CrawlCancelledError, ResponseLimitError, safeFetch } from './fetch.js'

const PRIORITY_SITEMAP_PATH = /\b(team|about|people|leadership|management|staff|contact|executives|board|faculty|attorneys|employees|directory|our-team|about-us|author|bio|profile|profiles|member|members|speaker|speakers|founder|founders|portfolio)\b/i
const HIGHEST_SITEMAP_PATTERN = /(?:^|[^a-z])(person|people|founder|founders|profile|profiles|team|leadership|director|staff)(?:[^a-z]|$)/i
const HIGH_SITEMAP_PATTERN = /(?:^|[^a-z])(about|contact|portfolio|company)(?:[^a-z]|$)/i
const LOWER_SITEMAP_PATTERN = /(?:^|[^a-z])(posts?|archives?|categor(?:y|ies)|tags?|news|articles?|templates?)(?:[^a-z]|$)/i

export function getSitemapSourcePriority(url) {
  let pathname = ''
  try { pathname = new URL(url).pathname.toLowerCase() } catch { pathname = String(url || '').toLowerCase() }
  if (LOWER_SITEMAP_PATTERN.test(pathname) && !HIGHEST_SITEMAP_PATTERN.test(pathname)) return 0
  if (HIGHEST_SITEMAP_PATTERN.test(pathname)) return 3
  if (HIGH_SITEMAP_PATTERN.test(pathname)) return 2
  return 1
}

const xmlParser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, trimValues: true })
const asArray = value => value == null ? [] : Array.isArray(value) ? value : [value]

export function parseSitemapXml(xml, baseUrl, { maxEntries = 20000, maxIndexChildren = 100 } = {}) {
  if (XMLValidator.validate(xml) !== true) throw new Error('Malformed sitemap XML')
  let parsed
  try { parsed = xmlParser.parse(xml) } catch { throw new Error('Malformed sitemap XML') }
  if (parsed.sitemapindex) {
    const entries = asArray(parsed.sitemapindex.sitemap)
    return { kind: 'index', urls: entries.slice(0, maxIndexChildren).map(x => normalizeUrl(x?.loc, baseUrl)).filter(Boolean), truncated: entries.length > maxIndexChildren, entryCount: entries.length }
  }
  if (parsed.urlset) {
    const entries = asArray(parsed.urlset.url)
    return { kind: 'urlset', urls: entries.slice(0, maxEntries).map(x => normalizeUrl(x?.loc, baseUrl)).filter(Boolean), truncated: entries.length > maxEntries, entryCount: entries.length }
  }
  throw new Error('XML is not a sitemap index or URL set')
}

export async function discoverSitemaps(siteUrl, { signal, timeoutMs, log = async () => {}, sitemapUrls = [], beforeRequest = async () => {}, allowLocalFixtures = false, limits = {} } = {}) {
  const sourceLimit = limits.sitemapSources ?? 30
  const maxEntries = limits.sitemapEntries ?? 20000
  const maxIndexChildren = limits.sitemapIndexChildren ?? 100
  const maxXmlBytes = limits.maxSitemapBytes ?? 5_000_000
  const maxQueuedUrls = limits.maxQueuedUrls ?? 5000
  const origin = new URL(siteUrl).origin
  const attempted = new Set(), visited = new Set(), pages = new Map(), queue = []
  queue.push(...sitemapUrls.map(url => normalizeUrl(url, origin)))
  for (const path of ['/sitemap.xml', '/sitemap_index.xml']) queue.push(normalizeUrl(path, origin))
  let truncated = false, omittedSources = 0
  const truncationReasons = new Set()
  while (queue.length && visited.size < sourceLimit && pages.size < maxQueuedUrls) {
    if (signal?.aborted) throw new CrawlCancelledError()
    const sitemapUrl = queue.shift()
    if (!sitemapUrl || visited.has(sitemapUrl)) continue
    visited.add(sitemapUrl); attempted.add(sitemapUrl)
    try {
      await log(`Fetching sitemap ${sitemapUrl}`)
      await beforeRequest()
      if (signal?.aborted) throw new CrawlCancelledError()
      const response = await safeFetch(sitemapUrl, { signal, timeoutMs, maxXmlBytes, allowLocalFixtures, headers: { accept: 'application/xml,text/xml,*/*;q=0.2' } })
      const finalUrl = normalizeUrl(response.url || sitemapUrl, origin) || sitemapUrl
      if (finalUrl !== sitemapUrl && visited.has(finalUrl)) {
        await response.body?.cancel()
        await log(`Sitemap ${sitemapUrl} redirected to already processed ${finalUrl}; skipping duplicate`)
        continue
      }
      visited.add(finalUrl)
      if (!response.ok) { await log(`Sitemap returned HTTP ${response.status}: ${sitemapUrl}`); continue }
      const text = await response.text()
      if (signal?.aborted) throw new CrawlCancelledError()
      const result = parseSitemapXml(text, finalUrl, { maxEntries, maxIndexChildren })
      if (result.truncated) {
        truncated = true
        const reason = result.kind === 'index' ? 'sitemap-index-child-limit' : 'sitemap-entry-limit'
        truncationReasons.add(reason)
        await log(`Sitemap entry limit reached (${result.kind === 'index' ? maxIndexChildren : maxEntries}) at ${sitemapUrl}`)
      }
      if (result.kind === 'index') {
        await log(`Sitemap index contains ${result.entryCount} child sitemaps; processing up to ${maxIndexChildren}`)
        omittedSources += Math.max(0, result.entryCount - result.urls.length)
        for (const child of result.urls) {
          if (signal?.aborted) throw new CrawlCancelledError()
          if (!visited.has(child) && !queue.includes(child)) queue.push(child)
        }
        queue.sort((a, b) => getSitemapSourcePriority(b) - getSitemapSourcePriority(a))
      } else {
        const prioritizedUrls = [...result.urls].sort((a, b) => {
          const pa = PRIORITY_SITEMAP_PATH.test(a) ? 1 : 0
          const pb = PRIORITY_SITEMAP_PATH.test(b) ? 1 : 0
          return pb - pa
        })
        for (const url of prioritizedUrls) {
          if (signal?.aborted) throw new CrawlCancelledError()
          if (pages.has(url)) continue
          if (pages.size >= maxQueuedUrls) { truncated = true; truncationReasons.add('url-queue-limit'); await log(`Sitemap URL queue limit reached (${maxQueuedUrls}); additional page URLs were not retained.`); break }
          pages.set(url, { url, sourceUrl: finalUrl })
        }
      }
      await log(`Sitemap ${sitemapUrl} discovered ${result.kind === 'urlset' ? result.urls.length : 0} page URLs`)
      if (pages.size >= maxQueuedUrls) break
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof ResponseLimitError) { truncated = true; truncationReasons.add('sitemap-response-size-limit'); await log(`Sitemap response size limit reached (${maxXmlBytes} bytes): ${sitemapUrl}`) }
      else await log(`Sitemap skipped (${error.message}): ${sitemapUrl}`)
    }
  }
  if ((visited.size >= sourceLimit && queue.length) || omittedSources) { truncated = true; truncationReasons.add('sitemap-source-limit'); await log(`Sitemap source limit reached (${sourceLimit}); ${queue.length + omittedSources} child sitemap(s) remain unprocessed`) }
  return { pages: [...pages.values()], attempted: [...attempted], complete: !truncated, truncated, truncationReasons: [...truncationReasons], sourceLimit, remainingSources: queue.length + omittedSources }
}
