export const getTrafficUsageBytes = (server) => {
  const rx = parseFloat(server.net_rx_monthly) || 0
  const tx = parseFloat(server.net_tx_monthly) || 0
  const calcType = server.traffic_calc_type || 'total'
  if (calcType === 'dl') return rx
  if (calcType === 'ul') return tx
  if (calcType === 'max') return Math.max(rx, tx)
  return rx + tx
}

// 额度用量：接入厂商流量的服务器始终用厂商最近一次的用量和上限（过期时由页面标出时间），
// 其他服务器用探针统计；没有额度时返回 null。
export const getTrafficLimitSummary = (server) => {
  const provider = server.provider_traffic
  if (provider) {
    return {
      source: 'provider',
      usedBytes: provider.used_bytes,
      limitBytes: provider.limit_bytes,
      percent: provider.limit_bytes > 0 ? (provider.used_bytes / provider.limit_bytes) * 100 : 0,
      fetchedAt: provider.fetched_at,
      stale: Boolean(provider.stale)
    }
  }

  const limitGb = Number.parseFloat(server.traffic_limit) || 0
  if (limitGb <= 0) return null
  const limitBytes = limitGb * 1024 * 1024 * 1024
  const usedBytes = getTrafficUsageBytes(server)
  return {
    source: 'agent',
    usedBytes,
    limitBytes,
    percent: (usedBytes / limitBytes) * 100,
    stale: false
  }
}

// 厂商读数过期时显示它是多久以前的，例如“⏱ 3小时前”。
export const getTrafficStaleText = (summary, lang, now = Date.now()) => {
  if (!summary?.stale) return ''
  const minutes = Math.max(1, Math.round((now - summary.fetchedAt) / 60000))
  const [value, unit] = minutes < 120
    ? [minutes, 'minute']
    : minutes < 2880 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1440), 'day']
  return `⏱ ${new Intl.RelativeTimeFormat(lang).format(-value, unit)}`
}
