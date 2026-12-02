import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { getBankAccounts, deleteBankAccount, renameBankAccount, importCsv, syncAll, refreshBalance, type BankAccount, type ImportCsvResult, type SyncFailure } from '../api/accounts'
import { recategorize } from '../api/transactions'
import { syncDefaultCategories, clearLearnedRules } from '../api/categories'
import { DuplicatesDialog } from '../components/DuplicatesDialog'
import { BUTTON_PRIMARY, BUTTON_SECONDARY, BUTTON_SMALL, EmptyState, INPUT, LoadError, Notice, PageHeader, Panel, Spinner } from '../components/ui'

export function AccountsPage() {
  const qc = useQueryClient()
  const { data: accounts = [], isLoading, isError, refetch, isRefetching } = useQuery({
    queryKey: ['accounts'],
    queryFn: getBankAccounts,
  })

  // Every maintenance action reports the same shape of result — "here's what changed" — so they
  // share one banner rather than each owning a slot that's empty most of the time.
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [syncFailures, setSyncFailures] = useState<SyncFailure[]>([])
  const [findingDuplicates, setFindingDuplicates] = useState(false)

  const accountNameById = new Map(accounts.map((a) => [a.id, a.name]))

  // Everything here changes stored transactions, so they all invalidate the same three caches.
  function refreshAll() {
    qc.invalidateQueries({ queryKey: ['accounts'] })
    qc.invalidateQueries({ queryKey: ['transactions'] })
    qc.invalidateQueries({ queryKey: ['dashboard'] })
  }

  const { mutate: doDelete, isPending: deleting } = useMutation({
    mutationFn: deleteBankAccount,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['accounts'] }),
    onError: () => setStatusMessage("Couldn't remove that account. Nothing was changed."),
  })

  const { mutate: doSync, isPending: syncing } = useMutation({
    mutationFn: (fullHistory: boolean) => syncAll(fullHistory),
    onSuccess: (result) => {
      refreshAll()
      setStatusMessage(result.message)
      // Per-account reasons, kept out of the neutral status banner: a refused bank is not the
      // same kind of news as "added 12 transactions", and the old code showed neither.
      setSyncFailures(result.failures ?? [])
    },
    onError: () => {
      setStatusMessage('Sync failed. Please try again.')
      setSyncFailures([])
    },
  })

  // Sync defaults first, then recategorize — new categories are useless to the engine until they
  // exist, so doing both in one click is the only order that actually helps.
  const { mutate: doRecategorize, isPending: recategorizing } = useMutation({
    mutationFn: async () => {
      const defaults = await syncDefaultCategories()
      const result = await recategorize(true)
      return { defaults, result }
    },
    onSuccess: ({ defaults, result }) => {
      refreshAll()
      qc.invalidateQueries({ queryKey: ['categories'] })
      const defaultsChanged = defaults.addedCategories > 0 || defaults.addedRules > 0 || defaults.removedRules > 0
      setStatusMessage(defaultsChanged ? `${defaults.message} ${result.message}` : result.message)
    },
    onError: () => setStatusMessage('Recategorize failed. Please try again.'),
  })

  const { mutate: doClearRules, isPending: clearingRules } = useMutation({
    mutationFn: clearLearnedRules,
    onSuccess: (result) => {
      refreshAll()
      setStatusMessage(`${result.message} Run Recategorize to re-apply the default rules.`)
    },
    onError: () => setStatusMessage('Could not clear learned rules. Please try again.'),
  })

  const hasAccounts = accounts.length > 0

  return (
    <div className="max-w-3xl">
      <PageHeader
        title="Accounts"
        sub={isLoading || isError ? undefined : `${accounts.length} connected account${accounts.length !== 1 ? 's' : ''}`}
        aside={
          <Link to="/accounts/connect" className={BUTTON_PRIMARY}>
            Add bank
          </Link>
        }
      />

      {statusMessage && <Notice onDismiss={() => setStatusMessage(null)}>{statusMessage}</Notice>}

      {/* Kept out of the neutral status Notice above: a refused bank is not the same kind of news
          as "added 12 transactions", and before this neither was shown at all. */}
      {syncFailures.length > 0 && (
        <div className="mb-4 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300" role="alert">
          <div className="flex items-start justify-between gap-3">
            <p className="font-medium">
              {syncFailures.length} account{syncFailures.length === 1 ? '' : 's'} did not sync
            </p>
            <button
              onClick={() => setSyncFailures([])}
              className="shrink-0 px-1 text-red-400 hover:text-red-200"
              aria-label="Dismiss"
            >
              ✕
            </button>
          </div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs">
            {syncFailures.map((f) => (
              <li key={f.accountId}>
                <span className="font-medium">{f.name}</span> — {f.reason}
              </li>
            ))}
          </ul>
          {syncFailures.some((f) => f.consentExpired) && (
            <Link to="/accounts/connect" className={`${BUTTON_SMALL} mt-2`}>
              Reconnect bank
            </Link>
          )}
        </div>
      )}

      {isLoading ? (
        <Spinner large />
      ) : isError ? (
        <LoadError what="your accounts" onRetry={() => refetch()} retrying={isRefetching} />
      ) : !hasAccounts ? (
        <Panel title="No bank accounts yet">
          <EmptyState title="Connect a bank to start tracking">
            <p>Transactions are read from your bank, and never changed there.</p>
            <Link to="/accounts/connect" className={`${BUTTON_PRIMARY} mt-4`}>
              Connect a bank
            </Link>
          </EmptyState>
        </Panel>
      ) : (
        <>
          <div className="mb-4 divide-y divide-[#232b3b] rounded-xl border border-[#232b3b] bg-[#1a1f2e]">
            {accounts.map((acc) => (
              <AccountRow key={acc.id} account={acc} onDelete={() => doDelete(acc.id)} deleting={deleting} />
            ))}
          </div>

          {/* Grouped by what each action touches: the first brings transactions in, the second
              reorganises the ones already stored. */}
          <Panel title="Get new transactions">
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => doSync(false)}
                disabled={syncing}
                className={BUTTON_PRIMARY}
                title="Fetch transactions added since the last sync"
              >
                {syncing ? 'Syncing…' : 'Sync all'}
              </button>
              <button
                onClick={() => {
                  if (confirm('Fetch the oldest transactions each bank still offers? This can take a while, and banks usually stop offering full history some time after you connect the account.')) doSync(true)
                }}
                disabled={syncing}
                className={BUTTON_SECONDARY}
                title="Fetch as far back as each bank allows, not just what's new"
              >
                Fetch full history
              </button>
            </div>
          </Panel>

          <Panel title="Tidy up what's stored">
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => doRecategorize()}
                disabled={recategorizing}
                className={BUTTON_SECONDARY}
                title="Re-run categorization on transactions that are still uncategorized"
              >
                {recategorizing ? 'Categorizing…' : 'Recategorize'}
              </button>
              <button
                onClick={() => setFindingDuplicates(true)}
                className={BUTTON_SECONDARY}
                title="Find transactions recorded twice, e.g. from a CSV import overlapping a bank sync"
              >
                Find duplicates
              </button>
              <button
                onClick={() => {
                  if (confirm('Clear all rules learned from your corrections? Default rules and existing categories are kept.')) doClearRules()
                }}
                disabled={clearingRules}
                className={BUTTON_SECONDARY}
                title="Remove rules learned from your corrections, e.g. if one turned out too broad"
              >
                {clearingRules ? 'Clearing…' : 'Clear learned rules'}
              </button>
            </div>
          </Panel>
        </>
      )}

      {findingDuplicates && (
        <DuplicatesDialog
          accountNameById={accountNameById}
          onClose={() => setFindingDuplicates(false)}
          onDone={setStatusMessage}
        />
      )}
    </div>
  )
}

// How many days ahead of expiry to start warning. Banks generally serve full transaction history
// only shortly after consent is granted, so a lapse noticed after the fact costs history that
// can't be re-fetched — the warning has to arrive with time to act on it.
const CONSENT_WARNING_DAYS = 14

const DAY_MS = 24 * 60 * 60 * 1000

type ConsentState =
  | { kind: 'unknown' }
  | { kind: 'expired' }
  | { kind: 'expiring'; days: number }
  | { kind: 'ok'; days: number }

// 'Expired' from the server wins over the date: it is written when a bank actually refused a
// read, which happens before the recorded expiry if the consent was revoked or the bank password
// changed. An account with no recorded consent reports 'unknown' rather than 'ok', because not
// knowing is not the same as being fine.
function consentState(account: BankAccount): ConsentState {
  if (account.consentStatus === 'Expired') return { kind: 'expired' }
  if (!account.consentExpiresAt) return { kind: 'unknown' }

  const days = Math.floor((new Date(account.consentExpiresAt).getTime() - Date.now()) / DAY_MS)
  if (days < 0) return { kind: 'expired' }
  if (days <= CONSENT_WARNING_DAYS) return { kind: 'expiring', days }
  return { kind: 'ok', days }
}

// Shown only when there is something to say. A healthy consent with weeks left gets no badge —
// a row that always carries a status trains you to stop reading it.
function ConsentBadge({ account }: { account: BankAccount }) {
  const state = consentState(account)
  if (state.kind === 'ok') return null

  if (state.kind === 'unknown') {
    return (
      <p className="text-xs text-slate-400" title="This account was connected before consent expiry was recorded, so its expiry date is unknown. Reconnecting records it.">
        Consent expiry unknown
      </p>
    )
  }

  if (state.kind === 'expired') {
    return (
      <p className="mt-1 text-xs font-medium text-red-300">
        Bank consent expired — transactions will not sync until you{' '}
        <Link to="/accounts/connect" className="underline underline-offset-2 hover:text-red-200">reconnect</Link>.
      </p>
    )
  }

  return (
    <p className="mt-1 text-xs font-medium text-amber-300">
      Bank consent expires in {state.days} day{state.days === 1 ? '' : 's'} —{' '}
      <Link to="/accounts/connect" className="underline underline-offset-2 hover:text-amber-200">reconnect</Link> before
      it lapses to keep syncing.
    </p>
  )
}

// Balance types that describe settled money. The rest (available, expected, forward) can fold in
// an overdraft facility or entries still in flight, so the row says which kind it is holding
// rather than letting one stand in for the other.
const BOOKED_BALANCE_TYPES = ['CLBD', 'ITBD', 'PRCD']

const BALANCE_TYPE_LABELS: Record<string, string> = {
  CLBD: 'Booked',
  ITBD: 'Booked (interim)',
  PRCD: 'Booked (previous close)',
  CLAV: 'Available',
  ITAV: 'Available (interim)',
  XPCD: 'Expected',
  FWAV: 'Forward available',
}

// The bank's own balance, shown with the two things that decide what it is worth: which balance
// it is, and what moment it describes. A bare number here would read as "this is in the account
// right now", which it can only honestly claim just after a sync.
function AccountBalance({ account }: { account: BankAccount }) {
  if (account.balance === null || account.balance === undefined) {
    return <p className="text-xs text-slate-400">Balance not read yet — sync or refresh to fetch it</p>
  }

  const type = account.balanceType ?? ''
  const isBooked = BOOKED_BALANCE_TYPES.includes(type)
  const typeLabel = BALANCE_TYPE_LABELS[type] ?? (type || 'Balance')

  // The reference date is what the figure describes; the fetch time is only how fresh our copy
  // is. Prefer the former and fall back to the latter, because one of them is always the honest
  // answer to "as at when?".
  const asOf = account.balanceReferenceDate ?? account.balanceFetchedAt ?? null

  const amount = account.balance.toLocaleString('da-DK', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  const currency = account.balanceCurrency ?? account.currency

  return (
    <p className="mt-1 text-sm">
      <span className={`font-semibold tabular-nums ${account.balance < 0 ? 'text-red-400' : 'text-slate-100'}`}>
        {amount} {currency}
      </span>
      <span className="ml-2 text-xs text-slate-400">
        {typeLabel}
        {!isBooked && type && ' — may include unsettled entries'}
        {asOf && ` · as at ${new Date(asOf).toLocaleDateString('da-DK')}`}
      </span>
      {/* A balance reported in a currency other than the account's is a real difference, not a
          display quirk, so it is called out rather than quietly formatted away. */}
      {account.balanceCurrency && account.balanceCurrency !== account.currency && (
        <span className="ml-2 text-xs text-amber-300">
          reported in {account.balanceCurrency}, account is {account.currency}
        </span>
      )}
    </p>
  )
}

function AccountRow({ account, onDelete, deleting }: { account: BankAccount; onDelete: () => void; deleting: boolean }) {
  const qc = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(account.name)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [importResult, setImportResult] = useState<ImportCsvResult | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [balanceError, setBalanceError] = useState<string | null>(null)

  const { mutate: doRefreshBalance, isPending: refreshingBalance } = useMutation({
    mutationFn: () => refreshBalance(account.id),
    onSuccess: () => {
      setBalanceError(null)
      qc.invalidateQueries({ queryKey: ['accounts'] })
      // The net worth entry form prefills from this balance, so a fresh figure should reach it
      // without a reload.
      qc.invalidateQueries({ queryKey: ['networth-entry'] })
    },
    onError: (err: unknown) => {
      setBalanceError(
        (err as { response?: { data?: { detail?: string } } })?.response?.data?.detail
          ?? 'Could not read the balance from the bank.',
      )
    },
  })

  const { mutate: doRename, isPending: renaming } = useMutation({
    mutationFn: (newName: string) => renameBankAccount(account.id, newName),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['accounts'] })
      setEditing(false)
    },
  })

  const { mutate: doImport, isPending: importing } = useMutation({
    mutationFn: (file: File) => importCsv(account.id, file),
    onSuccess: (result) => {
      setImportResult(result)
      setImportError(null)
      qc.invalidateQueries({ queryKey: ['transactions'] })
      qc.invalidateQueries({ queryKey: ['dashboard'] })
    },
    onError: (err: unknown) => {
      const message =
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? 'Import failed. Please try again.'
      setImportError(message)
      setImportResult(null)
    },
  })

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = '' // allow re-selecting the same file later
    if (file) doImport(file)
  }

  function submit() {
    const trimmed = name.trim()
    if (!trimmed || trimmed === account.name) {
      setEditing(false)
      setName(account.name)
      return
    }
    doRename(trimmed)
  }

  return (
    <div className="px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
        <div className="min-w-0 flex-1 basis-56">
          {editing ? (
            <form
              onSubmit={(e) => { e.preventDefault(); submit() }}
              className="flex items-center gap-2"
            >
              <input
                autoFocus
                value={name}
                aria-label="Account name"
                onChange={(e) => setName(e.target.value)}
                onBlur={submit}
                onKeyDown={(e) => { if (e.key === 'Escape') { setEditing(false); setName(account.name) } }}
                disabled={renaming}
                className={`${INPUT} w-full font-medium`}
              />
            </form>
          ) : (
            <button
              onClick={() => setEditing(true)}
              className="text-left font-medium break-words text-slate-100 underline decoration-slate-600 decoration-dotted underline-offset-4 hover:text-indigo-300"
              title="Rename account"
            >
              {account.name}
            </button>
          )}
          {account.iban && <p className="mt-0.5 text-xs break-all text-slate-400">{account.iban}</p>}
          <p className="text-xs text-slate-400">
            {account.lastSyncedAt
              ? `Last synced ${new Date(account.lastSyncedAt).toLocaleDateString('da-DK')}`
              : 'Never synced'}
          </p>
          <AccountBalance account={account} />
          <ConsentBadge account={account} />
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,text/csv"
            onChange={handleFileChange}
            className="hidden"
          />
          <Link
            to={`/accounts/${account.id}/transactions`}
            className={BUTTON_SMALL}
            title="View all transactions for this account"
          >
            Transactions
          </Link>
          <button
            onClick={() => doRefreshBalance()}
            disabled={refreshingBalance}
            className={BUTTON_SMALL}
            title="Ask the bank for this account's balance now"
          >
            {refreshingBalance ? 'Reading…' : 'Refresh balance'}
          </button>
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={importing}
            className={BUTTON_SMALL}
            title="Import older transactions from a CSV file"
          >
            {importing ? 'Importing…' : 'Import CSV'}
          </button>
          <button
            onClick={() => { if (confirm(`Remove “${account.name}” and all its transactions? This can't be undone.`)) onDelete() }}
            disabled={deleting}
            className={`${BUTTON_SMALL} !border-red-900 !text-red-300 enabled:hover:!bg-red-950`}
          >
            Remove
          </button>
        </div>
      </div>

      {importResult && (
        <div className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200" role="status">
          <p>{importResult.message}</p>
          {importResult.errors.length > 0 && (
            <ul className="mt-1 list-disc pl-4 text-amber-200">
              {importResult.errors.slice(0, 5).map((e, i) => <li key={i}>{e}</li>)}
              {importResult.errors.length > 5 && <li>…and {importResult.errors.length - 5} more.</li>}
            </ul>
          )}
        </div>
      )}
      {importError && (
        <div className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300" role="alert">
          {importError}
        </div>
      )}
      {balanceError && (
        <div className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300" role="alert">
          {balanceError}
        </div>
      )}
    </div>
  )
}
