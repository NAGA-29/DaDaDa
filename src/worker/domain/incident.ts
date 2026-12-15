export type IncidentKind = 'service' | 'security'

export type Incident = {
  id: string
  providerId?: string
  kind: IncidentKind
  source: string
  externalId?: string
  title: string
  description?: string
  url: string
  status?: string
  severity?: string
  product?: string
  ecosystem?: string
  cves?: string[]
  startedAt?: string
  publishedAt: string
  updatedAt?: string
  resolvedAt?: string
  collectedAt: string
  raw: unknown
}

/** Source 側で組み立てる値。id は normalize 時に決まる */
export type IncidentInput = Omit<Incident, 'id'>

/** 上流で「終わった」とみなされる status 値 */
export const RESOLVED_STATUSES = ['resolved', 'postmortem', 'completed'] as const

/** 上流で取り下げられたもの。raw は残すが一覧には出さない */
export const HIDDEN_STATUSES = ['withdrawn'] as const

export const HAPPENING_NOW_SECURITY_WINDOW_HOURS = 72

/**
 * 未解決の Service 障害を「発生中」とみなす収集鮮度の上限。
 * 上流で解決・取り下げられると再収集されなくなるため、publishedAt の
 * 古さではなく collectedAt（最後に上流で確認できた時刻）で判定する。
 * 長期化している障害でも、収集が続いていれば発生中のまま残る。
 */
export const ACTIVE_INCIDENT_STALE_HOURS = 24 * 7

export function isStaleActiveIncident(
  incident: Pick<Incident, 'collectedAt'>,
  now: Date,
): boolean {
  const collectedAt = Date.parse(incident.collectedAt)
  if (Number.isNaN(collectedAt)) return false
  return collectedAt < now.getTime() - ACTIVE_INCIDENT_STALE_HOURS * 60 * 60 * 1000
}

/**
 * Happening Now に表示するか。
 * Service: 未解決で、収集鮮度が ACTIVE_INCIDENT_STALE_HOURS 以内のもの
 * Security: 公開から 72h 以内
 * collectedAt が渡されない場合は鮮度判定をしない（既存呼び出し互換）。
 */
export function isHappeningNow(
  incident: Pick<Incident, 'kind' | 'status' | 'resolvedAt' | 'publishedAt'> &
    Partial<Pick<Incident, 'collectedAt'>>,
  now: Date,
): boolean {
  if (incident.kind === 'service') {
    if (incident.collectedAt && isStaleActiveIncident({ collectedAt: incident.collectedAt }, now)) {
      return false
    }
    return (
      incident.status !== 'notice' &&
      !incident.resolvedAt &&
      !RESOLVED_STATUSES.includes(incident.status as never)
    )
  }
  const windowMs = HAPPENING_NOW_SECURITY_WINDOW_HOURS * 60 * 60 * 1000
  return Date.parse(incident.publishedAt) >= now.getTime() - windowMs
}
