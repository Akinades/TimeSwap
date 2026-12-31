import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  BACKUP_VERSION,
  LEGACY_STORAGE_KEY,
  STORAGE_KEY,
  createCompanyId,
  emptyCompanyData,
  shiftRules,
} from '../config'
import {
  computeLateMinutes,
  computeOtHours,
  deriveStatus,
  formatTime,
  punchIssue,
  statusForDayType,
  syncAttendanceRemark,
  todayISO,
} from '../lib/attendance'
import { ApiError, fetchWorkspace, saveWorkspace } from '../lib/api'
import { parseHiptimeFile } from '../lib/parseHiptime'
import {
  applyRoutineToRecords,
  classifyByRoutine,
  enforceKitchenWeeklyShifts,
  normalizeSettings,
} from '../lib/shiftRoutine'

import { writeStoreDay } from '../lib/storeDay'
import {
  dedupeRecords,
  planImport,
  undoHistory,
  withHistory,
  writeRecord,
} from '../lib/workflow'

const AppContext = createContext(null)

function readLocalWorkspace() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed?.companies)) return parsed
    }
  } catch {
    /* ignore */
  }

  try {
    const legacy = localStorage.getItem(LEGACY_STORAGE_KEY)
    if (legacy) {
      const data = JSON.parse(legacy)
      const id = createCompanyId()
      return {
        companies: [
          {
            id,
            name: 'บริษัทของฉัน',
            createdAt: new Date().toISOString(),
            ...emptyCompanyData(),
            employees: data.employees ?? [],
            records: data.records ?? [],
            swapHistory: data.swapHistory ?? [],
            lastImport: data.lastImport ?? null,
          },
        ],
        activeCompanyId: id,
      }
    }
  } catch {
    /* ignore */
  }

  return null
}

function clearLocalWorkspace() {
  try {
    localStorage.removeItem(STORAGE_KEY)
    localStorage.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    /* ignore */
  }
}

export function AppProvider({ children }) {
  const [companies, setCompanies] = useState([])
  const [activeCompanyId, setActiveCompanyId] = useState(null)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [uploadFeedback, setUploadFeedback] = useState(null)
  const [importing, setImporting] = useState(false)
  const [importPreview, setImportPreview] = useState(null)
  const skipNextSave = useRef(true)
  const saveTimer = useRef(null)
  const workspaceUpdatedAt = useRef(null)
  const savingLock = useRef(false)

  const activeCompany = useMemo(
    () => companies.find((c) => c.id === activeCompanyId) || null,
    [companies, activeCompanyId],
  )

  const employees = activeCompany?.employees ?? []
  const records = activeCompany?.records ?? []
  const swapHistory = activeCompany?.swapHistory ?? []
  const summaryNotes = activeCompany?.summaryNotes ?? {}
  const lastImport = activeCompany?.lastImport ?? null
  const companySettings = normalizeSettings(activeCompany?.settings)

  useEffect(() => {
    let cancelled = false

    async function bootstrap() {
      try {
        const remote = await fetchWorkspace()
        if (cancelled) return

        // Each login account has its own workspace — never seed from shared localStorage
        skipNextSave.current = true
        const companiesRemote = Array.isArray(remote?.companies)
          ? remote.companies
          : []
        workspaceUpdatedAt.current = remote?.updatedAt ?? null
        setCompanies(companiesRemote)
        setActiveCompanyId(
          remote?.activeCompanyId ?? companiesRemote[0]?.id ?? null,
        )
        clearLocalWorkspace()
        setLoadError(null)
      } catch (err) {
        if (cancelled) return
        skipNextSave.current = true
        workspaceUpdatedAt.current = null
        setCompanies([])
        setActiveCompanyId(null)
        setLoadError(err.message || 'โหลดข้อมูลไม่สำเร็จ')
        setLoadFailed(true)
      } finally {
        if (!cancelled) setReady(true)
      }
    }

    bootstrap()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!ready) return
    if (skipNextSave.current) {
      skipNextSave.current = false
      return
    }

    clearTimeout(saveTimer.current)
    const save = async () => {
      // An earlier save is still running: try again later so this change is not lost
      if (savingLock.current) {
        saveTimer.current = setTimeout(save, 400)
        return
      }
      savingLock.current = true
      setSaving(true)
      try {
        const saved = await saveWorkspace({
          companies,
          activeCompanyId,
          expectedUpdatedAt: workspaceUpdatedAt.current,
        })
        workspaceUpdatedAt.current = saved?.updatedAt ?? workspaceUpdatedAt.current
        setLoadError(null)
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          try {
            const remote = await fetchWorkspace()
            skipNextSave.current = true
            workspaceUpdatedAt.current = remote?.updatedAt ?? null
            setCompanies(Array.isArray(remote?.companies) ? remote.companies : [])
            setActiveCompanyId(
              remote?.activeCompanyId ?? remote?.companies?.[0]?.id ?? null,
            )
            setLoadError(
              'ข้อมูลถูกแก้จากที่อื่น — โหลดเวอร์ชันล่าสุดแล้ว กรุณาทำรายการซ้ำถ้าจำเป็น',
            )
          } catch (reloadErr) {
            setLoadError(
              `บันทึกชนกับเวอร์ชันอื่น และรีโหลดไม่สำเร็จ: ${reloadErr.message}`,
            )
          }
        } else {
          setLoadError(`บันทึก MongoDB ไม่สำเร็จ: ${err.message}`)
        }
      } finally {
        savingLock.current = false
        setSaving(false)
      }
    }
    saveTimer.current = setTimeout(save, 400)

    return () => clearTimeout(saveTimer.current)
  }, [companies, activeCompanyId, ready])

  function updateActiveCompany(patch) {
    setCompanies((prev) =>
      prev.map((c) => (c.id === activeCompanyId ? { ...c, ...patch } : c)),
    )
  }

  function patchActiveCompany(updater) {
    setCompanies((prev) =>
      prev.map((c) => {
        if (c.id !== activeCompanyId) return c
        const next =
          typeof updater === 'function' ? updater(c) : { ...c, ...updater }
        return next
      }),
    )
  }

  const employeeMap = useMemo(
    () => Object.fromEntries(employees.map((e) => [e.id, e])),
    [employees],
  )

  const metrics = useMemo(() => {
    const today = todayISO()
    const todayRecords = records.filter((r) => r.date === today)
    return {
      totalEmployees: employees.length,
      presentToday: todayRecords.filter((r) =>
        ['Normal', 'Late', 'Holiday-Worked'].includes(r.status),
      ).length,
      lateToday: todayRecords.filter((r) => Number(r.lateMinutes) > 0).length,
      pendingSwaps: swapHistory.filter((s) => s.status === 'Pending').length,
      swappedShifts: records.filter((r) => r.isSwapped).length,
      totalRecords: records.length,
    }
  }, [employees, records, swapHistory])

  function addCompany(name) {
    const trimmed = String(name || '').trim()
    if (!trimmed) throw new Error('กรุณากรอกชื่อบริษัท')
    const id = createCompanyId()
    const company = {
      id,
      name: trimmed,
      createdAt: new Date().toISOString(),
      ...emptyCompanyData(),
    }
    setCompanies((prev) => [...prev, company])
    setActiveCompanyId(id)
    return company
  }

  function switchCompany(id) {
    if (companies.some((c) => c.id === id)) {
      setActiveCompanyId(id)
      setUploadFeedback(null)
    }
  }

  function renameCompany(id, name) {
    const trimmed = String(name || '').trim()
    if (!trimmed) return
    setCompanies((prev) =>
      prev.map((c) => (c.id === id ? { ...c, name: trimmed } : c)),
    )
  }

  function normalizeStartDate(value) {
    const raw = String(value || '').trim()
    if (!raw) return ''
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      throw new Error('รูปแบบวันที่เริ่มทำงานไม่ถูกต้อง')
    }
    return raw
  }

  function addEmployee({
    id,
    name,
    department = '',
    phone = '',
    email = '',
    note = '',
    startDate = '',
  } = {}) {
    if (!activeCompanyId) throw new Error('ยังไม่มีบริษัทที่ใช้งาน')
    const trimmedName = String(name || '').trim()
    if (!trimmedName) throw new Error('กรุณากรอกชื่อพนักงาน')
    let empId = String(id || '').trim()
    if (!empId) empId = `e_${Date.now().toString(36)}`
    if (employees.some((e) => e.id === empId)) {
      throw new Error('รหัสพนักงานนี้มีอยู่แล้ว')
    }

    const created = {
      id: empId,
      name: trimmedName,
      department: String(department || '').trim() || '—',
      phone: String(phone || '').trim(),
      email: String(email || '').trim(),
      note: String(note || '').trim(),
      startDate: normalizeStartDate(startDate),
      active: true,
    }
    patchActiveCompany((company) => ({
      ...company,
      employees: [...(company.employees || []), created].sort((a, b) =>
        a.name.localeCompare(b.name, 'th'),
      ),
    }))
    return created
  }

  function updateEmployee(id, patch = {}) {
    if (!activeCompanyId || !id) return
    patchActiveCompany((company) => {
      const employeesNext = (company.employees || []).map((e) => {
        if (e.id !== id) return e
        const next = { ...e }
        if (patch.name !== undefined) {
          const n = String(patch.name || '').trim()
          if (n) next.name = n
        }
        if (patch.department !== undefined) {
          next.department = String(patch.department || '').trim() || '—'
        }
        if (patch.phone !== undefined)
          next.phone = String(patch.phone || '').trim()
        if (patch.email !== undefined)
          next.email = String(patch.email || '').trim()
        if (patch.note !== undefined)
          next.note = String(patch.note || '').trim()
        if (patch.startDate !== undefined)
          next.startDate = normalizeStartDate(patch.startDate)
        if (patch.active !== undefined) next.active = Boolean(patch.active)
        return next
      })
      return {
        ...company,
        employees: employeesNext.sort((a, b) =>
          a.name.localeCompare(b.name, 'th'),
        ),
      }
    })
  }

  function removeEmployee(id, { deleteRecords = true } = {}) {
    if (!activeCompanyId || !id) return
    patchActiveCompany((company) => {
      const employeesNext = (company.employees || []).filter((e) => e.id !== id)
      const recordsNext = deleteRecords
        ? (company.records || []).filter((r) => r.employeeId !== id)
        : company.records || []
      const swapsNext = (company.swapHistory || []).filter(
        (s) => s.employeeId !== id,
      )
      const notes = { ...(company.summaryNotes || {}) }
      delete notes[id]
      return {
        ...company,
        employees: employeesNext,
        records: recordsNext,
        swapHistory: swapsNext,
        summaryNotes: notes,
      }
    })
  }

  /** Set / clear a monthly summary remark for one employee (YYYY-MM). */
  function setSummaryNote(employeeId, monthYm, note) {
    if (!activeCompanyId || !employeeId || !monthYm) return
    const text = String(note || '').trim()
    patchActiveCompany((company) => {
      const notes = { ...(company.summaryNotes || {}) }
      const byEmp = { ...(notes[employeeId] || {}) }
      if (!text) delete byEmp[monthYm]
      else byEmp[monthYm] = text
      if (Object.keys(byEmp).length === 0) delete notes[employeeId]
      else notes[employeeId] = byEmp
      return { ...company, summaryNotes: notes }
    })
  }

  function removeCompany(id) {
    setCompanies((prev) => {
      const next = prev.filter((c) => c.id !== id)
      if (activeCompanyId === id) {
        setActiveCompanyId(next[0]?.id ?? null)
      }
      return next
    })
  }

  async function importHiptime(file) {
    if (!activeCompanyId || importing) return
    const companyId = activeCompanyId
    setImporting(true)
    setImportPreview(null)
    setUploadFeedback(null)
    try {
      const parsed = await parseHiptimeFile(file, { settings: companySettings })
      setImportPreview({ companyId, parsed })
    } catch (err) {
      setUploadFeedback({
        type: 'error',
        message: err.message || 'นำเข้าไฟล์ไม่สำเร็จ',
      })
    } finally {
      setImporting(false)
    }
  }

  function confirmImport(mode = 'skip') {
    if (!importPreview || importPreview.companyId !== activeCompanyId) return
    const { parsed } = importPreview
    patchActiveCompany((company) => {
      const plan = planImport(company, parsed, mode)
      const next = {
        ...company,
        records: plan.records,
        employees: plan.employees,
        lastImport: {
          fileName: parsed.meta.fileName,
          importedAt: new Date().toISOString(),
          rowCount: parsed.meta.rowCount,
          added: plan.added,
          updated: plan.updated,
          skippedDup:
            mode === 'skip'
              ? plan.duplicates + plan.internalDuplicates
              : plan.internalDuplicates,
        },
      }
      return withHistory(company, next, 'import', parsed.meta.fileName, {
        added: plan.added,
        updated: plan.updated,
      })
    })
    setImportPreview(null)
    setUploadFeedback({
      type: 'success',
      message: `นำเข้า "${parsed.meta.fileName}" สำเร็จ`,
    })
  }

  function undoActivity(id) {
    patchActiveCompany((company) => undoHistory(company, id))
  }

  /**
   * scope: 'all' | 'month'
   * months: string[] of 'YYYY-MM' when scope === 'month'
   */
  function clearData({ scope = 'all', months = [] } = {}) {
    if (!activeCompanyId) return

    if (scope === 'all') {
      updateActiveCompany({
        ...emptyCompanyData(),
        settings: normalizeSettings(activeCompany?.settings),
      })
      setUploadFeedback({
        type: 'success',
        message: 'ล้างข้อมูลทั้งหมดของบริษัทนี้แล้ว',
      })
      setTimeout(() => setUploadFeedback(null), 3000)
      return
    }

    const monthSet = new Set(months.filter(Boolean))
    if (!monthSet.size) {
      setUploadFeedback({
        type: 'error',
        message: 'กรุณาเลือกเดือนที่ต้องการลบ',
      })
      setTimeout(() => setUploadFeedback(null), 3000)
      return
    }

    patchActiveCompany((company) => {
      const nextRecords = company.records.filter(
        (r) => !monthSet.has(String(r.date).slice(0, 7)),
      )
      const remainingIds = new Set(nextRecords.map((r) => r.employeeId))
      // Keep employees who had no records at all (e.g. newly added)
      const hadRecordIds = new Set(company.records.map((r) => r.employeeId))
      const nextEmployees = company.employees.filter(
        (e) => remainingIds.has(e.id) || !hadRecordIds.has(e.id),
      )
      const keptIds = new Set(nextEmployees.map((e) => e.id))
      const nextSwaps = (company.swapHistory || []).filter((s) => {
        const fromM = String(s.fromDate || '').slice(0, 7)
        const toM = String(s.toDate || '').slice(0, 7)
        return !monthSet.has(fromM) && !monthSet.has(toM)
      })
      const nextNotes = {}
      Object.entries(company.summaryNotes || {}).forEach(([empId, byMonth]) => {
        if (!keptIds.has(empId)) return
        const kept = {}
        Object.entries(byMonth || {}).forEach(([ym, note]) => {
          if (!monthSet.has(ym)) kept[ym] = note
        })
        if (Object.keys(kept).length) nextNotes[empId] = kept
      })

      let nextLastImport = company.lastImport
      if (!nextRecords.length) nextLastImport = null

      return {
        ...company,
        records: nextRecords,
        employees: nextEmployees,
        swapHistory: nextSwaps,
        summaryNotes: nextNotes,
        activityHistory: (company.activityHistory || []).filter(
          (e) =>
            !e.changes.some((c) =>
              monthSet.has((c.after || c.before).date.slice(0, 7)),
            ),
        ),
        lastImport: nextLastImport,
      }
    })

    const label = [...monthSet].sort().join(', ')
    setUploadFeedback({
      type: 'success',
      message: `ลบข้อมูลเดือน ${label} แล้ว`,
    })
    setTimeout(() => setUploadFeedback(null), 3000)
  }

  function clearAllData() {
    clearData({ scope: 'all' })
  }

  const availableMonths = useMemo(() => {
    const set = new Set()
    records.forEach((r) => {
      if (r.date && r.date.length >= 7) set.add(r.date.slice(0, 7))
    })
    return [...set].sort().reverse()
  }, [records])

  function applyPersonSwap(records, employeeId, workDate, holidayDate, cfg) {
    const next = [...records]
    const nextId = () => Math.max(0, ...next.map((r) => r.id), 0) + 1

    // The two dates may be entered in either order: the one that is
    // currently a holiday is the one that becomes a work day.
    const isHoliday = (date) =>
      next.some(
        (r) =>
          r.employeeId === employeeId &&
          r.date === date &&
          r.status === 'Holiday',
      )
    if (isHoliday(workDate) && !isHoliday(holidayDate)) {
      ;[workDate, holidayDate] = [holidayDate, workDate]
    }

    const workIdx = next.findIndex(
      (r) => r.employeeId === employeeId && r.date === workDate,
    )
    const holidayIdx = next.findIndex(
      (r) => r.employeeId === employeeId && r.date === holidayDate,
    )

    if (workIdx >= 0) {
      next[workIdx] = {
        ...next[workIdx],
        scheduledIn: 'OFF',
        scheduledOut: 'OFF',
        actualIn: '—',
        actualOut: '—',
        status: 'Holiday',
        isSwapped: true,
        lateMinutes: 0,
        otHours: 0,
      }
    } else {
      next.push({
        id: nextId(),
        employeeId,
        date: workDate,
        scheduledIn: 'OFF',
        scheduledOut: 'OFF',
        actualIn: '—',
        actualOut: '—',
        status: 'Holiday',
        isSwapped: true,
        lateMinutes: 0,
        otHours: 0,
      })
    }

    if (holidayIdx >= 0) {
      const existing = next[holidayIdx]
      next[holidayIdx] = {
        ...existing,
        scheduledIn:
          existing.scheduledIn !== 'OFF'
            ? existing.scheduledIn
            : cfg.standardIn,
        scheduledOut:
          existing.scheduledOut !== 'OFF'
            ? existing.scheduledOut
            : cfg.standardOut,
        actualIn:
          existing.actualIn !== '—' ? existing.actualIn : cfg.standardIn,
        actualOut:
          existing.actualOut !== '—'
            ? existing.actualOut
            : cfg.standardOut,
        status: 'Holiday-Worked',
        isSwapped: true,
      }
    } else {
      next.push({
        id: nextId() + 1,
        employeeId,
        date: holidayDate,
        scheduledIn: cfg.standardIn,
        scheduledOut: cfg.standardOut,
        actualIn: cfg.standardIn,
        actualOut: cfg.standardOut,
        status: 'Holiday-Worked',
        isSwapped: true,
        lateMinutes: 0,
        otHours: 0,
      })
    }

    return next
  }

  /**
   * scope: 'person' | 'store'
   * - person: สลับเฉพาะ employeeId
   * - store: สลับทั้งร้าน (ทุกพนักงานในบริษัท)
   */
  function swapShift({ scope = 'person', employeeId, workDate, holidayDate }) {
    if (!activeCompanyId || !workDate || !holidayDate) return

    patchActiveCompany((company) => {
      const targets =
        scope === 'store'
          ? company.employees.map((e) => e.id)
          : employeeId
            ? [employeeId]
            : []

      if (!targets.length) return company

      const cfg = normalizeSettings(company.settings)
      let nextRecords = company.records
      targets.forEach((id) => {
        nextRecords = applyPersonSwap(
          nextRecords,
          id,
          workDate,
          holidayDate,
          cfg,
        )
      })

      const swapEntry = {
        id: `SWAP-${createCompanyId()}`,
        scope,
        employeeId: scope === 'store' ? null : employeeId,
        employeeCount: targets.length,
        fromDate: workDate,
        toDate: holidayDate,
        type: scope === 'store' ? 'Store Work ↔ Holiday' : 'Work ↔ Holiday',
        status: 'Approved',
        createdAt: new Date().toISOString(),
      }

      return withHistory(
        company,
        {
          ...company,
          records: nextRecords,
          swapHistory: [swapEntry, ...(company.swapHistory || [])],
        },
        'swap',
        `${workDate} → ${holidayDate}`,
      )
    })
  }

  /**
   * Store-wide day assignment without a paired swap.
   * dayType: 'work' | 'off'
   * useStandard: also replace punch in/out with company standard hours (work only).
   * Schedule hours are always replaced with company standard on work days.
   */
  function setStoreDay({ date, dayType, useStandard = false }) {
    if (!activeCompanyId || !date) return
    if (dayType !== 'work' && dayType !== 'off') return

    patchActiveCompany((company) => {
      const targets = company.employees.map((e) => e.id)
      if (!targets.length) return company

      const cfg = normalizeSettings(company.settings)
      const next = dedupeRecords(company.records || [])
      let seq = Math.max(0, ...next.map((r) => Number(r.id) || 0), 0)
      const nextId = () => {
        seq += 1
        return seq
      }

      const empById = new Map(
        (company.employees || []).map((e) => [e.id, e]),
      )
      targets.forEach((id) => {
        writeStoreDay(next, id, date, dayType, {
          cfg,
          useStandard: dayType === 'work' && useStandard,
          nextId,
          department: empById.get(id)?.department,
        })
      })

      const swapEntry = {
        id: `SWAP-${createCompanyId()}`,
        scope: 'store',
        employeeId: null,
        employeeCount: targets.length,
        fromDate: date,
        toDate: null,
        dayType,
        type: dayType === 'off' ? 'Store Holiday' : 'Store Work',
        status: 'Approved',
        createdAt: new Date().toISOString(),
      }

      return withHistory(
        company,
        {
          ...company,
          records: next,
          swapHistory: [swapEntry, ...(company.swapHistory || [])],
        },
        'swap',
        dayType === 'off' ? `${date} → OFF` : `${date} → work`,
      )
    })
  }

  function buildAttendanceRecord({
    company,
    existing,
    employeeId,
    date,
    actualIn,
    actualOut,
    dayType = 'work',
    remark,
    nextId,
  }) {
    const cfg = normalizeSettings(company.settings)
    const inTime = actualIn ? formatTime(actualIn) : '—'
    const outTime = actualOut ? formatTime(actualOut) : '—'
    const normalizedIn =
      !actualIn || inTime === '—' || inTime === 'OFF' ? '—' : inTime
    const normalizedOut =
      !actualOut || outTime === '—' || outTime === 'OFF' ? '—' : outTime

    const leaveStatus = statusForDayType(dayType)
    const isLeave = Boolean(leaveStatus)
    const isOff = dayType === 'off' || isLeave
    const department = (company.employees || []).find(
      (e) => e.id === employeeId,
    )?.department

    let scheduledIn
    let scheduledOut
    let punchIn = normalizedIn
    let punchOut = normalizedOut
    let status
    let lateMinutes = 0
    let otHours = 0
    let scheduleSource = 'manual'
    let shiftLabel
    let shiftId

    if (isOff) {
      scheduledIn = 'OFF'
      scheduledOut = 'OFF'
      punchIn = '—'
      punchOut = '—'
      status = isLeave
        ? leaveStatus
        : deriveStatus({
            scheduledIn: 'OFF',
            actualIn: punchIn,
            actualOut: punchOut,
            statusHint: 'Holiday',
          })
    } else {
      const punched = punchIn !== '—' || punchOut !== '—'
      const canInfer =
        punched &&
        cfg.inferShiftFromPunch &&
        cfg.shiftTemplates.length > 0

      if (canInfer) {
        // Match กะเช้า/กะสาย from punches — don't stick to standard 08:00–19:00
        const classified = classifyByRoutine({
          date,
          actualIn: punchIn,
          actualOut: punchOut,
          settings: cfg,
          department,
        })
        scheduledIn = classified.scheduledIn
        scheduledOut = classified.scheduledOut
        status = classified.status
        lateMinutes = classified.lateMinutes
        otHours = classified.otHours
        scheduleSource = classified.scheduleSource || 'inferred'
        shiftLabel = classified.shiftLabel || undefined
        shiftId = classified.shiftId || undefined
      } else if (
        existing?.scheduledIn &&
        existing.scheduledIn !== 'OFF' &&
        existing.scheduledIn !== '—'
      ) {
        scheduledIn = existing.scheduledIn
        scheduledOut =
          existing.scheduledOut && existing.scheduledOut !== 'OFF'
            ? existing.scheduledOut
            : cfg.standardOut
        status = deriveStatus({
          scheduledIn,
          actualIn: punchIn,
          actualOut: punchOut,
        })
        lateMinutes = computeLateMinutes(scheduledIn, punchIn)
        otHours = computeOtHours(scheduledOut, punchOut)
      } else {
        scheduledIn = cfg.standardIn
        scheduledOut = cfg.standardOut
        status = deriveStatus({
          scheduledIn,
          actualIn: punchIn,
          actualOut: punchOut,
        })
        lateMinutes = computeLateMinutes(scheduledIn, punchIn)
        otHours = computeOtHours(scheduledOut, punchOut)
      }
    }

    const incomingRemark =
      remark !== undefined ? remark || '' : existing?.remark || ''
    const draft = {
      scheduledIn,
      scheduledOut,
      actualIn: punchIn,
      actualOut: punchOut,
      status,
    }
    const syncedRemark = syncAttendanceRemark(incomingRemark, {
      dayType,
      issue: punchIssue(draft),
      lateMinutes,
    })

    return {
      id: existing?.id ?? nextId(),
      employeeId,
      date,
      scheduledIn,
      scheduledOut,
      actualIn: punchIn,
      actualOut: punchOut,
      status,
      isSwapped: existing?.isSwapped || false,
      lateMinutes,
      otHours,
      scheduleSource,
      shiftLabel,
      shiftId,
      leaveType: isLeave ? dayType : undefined,
      remark: syncedRemark || undefined,
    }
  }

  /**
   * Create or update one attendance cell (employee + date).
   * dayType: 'work' | 'off' | leave-*
   */
  function upsertAttendanceRecord(entry) {
    if (!activeCompanyId || !entry?.employeeId || !entry?.date) return
    upsertAttendanceRecords([entry])
  }

  /** Batch create/update many attendance cells in one state write. */
  function upsertAttendanceRecords(entries) {
    if (!activeCompanyId || !entries?.length) return

    patchActiveCompany((company) => {
      const next = dedupeRecords(company.records || [])
      let seq = Math.max(0, ...next.map((r) => Number(r.id) || 0), 0)
      const nextId = () => {
        seq += 1
        return seq
      }
      const byKey = new Map(next.map((r) => [`${r.employeeId}|${r.date}`, r]))

      for (const entry of entries) {
        if (!entry?.employeeId || !entry?.date) continue
        const key = `${entry.employeeId}|${entry.date}`
        const existing = byKey.get(key) || null
        const record = buildAttendanceRecord({
          company,
          existing,
          ...entry,
          nextId,
        })
        writeRecord(next, record)
        byKey.set(key, record)
      }

      return withHistory(
        company,
        { ...company, records: next },
        'edit',
        entries.length === 1
          ? `${entries[0].employeeId} · ${entries[0].date}`
          : `${entries.length} คน · ${entries[0].date}`,
      )
    })
  }

  /**
   * Build a JSON backup payload for the active company.
   * scope: 'all' | 'month'
   * months: string[] of 'YYYY-MM' when scope === 'month'
   */
  function buildBackup({ scope = 'all', months = [] } = {}) {
    if (!activeCompany) {
      throw new Error('ยังไม่มีบริษัทที่ใช้งาน')
    }

    const monthSet = new Set(months.filter(Boolean))
    let exportRecords = activeCompany.records || []
    let exportSwaps = activeCompany.swapHistory || []

    if (scope === 'month') {
      if (!monthSet.size) {
        throw new Error('กรุณาเลือกเดือนที่ต้องการสำรอง')
      }
      exportRecords = exportRecords.filter((r) =>
        monthSet.has(String(r.date).slice(0, 7)),
      )
      exportSwaps = exportSwaps.filter((s) => {
        const fromM = String(s.fromDate || '').slice(0, 7)
        const toM = String(s.toDate || '').slice(0, 7)
        return monthSet.has(fromM) || monthSet.has(toM)
      })
    }

    const remainingIds = new Set(exportRecords.map((r) => r.employeeId))
    const exportEmployees = (activeCompany.employees || []).filter(
      (e) => scope === 'all' || remainingIds.has(e.id),
    )

    let exportNotes = activeCompany.summaryNotes || {}
    if (scope === 'month') {
      const filtered = {}
      Object.entries(exportNotes).forEach(([empId, byMonth]) => {
        if (!remainingIds.has(empId)) return
        const kept = {}
        Object.entries(byMonth || {}).forEach(([ym, note]) => {
          if (monthSet.has(ym)) kept[ym] = note
        })
        if (Object.keys(kept).length) filtered[empId] = kept
      })
      exportNotes = filtered
    }

    return {
      app: 'TimeSwap',
      version: BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      scope,
      months: scope === 'month' ? [...monthSet].sort() : [],
      company: {
        id: activeCompany.id,
        name: activeCompany.name,
        createdAt: activeCompany.createdAt,
        settings: normalizeSettings(activeCompany.settings),
        employees: exportEmployees,
        records: exportRecords,
        swapHistory: exportSwaps,
        summaryNotes: exportNotes,
        lastImport: activeCompany.lastImport ?? null,
        activityHistory: (activeCompany.activityHistory || []).filter(
          (e) =>
            scope === 'all' ||
            (e.changes.length > 0 &&
              e.changes.every((c) =>
                monthSet.has((c.after || c.before).date.slice(0, 7)),
              )),
        ),
      },
    }
  }

  /**
   * Save company shift routine settings.
   * applyToExisting: reclassify soft / punch-only rows with the new routine.
   */
  function updateCompanySettings(
    nextSettings,
    { applyToExisting = true } = {},
  ) {
    if (!activeCompanyId) return
    const settings = normalizeSettings(nextSettings)
    patchActiveCompany((company) => {
      const recordsNext = applyToExisting
        ? applyRoutineToRecords(
            company.records || [],
            settings,
            company.employees || [],
          )
        : company.records || []
      return {
        ...company,
        settings,
        records: recordsNext,
      }
    })
    setUploadFeedback({
      type: 'success',
      message: applyToExisting
        ? 'บันทึกการตั้งค่ากะ และอัปเดตข้อมูลที่มีอยู่แล้ว'
        : 'บันทึกการตั้งค่ากะแล้ว',
    })
    setTimeout(() => setUploadFeedback(null), 4000)
  }

  function downloadBackup({ scope = 'all', months = [] } = {}) {
    const payload = buildBackup({ scope, months })
    const safeName = (payload.company.name || 'company')
      .replace(/[^\w\u0E00-\u0E7F\-]+/g, '_')
      .slice(0, 40)
    const stamp = new Date().toISOString().slice(0, 10)
    const monthPart =
      scope === 'month' && payload.months.length
        ? `_${payload.months.join('-')}`
        : '_all'
    const filename = `${safeName}_backup${monthPart}_${stamp}.json`

    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)

    setUploadFeedback({
      type: 'success',
      message: `สำรองข้อมูลแล้ว — ${filename} (${payload.company.records.length} รายการ)`,
    })
    setTimeout(() => setUploadFeedback(null), 5000)
    return payload
  }

  /**
   * Restore from a TimeSwap JSON backup.
   * mode: 'replace' | 'merge'
   */
  async function restoreBackup(file, { mode = 'replace' } = {}) {
    if (!activeCompanyId) {
      throw new Error('ยังไม่มีบริษัทที่ใช้งาน')
    }

    const text = await file.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error('ไฟล์ไม่ใช่ JSON ที่ถูกต้อง')
    }

    if (!data?.company || !Array.isArray(data.company.records)) {
      throw new Error('ไฟล์สำรองไม่ใช่รูปแบบ TimeSwap')
    }

    const incoming = data.company
    const incomingRecords = incoming.records || []
    const incomingEmployees = incoming.employees || []
    const incomingSwaps = incoming.swapHistory || []

    if (mode === 'replace') {
      const remainingIds = new Set(incomingRecords.map((r) => r.employeeId))
      const employeesNext =
        incomingEmployees.length > 0
          ? incomingEmployees
          : (activeCompany?.employees || []).filter((e) =>
              remainingIds.has(e.id),
            )

      updateActiveCompany({
        employees: employeesNext,
        records: incomingRecords,
        swapHistory: incomingSwaps,
        summaryNotes: incoming.summaryNotes || {},
        activityHistory: incoming.activityHistory || [],
        lastImport: incoming.lastImport ?? null,
        settings: incoming.settings
          ? normalizeSettings(incoming.settings)
          : normalizeSettings(activeCompany?.settings),
      })
    } else {
      patchActiveCompany((company) => {
        const empMap = new Map(company.employees.map((e) => [e.id, e]))
        incomingEmployees.forEach((e) => empMap.set(e.id, e))

        const keyOf = (r) => `${r.employeeId}|${r.date}`
        const recMap = new Map(company.records.map((r) => [keyOf(r), r]))
        const maxId = Math.max(0, ...company.records.map((r) => r.id), 0)
        let nextId = maxId + 1

        incomingRecords.forEach((r) => {
          const key = keyOf(r)
          if (recMap.has(key)) {
            recMap.set(key, {
              ...recMap.get(key),
              ...r,
              id: recMap.get(key).id,
            })
          } else {
            recMap.set(key, { ...r, id: nextId++ })
          }
        })

        const notes = { ...(company.summaryNotes || {}) }
        Object.entries(incoming.summaryNotes || {}).forEach(
          ([empId, byMonth]) => {
            notes[empId] = { ...(notes[empId] || {}), ...(byMonth || {}) }
          },
        )

        return {
          ...company,
          settings: incoming.settings
            ? normalizeSettings(incoming.settings)
            : normalizeSettings(company.settings),
          employees: Array.from(empMap.values()).sort((a, b) =>
            a.name.localeCompare(b.name, 'th'),
          ),
          records: Array.from(recMap.values()),
          swapHistory: [...incomingSwaps, ...(company.swapHistory || [])],
          summaryNotes: notes,
          activityHistory: [
            ...new Map(
              [
                ...(company.activityHistory || []),
                ...(incoming.activityHistory || []),
              ].map((e) => [e.id, e]),
            ).values(),
          ].sort((a, b) => b.at.localeCompare(a.at)),
          lastImport: incoming.lastImport ?? company.lastImport,
        }
      })
    }

    setUploadFeedback({
      type: 'success',
      message: `กู้คืนจาก "${file.name}" สำเร็จ — ${incomingRecords.length} รายการ (${mode === 'replace' ? 'แทนที่' : 'รวม'})`,
    })
    setTimeout(() => setUploadFeedback(null), 5000)
  }

  if (!ready) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-slate-600">
        กำลังโหลดข้อมูลจาก MongoDB…
      </div>
    )
  }

  // Never show an empty workspace after a failed load: saving it would replace real data
  if (loadFailed) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-slate-50 px-4 text-center text-slate-600">
        <p>โหลดข้อมูลไม่สำเร็จ: {loadError}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-lg bg-teal-600 px-4 py-2 text-sm font-medium text-white hover:bg-teal-700"
        >
          ลองใหม่
        </button>
      </div>
    )
  }

  const value = {
    importPreview:
      importPreview?.companyId === activeCompanyId ? importPreview : null,
    cancelImport: () => setImportPreview(null),
    confirmImport,
    undoActivity,
    activityHistory: activeCompany?.activityHistory || [],
    companies,
    activeCompany,
    activeCompanyId,
    companyName: activeCompany?.name ?? '',
    hasCompany: companies.length > 0,
    ready,
    saving,
    loadError,
    employees,
    employeeMap,
    records,
    swapHistory,
    summaryNotes,
    pendingSwaps: swapHistory,
    metrics,
    uploadFeedback,
    importing,
    lastImport,
    shiftRules,
    companySettings,
    hasData: records.length > 0,
    availableMonths,
    addCompany,
    switchCompany,
    renameCompany,
    removeCompany,
    addEmployee,
    updateEmployee,
    removeEmployee,
    setSummaryNote,
    importHiptime,
    clearData,
    clearAllData,
    swapShift,
    setStoreDay,
    upsertAttendanceRecord,
    upsertAttendanceRecords,
    updateCompanySettings,
    downloadBackup,
    restoreBackup,
  }

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useApp() {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp must be used within AppProvider')
  return ctx
}
