import { useAuth } from '../../app/auth/useAuth'
import { useCallback, useEffect, useState } from 'react'
import { getPresetDates, type DateRange } from '../../shared/ui/DateRangeFilter'
import type { DashboardChartPeriod, DashboardDateRange, DashboardSnapshot } from '../../types/desktop-api'

function mapPresetToDashboardRange(range: DateRange): {
  dateRange: DashboardDateRange
  startDate: string
  endDate: string
  rangeLabel: string
} {
  const map: Record<DateRange['preset'], DashboardDateRange> = {
    today: 'today',
    yesterday: 'yesterday',
    week: 'last_7_days',
    month: 'this_month',
    last_month: 'last_month',
    custom: 'custom',
  }
  return {
    dateRange: map[range.preset],
    startDate: range.startDate,
    endDate: range.endDate,
    rangeLabel: range.label,
  }
}

export function useDashboardData() {
  const { session, selectBranch } = useAuth()
  const branchId = session!.branchId
  const setBranchId = (id: string) => { void selectBranch(id) }
  const [selectedRange, setSelectedRange] = useState<DateRange>(() => ({ preset: 'today', ...getPresetDates('today') }))
  const [chartPeriod, setChartPeriod] = useState<DashboardChartPeriod>('7_days')
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const refresh = useCallback(async (quiet = false) => {
    if (!window.vertexia) {
      setError('Desktop database is unavailable. Start Vertexia with npm run dev:desktop.')
      setLoading(false)
      return
    }
    if (!quiet) setLoading(true)
    try {
      const mapped = mapPresetToDashboardRange(selectedRange)
      const result = await window.vertexia.dashboard.getSnapshot({
        branchId,
        dateRange: mapped.dateRange,
        chartPeriod,
        startDate: mapped.startDate,
        endDate: mapped.endDate,
        rangeLabel: mapped.rangeLabel,
      })
      setSnapshot(result)
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Dashboard data could not be loaded.')
    } finally {
      setLoading(false)
    }
  }, [branchId, selectedRange, chartPeriod])

  useEffect(() => {
    const task = window.setTimeout(() => void refresh(), 0)
    return () => window.clearTimeout(task)
  }, [refresh])
  useEffect(() => {
    const update = () => void refresh(true)
    const onVisibility = () => { if (document.visibilityState === 'visible') update() }
    window.addEventListener('focus', update)
    document.addEventListener('visibilitychange', onVisibility)
    const timer = window.setInterval(update, 60_000)
    return () => {
      window.removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', onVisibility)
      window.clearInterval(timer)
    }
  }, [refresh])

  return { snapshot, loading, error, branchId, setBranchId, selectedRange, setSelectedRange, chartPeriod, setChartPeriod, refresh }
}
