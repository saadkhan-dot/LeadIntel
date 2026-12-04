import test from 'node:test'
import assert from 'node:assert/strict'
import { isPageUrl, isIrrelevantSystemUrl } from '../src/discovery/url.js'
import { isValidPersonName, isValidDesignation } from '../src/extraction/normalization.js'
import { extractCandidates } from '../src/extraction/candidateExtractor.js'

test('URL filtering excludes MediaWiki namespaces and edit/diff URLs while preserving profile URLs', () => {
  const blockedUrls = [
    'https://forbesbio.info/Special:Tags',
    'https://forbesbio.info/Special:TrackingCategories',
    'https://forbesbio.info/MediaWiki:Expansion-depth-exceeded-category',
    'https://forbesbio.info/Category:People',
    'https://forbesbio.info/Template:Infobox_person',
    'https://forbesbio.info/Help:Editing',
    'https://forbesbio.info/File:Logo.png',
    'https://forbesbio.info/Talk:Main_Page',
    'https://forbesbio.info/index.php?title=User:Kuru&action=edit&redlink=1',
    'https://forbesbio.info/index.php?title=Sample&diff=123&oldid=120',
  ]
  for (const url of blockedUrls) {
    assert.equal(isIrrelevantSystemUrl(url), true, `Expected system URL blocked: ${url}`)
    assert.equal(isPageUrl(url), false, `Expected isPageUrl=false for: ${url}`)
  }

  const allowedUrls = [
    'https://pitchbaseglobal.in/founders',
    'https://example.com/team/jane-doe',
    'https://example.com/leadership/arjun-mehta',
    'https://example.com/about-us',
    'https://example.com/portfolio/founder-story',
  ]
  for (const url of allowedUrls) {
    assert.equal(isIrrelevantSystemUrl(url), false, `Expected allowed URL: ${url}`)
    assert.equal(isPageUrl(url), true, `Expected isPageUrl=true for: ${url}`)
  }
})

test('Negative examples: MediaWiki tags, tracking categories, and infobox labels never pass as person names or leads', () => {
  const negativeNames = [
    'Visual edit',
    'WikiEditor',
    'content model change',
    'Content model change',
    'expansion-depth-exceeded-category',
    'Expansion-depth-exceeded-category',
    'node-count-exceeded-category',
    'Node-count-exceeded-category',
    'unstrip-depth-category',
    'Unstrip-depth-category',
    'nonnumeric-formatnum',
    'Born',
    'Nationality',
    'Population',
    'Qualcuno ha reagito al tuo Wikipoint.',
  ]
  for (const name of negativeNames) {
    assert.equal(isValidPersonName(name), false, `Expected invalid person name: ${name}`)
  }
  assert.equal(isValidDesignation('Yes', 'Visual edit'), false)
  assert.equal(isValidDesignation('The page exceeds the maximum expansion depth.', 'expansion-depth-exceeded-category'), false)

  // Special:Tags HTML fixture
  const tagsHtml = `
    <html><body class="ns--1 mw-specialpage">
      <div id="mw-content-text">
        <table class="wikitable mw-tags-list">
          <thead><tr><th>Tag name</th><th>Active</th><th>Appearance</th></tr></thead>
          <tbody>
            <tr><td><a href="/My_wiki:VisualEditor">Visual edit</a></td><td>Yes</td><td>VisualEditor</td></tr>
            <tr><td><a href="/Extension:WikiEditor">WikiEditor</a></td><td>Yes</td><td>WikiEditor</td></tr>
            <tr><td><a href="/Help:ChangeContentModel">content model change</a></td><td>Yes</td><td>Changed content model</td></tr>
          </tbody>
        </table>
      </div>
    </body></html>
  `
  const tagsRes = extractCandidates(tagsHtml, { sourceUrl: 'https://forbesbio.info/Special:Tags', extractedAt: new Date() })
  assert.equal(tagsRes.candidates.filter(c => c.candidateType === 'person').length, 0)

  // Special:TrackingCategories HTML fixture (even if URL is generic)
  const trackingHtml = `
    <html><body class="mediawiki">
      <div id="mw-content-text">
        <table class="wikitable mw-trackingcategories">
          <tbody>
            <tr><td><a href="/MediaWiki:Expansion-depth-exceeded-category">expansion-depth-exceeded-category</a></td><td>The page exceeds the maximum expansion depth.</td></tr>
            <tr><td><a href="/MediaWiki:Node-count-exceeded-category">node-count-exceeded-category</a></td><td>The page exceeds the maximum node count.</td></tr>
            <tr><td><a href="/MediaWiki:Unstrip-depth-category">unstrip-depth-category</a></td><td>The page exceeds the unstrip depth.</td></tr>
          </tbody>
        </table>
      </div>
    </body></html>
  `
  const trackingRes = extractCandidates(trackingHtml, { sourceUrl: 'https://forbesbio.info/TrackingCategories', extractedAt: new Date() })
  assert.equal(trackingRes.candidates.filter(c => c.candidateType === 'person').length, 0)

  // Wikipedia/MediaWiki Infobox table fixture
  const infoboxHtml = `
    <html><body>
      <div id="mw-content-text">
        <table class="infobox">
          <tbody>
            <tr><th>Born</th><td>14 April 1891</td></tr>
            <tr><th>Nationality</th><td>Indian</td></tr>
            <tr><th>Area</th><td>3,287,263 km²</td></tr>
            <tr><th>Capital</th><td>New Delhi</td></tr>
          </tbody>
        </table>
      </div>
    </body></html>
  `
  const infoboxRes = extractCandidates(infoboxHtml, { sourceUrl: 'https://knowlepedia.org/wiki/Sample', extractedAt: new Date() })
  assert.equal(infoboxRes.candidates.filter(c => c.candidateType === 'person').length, 0)
})

test('Positive examples: genuine founder, CEO, director, and business owner profiles are extracted accurately', () => {
  // 1. Founder biography without email
  const founderHtml = `
    <html>
      <head><title>Rohan Kapoor - PitchBase Global</title></head>
      <body>
        <h1>Rohan Kapoor</h1>
        <p class="role">Founder &amp; Managing Partner</p>
        <div class="biography">Rohan Kapoor founded PitchBase Global in 2021 to help early-stage startups scale across India and Southeast Asia.</div>
      </body>
    </html>
  `
  const founderRes = extractCandidates(founderHtml, { sourceUrl: 'https://pitchbaseglobal.in/founders/rohan-kapoor', extractedAt: new Date() })
  const founder = founderRes.candidates.find(c => c.candidateType === 'person')
  assert.ok(founder, 'Founder profile without email must be discovered')
  assert.equal(founder.fields.full_name, 'Rohan Kapoor')
  assert.equal(founder.fields.designation, 'Founder & Managing Partner')
  assert.equal(founder.fields.email, null)
  assert.ok(founder.confidenceScore >= 3)

  // 2. CEO professional profile with public contact details
  const ceoHtml = `
    <html>
      <head><title>Elena Rostova | Acme Robotics</title><meta property="og:site_name" content="Acme Robotics" /></head>
      <body>
        <h1>Elena Rostova</h1>
        <p class="job-title">Chief Executive Officer</p>
        <div class="bio">Elena Rostova leads product strategy and operations at Acme Robotics.</div>
        <a href="mailto:elena@acmerobotics.example">elena@acmerobotics.example</a>
        <a href="https://www.linkedin.com/in/elena-rostova">LinkedIn</a>
      </body>
    </html>
  `
  const ceoRes = extractCandidates(ceoHtml, { sourceUrl: 'https://acmerobotics.example/leadership/elena-rostova', extractedAt: new Date() })
  const ceo = ceoRes.candidates.find(c => c.candidateType === 'person')
  assert.ok(ceo, 'CEO profile with contact details must be discovered')
  assert.equal(ceo.fields.full_name, 'Elena Rostova')
  assert.equal(ceo.fields.designation, 'Chief Executive Officer')
  assert.equal(ceo.fields.email, 'elena@acmerobotics.example')
  assert.equal(ceo.fields.linkedin_url, 'https://linkedin.com/in/elena-rostova')
  assert.ok(ceo.confidenceScore >= 6)

  // 3. Company Director & Business Owner directory cards (unusual URL structure, no email on one)
  const dirHtml = `
    <html><body>
      <div class="team-grid">
        <div class="team-card">
          <h3>Meera Nair</h3>
          <span class="role">Company Director</span>
          <a href="/p/meera-nair">View Profile</a>
        </div>
        <div class="team-card">
          <h3>Vikram Sethi</h3>
          <span class="role">Business Owner</span>
          <a href="tel:+919876543210">+91 98765 43210</a>
        </div>
      </div>
    </body></html>
  `
  const dirRes = extractCandidates(dirHtml, { sourceUrl: 'https://example.org/who-is-who', extractedAt: new Date() })
  const people = dirRes.candidates.filter(c => c.candidateType === 'person')
  assert.equal(people.length, 2)
  assert.ok(people.some(p => p.fields.full_name === 'Meera Nair' && p.fields.designation === 'Company Director'))
  assert.ok(people.some(p => p.fields.full_name === 'Vikram Sethi' && p.fields.designation === 'Business Owner'))
})
