export const getTrafficUsageBytes = (server) => {
  const rx = parseFloat(server.net_rx_monthly) || 0
  const tx = parseFloat(server.net_tx_monthly) || 0
  const calcType = server.traffic_calc_type || 'total'
  if (calcType === 'dl') return rx
  if (calcType === 'ul') return tx
  if (calcType === 'max') return Math.max(rx, tx)
  return rx + tx
}

// 额度用量：厂商统计有效时优先（超额按它计费），过期或缺失时回退探针统计；两者都没有额度时返回 null。
export const getTrafficLimitSummary = (server) => {
  const provider = server.provider_traffic
  if (provider && !provider.stale && provider.limit_bytes > 0) {
    return {
      source: 'provider',
      usedBytes: provider.used_bytes,
      limitBytes: provider.limit_bytes,
      percent: (provider.used_bytes / provider.limit_bytes) * 100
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
    percent: (usedBytes / limitBytes) * 100
  }
}
