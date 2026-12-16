import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getPlatformProxy } from 'wrangler'
import { toIncident } from '../src/worker/domain/fingerprint'
import { runCollectors } from '../src/worker/collectors/collector-runner'
import type { Bindings } from '../src/worker/env'
import { IncidentRepository } from '../src/worker/repositories/incident.repository'
import { getProviderDetail, getSummary } from '../src/worker/services/incident.service'
import { sources } from '../src/worker/sources'
import { JPCERT_FEED_URL, jpcertSecurity } from '../src/worker/sources/jpcert'
import { KEV_LOOKBACK_DAYS, KEV_SUMMARY_LIMIT, normalizeKev } from '../src/worker/sources/cisa-kev'
import { npmSecurity } from '../src/worker/sources/npm'
import { composerSecurity } from '../src/worker/sources/composer'
import type { GithubAdvisory } from '../src/worker/sources/github-advisory'
import { fakeFetch, fixture, fixtureJson } from './helpers'

// wrangler のローカル D1 (インメモリ) に migration を当てて、収集〜API 集約まで通す
let proxy: Awaited<ReturnType<typeof getPlatformProxy<Bindings>>>
let env: Bindings

const now = new Date('2026-10-23T10:30:00Z')

const fetcher = fakeFetch({
  'https://status.supabase.com/api/v2/summary.json': 'supabase-summary.json',
  'https://status.supabase.com/api/v2/incidents.json': 'supabase-incidents.json',
  'https://status.railway.com/api/status': 'railway-status.json',
  'https://status.aws.amazon.com/rss/all.rss': 'aws-notices.xml',
  'https://azure.status.microsoft/en-us/status/feed/': 'azure-notices.xml',
  'https://www.sakura.ad.jp/rss/mainte.rdf': 'sakura-notices.xml',
  'https://www.netlifystatus.com/api/v2/summary.json': () =>
    Response.json({
      status: { indicator: 'none', description: 'All Systems Operational' },
      components: [],
    }),
  'https://www.netlifystatus.com/api/v2/incidents.json': () => Response.json({ incidents: [] }),
  'https://www.cloudflarestatus.com/api/v2/summary.json': 'statuspage-summary.json',
  'https://www.cloudflarestatus.com/api/v2/incidents.json': 'statuspage-incidents.json',
  'https://status.cloud.google.com/incidents.json': 'gcp-incidents.json',
  'https://status.openai.com/api/v2/summary.json': () =>
    Response.json({
      status: { indicator: 'none', description: 'All Systems Operational' },
      components: [],
      incidents: [],
    }),
  'https://status.openai.com/api/v2/incidents.json': () => Response.json({ incidents: [] }),
  'https://status.claude.com/api/v2/summary.json': 'statuspage-summary.json',
  'https://status.claude.com/api/v2/incidents.json': 'statuspage-incidents.json',
  'https://www.php.net/feed.atom': 'php-feed.atom',
  'https://nodejs.org/en/feed/vulnerability.xml': 'nodejs-vulnerability.xml',
  'https://api.github.com/repos/laravel/framework/security-advisories': 'laravel-advisories.json',
  'https://api.github.com/repos/redis/redis/security-advisories': 'redis-advisories.json',
  'https://api.github.com/advisories?type=reviewed&ecosystem=npm': 'npm-advisories.json',
  'https://api.github.com/advisories?type=reviewed&ecosystem=composer': 'composer-advisories.json',
  'https://api.github.com/advisories': 'github-advisories.json',
  'https://www.cisa.gov/': 'cisa-kev.json',
  'https://www.jpcert.or.jp/rss/jpcert.rdf': 'jpcert.rdf',
  'https://www.ipa.go.jp/security/alert-rss.rdf': 'ipa.rdf',
  'https://jvn.jp/rss/jvn.rdf': 'jvn.rdf',
  'https://www.postgresql.org/news.rss': 'postgresql.xml',
  // GitHub / Vercel の Statuspage は 503 を返す → 他へ波及しないこと
  'https://www.githubstatus.com': () => new Response('unavailable', { status: 503 }),
  'https://www.vercel-status.com': () => {
    throw new Error('network down')
  },
})

beforeAll(async () => {
  proxy = await getPlatformProxy<Bindings>({ persist: false })
  env = proxy.env
  const sql = readFileSync(join(import.meta.dirname, '../migrations/0001_initial.sql'), 'utf8')
  const statements = sql
    .replace(/--.*$/gm, '')
    .split(';')
    .map(s => s.trim())
    .filter(Boolean)
  await env.DB.batch(statements.map(s => env.DB.prepare(s)))
}, 60_000)

afterAll(async () => {
  await proxy?.dispose()
})

describe('collector runner + D1', () => {
  it('isolates failing sources and stores the rest', async () => {
    const result = await runCollectors(env, ['status', 'security'], { now, fetch: fetcher })
    const byId = Object.fromEntries(result.results.map(r => [r.sourceId, r]))

    expect(result.results).toHaveLength(sources.length)
    expect(byId['github-status']).toMatchObject({ ok: false })
    expect(byId['vercel-status']).toMatchObject({
      ok: false,
      error: 'status: network down; incidents: network down',
    })
    expect(byId['cloudflare-status']).toMatchObject({
      ok: true,
      incidents: 2,
      status: 'partial_outage',
    })
    expect(byId['google-cloud-status']).toMatchObject({
      ok: true,
      incidents: 2,
      status: 'partial_outage',
    })
    expect(byId['openai-status']).toMatchObject({ ok: true, incidents: 0, status: 'operational' })
    expect(byId['anthropic-status']).toMatchObject({
      ok: true,
      incidents: 2,
      status: 'partial_outage',
    })
    // Google Cloud と同じ JSON を共有し、Gemini 関連の Incident が無ければ正常
    expect(byId['google-gemini-status']).toMatchObject({
      ok: true,
      incidents: 0,
      status: 'operational',
    })
    expect(byId['railway-status']).toMatchObject({
      ok: true,
      incidents: 3,
      status: 'partial_outage',
    })
    expect(byId['supabase-status']).toMatchObject({ ok: true, incidents: 2, status: 'degraded' })
    expect(byId['aws-notices']).toMatchObject({ ok: true, incidents: 3, status: 'unverified' })
    expect(byId['azure-notices']).toMatchObject({ ok: true, incidents: 2, status: 'unverified' })
    expect(byId['sakura-notices']).toMatchObject({ ok: true, incidents: 3, status: 'unverified' })
    expect(byId['netlify-status']).toMatchObject({ ok: true, incidents: 0, status: 'operational' })
    expect(byId['php-security']).toMatchObject({ ok: true, incidents: 1 })
    // withdrawn も status=withdrawn として保存される (一覧には出ない)
    expect(byId['github-advisory']).toMatchObject({ ok: true, incidents: 2 })
    expect(byId['cisa-kev']).toMatchObject({ ok: true, incidents: 1 })
    expect(byId['jpcert-security']).toMatchObject({ ok: true, incidents: 3 })
    expect(byId['ipa-security']).toMatchObject({ ok: true, incidents: 1 })
    expect(byId['jvn-security']).toMatchObject({ ok: true, incidents: 1 })
    expect(byId['postgresql-security']).toMatchObject({ ok: true, incidents: 1 })
    expect(byId['laravel-security']).toMatchObject({ ok: true, incidents: 3 })
    expect(byId['github-advisory-npm']).toMatchObject({ ok: true, incidents: 2 })
    expect(byId['redis-security']).toMatchObject({ ok: true, incidents: 3 })
    expect(byId['github-advisory-composer']).toMatchObject({ ok: true, incidents: 2 })
  })

  it('deduplicates on re-run and keeps raw json', async () => {
    const repo = new IncidentRepository(env.DB)
    const before = await repo.list({ limit: 200 })
    await runCollectors(env, ['status', 'security'], { now, fetch: fetcher })
    const after = await repo.list({ limit: 200 })
    expect(after.items).toHaveLength(before.items.length)

    const detail = await repo.get('cloudflare-status:inc-active-1')
    expect(detail?.raw).toMatchObject({ id: 'inc-active-1', impact: 'major' })
  })

  it('paginates with a cursor', async () => {
    const repo = new IncidentRepository(env.DB)
    const all = await repo.list({ limit: 200 })
    const first = await repo.list({ limit: 3 })
    expect(first.nextCursor).not.toBeNull()
    const second = await repo.list({ limit: 200, cursor: first.nextCursor! })
    expect([...first.items, ...second.items].map(i => i.id)).toEqual(all.items.map(i => i.id))
  })

  it('builds the summary for the top page', async () => {
    const summary = await getSummary(env.DB, now)
    const titles = summary.happeningNow.map(i => i.title)
    // 未解決の Service Incident + 72h 以内の Security (KEV は別枠)
    expect(titles).toContain('Workers API elevated errors')
    expect(titles).toContain('Cloud Run: elevated latency in us-central1')
    expect(titles).toContain('PHP 8.4.14 Released!')
    expect(titles).not.toContain('R2 latency')
    expect(titles).not.toContain('Example Gateway Authentication Bypass Vulnerability')
    expect(summary.kev.map(i => i.externalId)).toEqual(['CVE-2026-44444'])
    expect(summary.security.filter(i => i.providerId === 'jpcert')).toHaveLength(3)
    expect(summary.happeningNow.every(i => !('raw' in i))).toBe(true)

    const services = Object.fromEntries(
      summary.services.map(s => [s.id, s.currentStatus?.status ?? null]),
    )
    expect(services).toEqual({
      supabase: 'degraded',
      railway: 'partial_outage',
      aws: 'unverified',
      azure: 'unverified',
      cloudflare: 'partial_outage',
      github: null,
      'google-cloud': 'partial_outage',
      vercel: null,
      netlify: 'operational',
      sakura: 'unverified',
      openai: 'operational',
      anthropic: 'partial_outage',
      'google-gemini': 'operational',
    })
  })

  it('shows Sakura in Services with notices, never as active or resolved incidents', async () => {
    const summary = await getSummary(env.DB, now)
    expect(summary.services.find(s => s.id === 'sakura')?.currentStatus?.status).toBe('unverified')
    expect(summary.serviceNotices?.filter(i => i.providerId === 'sakura')).toHaveLength(1)
    expect(summary.happeningNow.some(i => i.providerId === 'sakura')).toBe(false)
    const detail = await getProviderDetail(env.DB, 'sakura', now)
    expect(detail?.activeIncidents).toEqual([])
    expect(detail?.recentIncidents).toEqual([])
    expect(detail?.officialNotices).toHaveLength(3)
    expect(
      (await new IncidentRepository(env.DB).list({ providerId: 'sakura', active: true })).items,
    ).toEqual([])
    const staleDetail = await getProviderDetail(env.DB, 'sakura', new Date(now.getTime() + 3600000))
    expect(staleDetail?.currentStatus?.status).toBe('unverified')
  })

  it('shows Azure in the common views without counting its notices as active or resolved', async () => {
    const summary = await getSummary(env.DB, now)
    expect(summary.services.find(s => s.id === 'azure')?.currentStatus?.status).toBe('unverified')
    expect(summary.serviceNotices?.filter(i => i.providerId === 'azure')).toHaveLength(1)
    expect(summary.happeningNow.some(i => i.providerId === 'azure')).toBe(false)
    const detail = await getProviderDetail(env.DB, 'azure', now)
    expect(detail?.activeIncidents).toEqual([])
    expect(detail?.recentIncidents).toEqual([])
    expect(detail?.officialNotices).toHaveLength(2)
  })

  it('keeps AWS notices visible when newer notices from another provider fill the page', async () => {
    const repo = new IncidentRepository(env.DB)
    const notices = Array.from({ length: 12 }, (_, i) => ({
      providerId: 'sakura',
      source: 'sakura-notices',
      externalId: `frequent-notice-${i}`,
      kind: 'service' as const,
      status: 'notice',
      title: `Newer Sakura notice ${i}`,
      url: 'https://www.sakura.ad.jp/',
      publishedAt: now.toISOString(),
      collectedAt: now.toISOString(),
      raw: {},
    }))
    await repo.upsertMany(await Promise.all(notices.map(toIncident)), now)
    const summary = await getSummary(env.DB, now)
    expect(summary.serviceNotices?.map(i => i.providerId).sort()).toEqual([
      'aws',
      'azure',
      'railway',
      'sakura',
    ])
    expect(summary.happeningNow.some(i => i.providerId === 'aws')).toBe(false)
    const detail = await getProviderDetail(env.DB, 'aws', now)
    expect(detail?.currentStatus?.status).toBe('unverified')
    expect(detail?.activeIncidents).toEqual([])
    expect(detail?.recentIncidents).toEqual([])
    expect(detail?.officialNotices).toHaveLength(3)
  })

  it('shows Railway incidents, notices and recovery history in their respective lists', async () => {
    const summary = await getSummary(env.DB, now)
    expect(
      summary.happeningNow.filter(i => i.providerId === 'railway').map(i => i.externalId),
    ).toEqual(['railway-active'])
    expect(summary.serviceNotices?.find(i => i.providerId === 'railway')?.status).toBe('notice')
    const detail = await getProviderDetail(env.DB, 'railway', now)
    expect(detail?.activeIncidents.map(i => i.externalId)).toEqual(['railway-active'])
    expect(detail?.recentIncidents.map(i => i.externalId)).toEqual(['railway-resolved'])
    expect(detail?.officialNotices?.map(i => i.externalId)).toEqual(['railway-notice'])
  })

  it('shows Supabase monitoring incidents and resolved history in the common views', async () => {
    const summary = await getSummary(env.DB, now)
    expect(summary.services.find(s => s.id === 'supabase')?.currentStatus?.status).toBe('degraded')
    expect(
      summary.happeningNow.filter(i => i.providerId === 'supabase').map(i => i.externalId),
    ).toEqual(['supabase-active'])
    const detail = await getProviderDetail(env.DB, 'supabase', now)
    expect(detail?.activeIncidents.map(i => i.status)).toEqual(['monitoring'])
    expect(detail?.recentIncidents.map(i => i.externalId)).toEqual(['supabase-resolved'])
    expect(detail?.activeIncidents[0]?.url).toBe(
      'https://status.supabase.com/incidents/supabase-active',
    )
  })

  it('returns provider detail', async () => {
    const detail = await getProviderDetail(env.DB, 'cloudflare', now)
    expect(detail?.activeIncidents.map(i => i.title)).toEqual(['Workers API elevated errors'])
    expect(detail?.recentIncidents.map(i => i.title)).toEqual(['R2 latency'])

    const php = await getProviderDetail(env.DB, 'php', now)
    expect(php?.currentStatus).toBeNull()
    expect(php?.securityAdvisories.map(i => i.source).sort()).toEqual([
      'github-advisory-composer',
      'github-advisory-composer',
      'php-security',
    ])
  })

  it('keeps the successful half when status or incidents fail', async () => {
    const partial = fakeFetch({
      'https://www.githubstatus.com/api/v2/summary.json': 'statuspage-summary.json',
      'https://www.githubstatus.com/api/v2/incidents.json': () =>
        new Response('down', { status: 503 }),
    })
    const githubOnly = sources.filter(s => s.id === 'github-status')
    const result = await runCollectors(env, ['status'], {
      now,
      fetch: partial,
      sources: githubOnly,
    })
    expect(result.results[0]).toMatchObject({
      sourceId: 'github-status',
      ok: false,
      status: 'partial_outage',
      incidents: 0,
    })
    expect(result.results[0]!.error).toMatch(/^incidents: /)

    const summary = await getSummary(env.DB, now)
    expect(summary.services.find(s => s.id === 'github')?.currentStatus?.status).toBe(
      'partial_outage',
    )
  })

  it('reports stale statuses as unknown', async () => {
    const later = new Date(now.getTime() + 2 * 60 * 60 * 1000)
    const summary = await getSummary(env.DB, later)
    expect(summary.services.find(s => s.id === 'cloudflare')?.currentStatus?.status).toBe('unknown')
    expect((await getProviderDetail(env.DB, 'cloudflare', later))?.currentStatus?.status).toBe(
      'unknown',
    )
  })

  it('applies the KEV window when reading', async () => {
    const later = new Date(now.getTime() + (KEV_LOOKBACK_DAYS + 10) * 24 * 60 * 60 * 1000)
    expect((await getSummary(env.DB, later)).kev).toEqual([])
  })

  it('keeps KEV beyond 30 days and caps the summary at KEV_SUMMARY_LIMIT', async () => {
    const DAY = 24 * 60 * 60 * 1000
    const kev = (cveID: string, addedAt: Date) =>
      toIncident(
        normalizeKev(
          'cisa-kev',
          {
            cveID,
            vendorProject: 'Window',
            product: 'Test',
            vulnerabilityName: cveID,
            dateAdded: addedAt.toISOString(),
            shortDescription: '',
          },
          now,
        ),
      )
    // 31〜89 日前に KEV_SUMMARY_LIMIT 件 (旧仕様の 30 日・20 件を超える) + 期限外 1 件
    const inWindow = Array.from({ length: KEV_SUMMARY_LIMIT }, (_, i) =>
      kev(
        `CVE-2026-9${String(i).padStart(4, '0')}`,
        new Date(now.getTime() - (31 + (i * 58) / KEV_SUMMARY_LIMIT) * DAY),
      ),
    )
    const expired = kev('CVE-2026-89999', new Date(now.getTime() - (KEV_LOOKBACK_DAYS + 10) * DAY))
    await new IncidentRepository(env.DB).upsertMany(await Promise.all([...inWindow, expired]), now)

    const ids = (await getSummary(env.DB, now)).kev.map(i => i.externalId)
    // 既存の 2 日前の KEV + 31〜89 日前の 200 件 = 201 件 → 上限ちょうど 200 件で切れる
    expect(ids).toHaveLength(KEV_SUMMARY_LIMIT)
    expect(ids[0]).toBe('CVE-2026-44444')
    expect(ids).toContain('CVE-2026-90000')
    expect(ids).toContain(`CVE-2026-9${String(KEV_SUMMARY_LIMIT - 2).padStart(4, '0')}`)
    // 最も古い 1 件は上限で、期限外の 1 件は期間で除外される
    expect(ids).not.toContain(`CVE-2026-9${String(KEV_SUMMARY_LIMIT - 1).padStart(4, '0')}`)
    expect(ids).not.toContain('CVE-2026-89999')
  })

  it('hides advisories that were withdrawn after being stored', async () => {
    const advisories = JSON.parse(fixture('github-advisories.json')) as {
      withdrawn_at?: string | null
    }[]
    advisories[0]!.withdrawn_at = '2026-10-23T09:00:00Z'
    const withdrawn = fakeFetch({
      'https://api.github.com/advisories': () => new Response(JSON.stringify(advisories)),
    })
    const ghsa = sources.filter(s => s.id === 'github-advisory')

    expect((await getSummary(env.DB, now)).security.map(i => i.externalId)).toContain(
      'GHSA-aaaa-bbbb-cccc',
    )
    await runCollectors(env, ['security'], { now, fetch: withdrawn, sources: ghsa })
    const summary = await getSummary(env.DB, now)
    expect(summary.security.map(i => i.externalId)).not.toContain('GHSA-aaaa-bbbb-cccc')
    expect(summary.happeningNow.map(i => i.externalId)).not.toContain('GHSA-aaaa-bbbb-cccc')
    expect((await getProviderDetail(env.DB, 'github-advisory'))?.securityAdvisories).toEqual([])
    // raw は残っている
    expect(
      (await new IncidentRepository(env.DB).get('github-advisory:GHSA-aaaa-bbbb-cccc'))?.status,
    ).toBe('withdrawn')
  })

  it('stores empty external ids as NULL', async () => {
    const empty = fakeFetch({
      'https://www.vercel-status.com/api/v2/summary.json': 'statuspage-summary.json',
      'https://www.vercel-status.com/api/v2/incidents.json': () =>
        new Response(
          JSON.stringify({
            incidents: [
              {
                id: '',
                name: 'First',
                status: 'resolved',
                impact: 'minor',
                created_at: '2026-10-22T00:00:00Z',
              },
              {
                id: '',
                name: 'Second',
                status: 'resolved',
                impact: 'minor',
                created_at: '2026-10-22T01:00:00Z',
              },
            ],
          }),
        ),
    })
    const vercel = sources.filter(s => s.id === 'vercel-status')
    const result = await runCollectors(env, ['status'], { now, fetch: empty, sources: vercel })
    expect(result.results[0]).toMatchObject({ ok: true, incidents: 2 })
  })

  it('keeps each language and severity visible when another language fills the latest page', async () => {
    const recent = Array.from({ length: 35 }, (_, i) => ({
      source: 'quota-test',
      externalId: `npm-${i}`,
      kind: 'security' as const,
      title: `Recent npm advisory ${i}`,
      url: 'https://example.com/advisory',
      ecosystem: 'npm',
      severity: 'critical',
      publishedAt: now.toISOString(),
      collectedAt: now.toISOString(),
      raw: {},
    }))
    const older = ['high', 'critical'].map(severity => ({
      source: 'quota-test',
      externalId: `go-${severity}`,
      kind: 'security' as const,
      title: `Older Go ${severity}`,
      url: 'https://example.com/go',
      ecosystem: 'go',
      severity,
      publishedAt: '2026-09-01T00:00:00.000Z',
      collectedAt: now.toISOString(),
      raw: {},
    }))
    const repo = new IncidentRepository(env.DB)
    await repo.upsertMany(await Promise.all([...recent, ...older].map(toIncident)), now)
    const summary = await getSummary(env.DB, now)
    expect(
      summary.security
        .filter(i => i.source === 'quota-test' && i.ecosystem === 'go')
        .map(i => i.severity)
        .sort(),
    ).toEqual(['critical', 'high'])
    expect(summary.security.every(i => !('raw' in i))).toBe(true)
    // Recent entries counted in the hero must remain available in the security pane,
    // including entries beyond the global and per-ecosystem 30-item quotas.
    const displayedIds = new Set(summary.security.map(i => i.id))
    const recentAdvisories = summary.happeningNow.filter(i => i.kind === 'security')
    expect(recentAdvisories.filter(i => i.source === 'quota-test')).toHaveLength(35)
    expect(recentAdvisories.every(i => displayedIds.has(i.id))).toBe(true)
  })
  it('keeps unscored PHP releases even when newer advisories fill the global page', async () => {
    const repo = new IncidentRepository(env.DB)
    const release = await toIncident({
      source: 'php-security',
      providerId: 'php',
      externalId: 'quota-php-release',
      kind: 'security',
      title: 'PHP security release',
      url: 'https://www.php.net/releases/',
      ecosystem: 'php',
      publishedAt: '2026-09-01T00:00:00.000Z',
      collectedAt: now.toISOString(),
      raw: {},
    })
    await repo.upsertMany([release], now)
    expect(
      (await repo.list({ kind: 'security', limit: 30 })).items.some(i => i.id === release.id),
    ).toBe(false)
    expect((await getSummary(env.DB, now)).security.some(i => i.id === release.id)).toBe(true)
  })

  it('stores Gemini incidents once and retains both provider detail views', async () => {
    let fetches = 0
    const result = await runCollectors(env, ['status'], {
      now,
      sources: sources.filter(s => ['google-cloud-status', 'google-gemini-status'].includes(s.id)),
      fetch: (async () => {
        fetches++
        return new Response(fixture('gcp-gemini-incidents.json'))
      }) as typeof fetch,
    })
    expect(result.results.every(r => r.ok)).toBe(true)
    expect(fetches).toBe(1)
    const repo = new IncidentRepository(env.DB)
    const all = await repo.list({ kind: 'service', limit: 200 })
    expect(all.items.filter(i => i.externalId === 'gcpGeminiActive1')).toHaveLength(1)
    const gemini = await getProviderDetail(env.DB, 'google-gemini', now)
    const cloud = await getProviderDetail(env.DB, 'google-cloud', now)
    expect(gemini?.activeIncidents.map(i => i.externalId)).toEqual(['gcpGeminiActive1'])
    expect(gemini?.recentIncidents.map(i => i.externalId)).toEqual(['gcpGeminiOld1'])
    expect(cloud?.activeIncidents.some(i => i.externalId === 'gcpGeminiActive1')).toBe(true)
    expect(
      (await getSummary(env.DB, now)).happeningNow.filter(i => i.externalId === 'gcpGeminiActive1'),
    ).toHaveLength(1)
  })

  it('refreshes existing JPCERT notices without admitting unrelated new notices', async () => {
    const repo = new IncidentRepository(env.DB)
    const original = (await repo.list({ source: 'jpcert-security' })).items[0]!
    const xml = `<rdf:RDF><item><title>注意喚起を更新しました</title><link>${original.url}</link><dc:date>2026-10-24T00:00:00Z</dc:date></item><item><title>関連製品のない新規告知</title><link>https://www.jpcert.or.jp/at/unrelated-new.html</link><dc:date>2026-10-24T00:00:00Z</dc:date></item></rdf:RDF>`
    const result = await runCollectors(env, ['security'], {
      now,
      sources: [jpcertSecurity],
      fetch: fakeFetch({ [JPCERT_FEED_URL]: () => new Response(xml) }),
    })
    expect(result.results[0]).toMatchObject({ ok: true, incidents: 1 })
    expect(await repo.get(original.id)).toMatchObject({
      title: '注意喚起を更新しました',
      updatedAt: '2026-10-24T00:00:00.000Z',
    })
    expect(
      await repo.get('jpcert-security:https://www.jpcert.or.jp/at/unrelated-new.html'),
    ).toBeNull()
    // A second update still qualifies even after the stored title loses the product name.
    expect(
      (
        await runCollectors(env, ['security'], {
          now,
          sources: [jpcertSecurity],
          fetch: fakeFetch({ [JPCERT_FEED_URL]: () => new Response(xml) }),
        })
      ).results[0]?.incidents,
    ).toBe(1)
  })

  it.each([npmSecurity, composerSecurity])(
    'overwrites persisted High rows after a downgrade for $id',
    async source => {
      const item = fixtureJson<GithubAdvisory[]>(`${source.language.ecosystem}-advisories.json`)[1]!
      const repo = new IncidentRepository(env.DB)
      for (const severity of ['high', 'medium', 'low']) {
        const result = await runCollectors(env, ['security'], {
          now,
          sources: [source],
          fetch: (async input => {
            const filter = new URL(String(input)).searchParams.get('severity')
            return Response.json(!filter || filter === severity ? [{ ...item, severity }] : [])
          }) as typeof fetch,
        })
        expect(result.results[0]).toMatchObject({ ok: true, incidents: 1 })
        expect(await repo.get(`${source.id}:${item.ghsa_id}`)).toMatchObject({ severity })
        if (severity !== 'high') {
          expect(
            (await repo.list({ source: source.id, severity: 'high' })).items.some(
              i => i.externalId === item.ghsa_id,
            ),
          ).toBe(false)
        }
      }
    },
  )
})
