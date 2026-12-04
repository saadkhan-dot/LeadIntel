import test from 'node:test'
import assert from 'node:assert/strict'
import mongoose from 'mongoose'
import { spawn } from 'node:child_process'
import net from 'node:net'
import {
  ScanJob,
  ScanPage,
  CandidateRecord,
  Lead,
  PersonProfile,
  CompanyProfile,
} from '../src/models/index.js'
import {
  isValidLinkedInUrl,
  getCandidateVerificationDetails,
  isCandidateVerified,
  getCandidateClassification,
} from '../src/services/contactExtraction.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

const mockProvenance = (fieldName, value, sourceUrl = 'https://example.test/team') => ({
  fieldName,
  value,
  evidence: String(value),
  sourceUrl,
  method: 'pattern_match',
  extractedAt: new Date(),
  ruleVersion: 'deterministic-1',
})

const freePort = () => new Promise((resolve, reject) => {
  const socket = net.createServer()
  socket.once('error', reject)
  socket.listen(0, '127.0.0.1', () => {
    const port = socket.address().port
    socket.close(() => resolve(port))
  })
})

const TEST_DB_URI = 'mongodb://127.0.0.1:27017/leadintel_verification_filters_test'

test('Verification details and LinkedIn URL validation cover all contact combinations', () => {
  // 12. LinkedIn URL validation
  assert.equal(isValidLinkedInUrl('https://www.linkedin.com/in/jane-doe'), true)
  assert.equal(isValidLinkedInUrl('https://linkedin.com/company/acme-corp'), true)
  assert.equal(isValidLinkedInUrl('http://uk.linkedin.com/pub/john-smith/1/2/3'), true)
  assert.equal(isValidLinkedInUrl('https://www.linkedin.com/'), false)
  assert.equal(isValidLinkedInUrl('https://example.com/in/jane-doe'), false)
  assert.equal(isValidLinkedInUrl('not-a-linkedin-url'), false)
  assert.equal(isValidLinkedInUrl(''), false)
  assert.equal(isValidLinkedInUrl(null), false)

  // 1. Email-only
  const emailOnly = {
    fields: { full_name: 'Alice Email', email: 'alice@example.com' },
    provenance: [mockProvenance('email', 'alice@example.com')],
  }
  const emailDetails = getCandidateVerificationDetails(emailOnly)
  assert.equal(emailDetails.hasVerifiedEmail, true)
  assert.equal(emailDetails.hasVerifiedPhone, false)
  assert.equal(emailDetails.linkedinFound, false)
  assert.equal(emailDetails.linkedinValid, false)
  assert.equal(emailDetails.contactVerified, true)
  assert.equal(emailDetails.identityVerified, false)
  assert.match(emailDetails.verificationReason, /Email format valid with source page evidence/i)
  assert.equal(isCandidateVerified(emailOnly), true)
  assert.equal(getCandidateClassification(emailOnly), 'verified')

  // 2. Phone-only
  const phoneOnly = {
    fields: { full_name: 'Bob Phone', phone: '+14155550101' },
    provenance: [mockProvenance('phone', '+14155550101')],
  }
  const phoneDetails = getCandidateVerificationDetails(phoneOnly)
  assert.equal(phoneDetails.hasVerifiedEmail, false)
  assert.equal(phoneDetails.hasVerifiedPhone, true)
  assert.equal(phoneDetails.contactVerified, true)
  assert.match(phoneDetails.verificationReason, /Phone format valid with source page evidence/i)
  assert.equal(isCandidateVerified(phoneOnly), true)

  // 3. LinkedIn-only (valid LinkedIn URL does NOT claim identity or contact verified)
  const linkedInOnly = {
    fields: { full_name: 'Carol LinkedIn', linkedin_url: 'https://www.linkedin.com/in/carol-li' },
    provenance: [mockProvenance('linkedin_url', 'https://www.linkedin.com/in/carol-li')],
  }
  const liDetails = getCandidateVerificationDetails(linkedInOnly)
  assert.equal(liDetails.linkedinFound, true)
  assert.equal(liDetails.linkedinValid, true)
  assert.equal(liDetails.contactVerified, false)
  assert.equal(liDetails.identityVerified, false)
  assert.match(liDetails.verificationReason, /LinkedIn URL found and format valid/i)
  assert.match(liDetails.verificationReason, /not independently verified/i)
  assert.equal(isCandidateVerified(linkedInOnly), false)
  assert.equal(getCandidateClassification(linkedInOnly), 'unverified')

  // Invalid LinkedIn URL only
  const invalidLiOnly = {
    fields: { full_name: 'Bad LinkedIn', linkedin_url: 'https://example.com/in/bad' },
    provenance: [],
  }
  const badLiDetails = getCandidateVerificationDetails(invalidLiOnly)
  assert.equal(badLiDetails.linkedinFound, true)
  assert.equal(badLiDetails.linkedinValid, false)
  assert.equal(badLiDetails.contactVerified, false)
  assert.match(badLiDetails.verificationReason, /invalid/i)

  // 4. Email + LinkedIn
  const emailAndLi = {
    fields: {
      full_name: 'Dan EmailLi',
      email: 'dan@example.com',
      linkedin_url: 'https://www.linkedin.com/in/dan-li',
    },
    provenance: [mockProvenance('email', 'dan@example.com')],
  }
  const emailLiDetails = getCandidateVerificationDetails(emailAndLi)
  assert.equal(emailLiDetails.hasVerifiedEmail, true)
  assert.equal(emailLiDetails.linkedinValid, true)
  assert.equal(emailLiDetails.contactVerified, true)
  assert.match(emailLiDetails.verificationReason, /LinkedIn profile link also available/i)

  // 5. Phone + LinkedIn
  const phoneAndLi = {
    fields: {
      full_name: 'Eve PhoneLi',
      phone: '+14155550102',
      linkedin_url: 'https://www.linkedin.com/in/eve-li',
    },
    provenance: [mockProvenance('phone', '+14155550102')],
  }
  const phoneLiDetails = getCandidateVerificationDetails(phoneAndLi)
  assert.equal(phoneLiDetails.hasVerifiedPhone, true)
  assert.equal(phoneLiDetails.linkedinValid, true)
  assert.equal(phoneLiDetails.contactVerified, true)
  assert.match(phoneLiDetails.verificationReason, /Phone format valid with source page evidence/i)
  assert.match(phoneLiDetails.verificationReason, /LinkedIn profile link also available/i)

  // 6. Email + Phone + LinkedIn
  const allThree = {
    fields: {
      full_name: 'Frank All',
      email: 'frank@example.com',
      phone: '+14155550103',
      linkedin_url: 'https://www.linkedin.com/in/frank-all',
    },
    provenance: [
      mockProvenance('email', 'frank@example.com'),
      mockProvenance('phone', '+14155550103'),
    ],
  }
  const allThreeDetails = getCandidateVerificationDetails(allThree)
  assert.equal(allThreeDetails.hasVerifiedEmail, true)
  assert.equal(allThreeDetails.hasVerifiedPhone, true)
  assert.equal(allThreeDetails.linkedinValid, true)
  assert.equal(allThreeDetails.contactVerified, true)
  assert.match(allThreeDetails.verificationReason, /Email and phone formats valid with source page evidence/i)

  // 7. No contact info
  const noContact = {
    fields: { full_name: 'Grace None' },
    provenance: [],
  }
  const noContactDetails = getCandidateVerificationDetails(noContact)
  assert.equal(noContactDetails.linkedinFound, false)
  assert.equal(noContactDetails.linkedinValid, false)
  assert.equal(noContactDetails.contactVerified, false)
  assert.match(noContactDetails.verificationReason, /No email, phone, or valid LinkedIn URL found/i)

  // 13. Existing verification behaviour preserved (failed extraction & missing provenance)
  const failedCandidate = {
    extractionStatus: 'failed',
    fields: { full_name: 'Failed Lead', email: 'fail@example.com', linkedin_url: 'https://www.linkedin.com/in/fail' },
    provenance: [mockProvenance('email', 'fail@example.com')],
  }
  assert.equal(isCandidateVerified(failedCandidate), false)
  assert.equal(getCandidateClassification(failedCandidate), 'unverified')

  const missingProvenance = {
    fields: { full_name: 'No Evidence', email: 'noev@example.com' },
    provenance: [],
  }
  const missingEvDetails = getCandidateVerificationDetails(missingProvenance)
  assert.equal(missingEvDetails.contactVerified, false)
  assert.match(missingEvDetails.verificationReason, /missing source page evidence/i)
})

test('API endpoints support verification details, OR/AND contact filters, CSV export, and duplicate-safe CRM promotion', async (t) => {
  const apiPort = await freePort()
  let apiServer
  let serverLogs = ''

  t.after(async () => {
    if (apiServer && !apiServer.killed) {
      apiServer.kill('SIGTERM')
      await wait(250)
    }
    if (mongoose.connection.readyState === 1) {
      await Promise.all([
        ScanJob.deleteMany({}),
        ScanPage.deleteMany({}),
        CandidateRecord.deleteMany({}),
        Lead.deleteMany({}),
        PersonProfile.deleteMany({}),
        CompanyProfile.deleteMany({}),
      ])
      await mongoose.disconnect()
    }
  })

  await mongoose.connect(TEST_DB_URI)
  await Promise.all([
    ScanJob.deleteMany({}),
    ScanPage.deleteMany({}),
    CandidateRecord.deleteMany({}),
    Lead.deleteMany({}),
    PersonProfile.deleteMany({}),
    CompanyProfile.deleteMany({}),
  ])

  const apiEnv = {
    ...process.env,
    NODE_ENV: 'test',
    MONGODB_URI: TEST_DB_URI,
    PORT: String(apiPort),
    HOST: '127.0.0.1',
    CLIENT_ORIGIN: 'http://localhost:5173',
  }

  apiServer = spawn('node', ['src/server.js'], { cwd: process.cwd(), env: apiEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  apiServer.stdout.on('data', chunk => { serverLogs += chunk.toString() })
  apiServer.stderr.on('data', chunk => { serverLogs += chunk.toString() })
  const base = `http://127.0.0.1:${apiPort}/api`

  let healthy = false
  for (let i = 0; i < 60; i++) {
    await wait(100)
    try {
      const res = await fetch(`${base}/health`)
      const data = await res.json()
      if (data.dbConnected) {
        healthy = true
        break
      }
    } catch {
      // Wait for server startup
    }
  }
  assert.equal(healthy, true, `API server should start and connect to MongoDB. Logs:\n${serverLogs}`)

  const scan = await ScanJob.create({
    targetUrl: 'https://example.test',
    domain: 'example.test',
    status: 'completed',
    stage: 'completed',
  })

  const page = await ScanPage.create({
    scanId: scan._id,
    url: 'https://example.test/team/carol',
    normalizedUrl: 'https://example.test/team/carol',
    source: 'seed',
    status: 'fetched',
  })

  const linkedInCandidate = await CandidateRecord.create({
    scanJobId: scan._id,
    pageId: page._id,
    candidateKey: 'person:https://www.linkedin.com/in/carol-li',
    candidateType: 'person',
    sourceUrl: 'https://example.test/team/carol',
    extractionStatus: 'completed',
    extractedAt: new Date(),
    parserVersion: 'test-1',
    fields: {
      full_name: 'Carol LinkedIn',
      designation: 'Founder',
      company: 'Example Co',
      linkedin_url: 'https://www.linkedin.com/in/carol-li',
    },
    provenance: [mockProvenance('linkedin_url', 'https://www.linkedin.com/in/carol-li')],
  })

  // Check /api/scans/:id/profiles exposes verification details
  const profilesRes = await fetch(`${base}/scans/${scan._id}/profiles`)
  assert.equal(profilesRes.status, 200)
  const profilesData = await profilesRes.json()
  assert.equal(profilesData.items.length, 1)
  const prof = profilesData.items[0]
  assert.equal(prof.linkedinFound, true)
  assert.equal(prof.linkedinValid, true)
  assert.equal(prof.isVerified, false)
  assert.equal(prof.identityVerified, false)
  assert.match(prof.verificationReason, /LinkedIn URL found and format valid/i)

  // Seed Leads covering all contact combinations for OR / AND / Reset filter tests
  await Lead.insertMany([
    { name: 'Email Only', entityType: 'person', status: 'new', email: 'email@example.test', company: 'Alpha' },
    { name: 'Phone Only', entityType: 'person', status: 'new', phone: '+14155550111', company: 'Alpha' },
    { name: 'Email And LinkedIn', entityType: 'person', status: 'qualified', email: 'el@example.test', linkedinUrl: 'https://www.linkedin.com/in/el', company: 'Beta' },
    { name: 'Phone And LinkedIn', entityType: 'person', status: 'new', phone: '+14155550112', linkedinUrl: 'https://www.linkedin.com/in/pl', company: 'Beta' },
    { name: 'All Three', entityType: 'person', status: 'qualified', email: 'all@example.test', phone: '+14155550113', linkedinUrl: 'https://www.linkedin.com/in/all', company: 'Gamma' },
    { name: 'No Contact', entityType: 'person', status: 'new', company: 'Gamma' },
  ])

  // 11. CRM promotion & duplicate prevention
  const promoteRes1 = await fetch(`${base}/scans/${scan._id}/promote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ candidateIds: [linkedInCandidate._id] }),
  })
  assert.equal(promoteRes1.status, 200)
  const promoteData1 = await promoteRes1.json()
  assert.equal(promoteData1.promoted, 1)

  const promoteRes2 = await fetch(`${base}/scans/${scan._id}/promote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ candidateIds: [linkedInCandidate._id] }),
  })
  assert.equal(promoteRes2.status, 200)
  const promoteData2 = await promoteRes2.json()
  assert.equal(promoteData2.alreadyPromoted, 1)

  const carolLeads = await Lead.find({ name: 'Carol LinkedIn' }).lean()
  assert.equal(carolLeads.length, 1, 'Re-promoting candidate must not create duplicate CRM lead')
  assert.match(carolLeads[0].linkedinUrl, /linkedin\.com\/in\/carol-li/i)

  // 9. OR mode (default and explicit contactMatch=or)
  const orRes = await fetch(`${base}/leads?hasEmail=true&hasLinkedIn=true&contactMatch=or&paginated=true&limit=50`)
  const orData = await orRes.json()
  const orNames = orData.items.map(i => i.name).sort()
  assert.deepEqual(orNames, [
    'All Three',
    'Carol LinkedIn',
    'Email And LinkedIn',
    'Email Only',
    'Phone And LinkedIn',
  ])

  // 8. AND mode (contactMatch=and)
  const andRes = await fetch(`${base}/leads?hasEmail=true&hasLinkedIn=true&contactMatch=and&paginated=true&limit=50`)
  const andData = await andRes.json()
  const andNames = andData.items.map(i => i.name).sort()
  assert.deepEqual(andNames, ['All Three', 'Email And LinkedIn'])

  const allThreeAndRes = await fetch(`${base}/leads?hasEmail=true&hasPhone=true&hasLinkedIn=true&contactMatch=and&paginated=true&limit=50`)
  const allThreeAndData = await allThreeAndRes.json()
  assert.deepEqual(allThreeAndData.items.map(i => i.name), ['All Three'])

  // OR mode combined with search (AND between search and contact OR group)
  const searchOrRes = await fetch(`${base}/leads?hasEmail=true&hasLinkedIn=true&contactMatch=or&q=Beta&paginated=true&limit=50`)
  const searchOrData = await searchOrRes.json()
  assert.deepEqual(searchOrData.items.map(i => i.name).sort(), ['Email And LinkedIn', 'Phone And LinkedIn'])

  // CSV export respects AND mode
  const csvRes = await fetch(`${base}/leads/export?hasEmail=true&hasLinkedIn=true&contactMatch=and`)
  assert.equal(csvRes.status, 200)
  const csvText = await csvRes.text()
  assert.match(csvText, /All Three/)
  assert.match(csvText, /Email And LinkedIn/)
  assert.doesNotMatch(csvText, /Email Only/)
  assert.doesNotMatch(csvText, /Carol LinkedIn/)

  // 10. Reset / no contact filters returns all leads
  const resetRes = await fetch(`${base}/leads?paginated=true&limit=50`)
  const resetData = await resetRes.json()
  assert.equal(resetData.total, 7)
})
