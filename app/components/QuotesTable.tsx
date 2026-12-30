import { APP_TIMEZONE } from "~/lib/business-days";
import type { Quote } from "~/lib/dashboard"
import { listCardStyles, tableStyles, statusStyles } from "~/utils/tw-styles"
import { useNavigate, Link, useSearchParams, useSubmit } from "@remix-run/react"
import ViewToggle, { useViewToggle } from "./shared/ViewToggle"

const LIST_LIMITS = [10, 25, 50] as const

function isDashboardListLimit(n: number): n is (typeof LIST_LIMITS)[number] {
  return n === 10 || n === 25 || n === 50
}


interface QuotesTableProps {
  quotes: Quote[]
}

function openInNewTab(href: string) {
  window.open(href, "_blank", "noopener,noreferrer");
}

export default function QuotesTable({ quotes }: QuotesTableProps) {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const submit = useSubmit()
  const [view, setView] = useViewToggle("dashboard-quotes-view")

  const rawQuotesLimit = Number(searchParams.get("quotesLimit"))
  const quotesLimit = isDashboardListLimit(rawQuotesLimit) ? rawQuotesLimit : 10

  const setQuotesLimit = (nextLimit: number) => {
    const next = new URLSearchParams(searchParams)
    next.set("quotesLimit", String(nextLimit))
    submit(next, { method: "get", preventScrollReset: true, replace: true })
  }

  const handleRowClick = (e: React.MouseEvent<HTMLElement>, href: string) => {
    if (e.defaultPrevented) return;
    if (e.button !== 0) return;
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      openInNewTab(href);
      return;
    }
    navigate(href);
  };

  const handleRowAuxClick = (e: React.MouseEvent<HTMLElement>, href: string) => {
    if (e.defaultPrevented) return;
    if (e.button === 1) {
      e.preventDefault();
      openInNewTab(href);
    }
  };
  
  const formatCurrency = (amount: string | null) => {
    if (!amount) return "--"
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
    }).format(parseFloat(amount))
  }

  const formatDate = (date: Date | string) => {
    const dateObj = typeof date === 'string' ? new Date(date) : date
    return dateObj.toLocaleDateString("en-US", {
      timeZone: APP_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    })
  }

  const getStatusStyle = (status: string) => {
    switch (status.toLowerCase()) {
      case 'draft':
        return statusStyles.draft
      case 'sent':
        return statusStyles.sent
      case 'accepted':
        return statusStyles.accepted
      case 'rejected':
        return statusStyles.rejected
      case 'expired':
        return statusStyles.expired
      default:
        return ''
    }
  }

  return (
    <div className="px-4 sm:px-6 lg:px-10 py-6 lg:py-8">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <h2 className="text-2xl font-semibold">Quotes</h2>
        <div className="flex flex-wrap items-center gap-2 ml-auto">
          <div
            role="radiogroup"
            aria-label="How many quotes to show"
            className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden flex-shrink-0"
          >
            {LIST_LIMITS.map((limit, i) => {
              const selected = quotesLimit === limit
              return (
                <button
                  key={limit}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setQuotesLimit(limit)}
                  title={`Show ${limit}`}
                  className={`px-3 py-2 text-sm font-semibold transition-colors ${i > 0 ? "border-l border-gray-300 dark:border-gray-600" : ""} ${
                    selected
                      ? "bg-blue-600 text-white"
                      : "bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
                  }`}
                >
                  {limit}
                </button>
              )
            })}
          </div>
          <ViewToggle view={view} onChange={setView} />
        </div>
      </div>

      {view === "list" ? (
        <div className="overflow-x-auto">
          <table className={tableStyles.container}>
            <thead className={tableStyles.header}>
              <tr>
                <th className={tableStyles.headerCell}>Quote #</th>
                <th className={tableStyles.headerCell}>Customer</th>
                <th className={tableStyles.headerCell}>Status</th>
                <th className={tableStyles.headerCell}>Items</th>
                <th className={tableStyles.headerCell}>Quote Amount</th>
                <th className={tableStyles.headerCell}>Valid Until</th>
                <th className={tableStyles.headerCell}>Date Created</th>
              </tr>
            </thead>
            <tbody>
              {quotes.map((quote) => (
                <tr
                  key={quote.id}
                  className={`${tableStyles.row} cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800`}
                  onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                  onClick={(e) => handleRowClick(e, `/quotes/${quote.id}`)}
                  onAuxClick={(e) => handleRowAuxClick(e, `/quotes/${quote.id}`)}
                >
                  <td className={tableStyles.cell}>
                    <Link
                      to={`/quotes/${quote.id}`}
                      onClick={(e) => e.stopPropagation()}
                      className="font-medium text-blue-600 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300 hover:underline"
                    >
                      {quote.quote_number}
                    </Link>
                  </td>
                  <td className={tableStyles.cell}>
                    {quote.customer_id ? (
                      <Link
                        to={`/customers/${quote.customer_id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="text-blue-600 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300 hover:underline text-left"
                      >
                        {quote.customer_name}
                      </Link>
                    ) : (
                      <span>{quote.customer_name}</span>
                    )}
                  </td>
                  <td className={`${tableStyles.cell} ${statusStyles.base} ${getStatusStyle(quote.status)}`}>
                    {quote.status}
                  </td>
                  <td className={tableStyles.cell}>{quote.quantity}</td>
                  <td className={tableStyles.cell}>{formatCurrency(quote.total_price)}</td>
                  <td className={tableStyles.cell}>{quote.valid_until ? formatDate(quote.valid_until) : '--'}</td>
                  <td className={tableStyles.cell}>{formatDate(quote.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className={listCardStyles.grid}>
          {quotes.map((quote) => (
            <div
              key={quote.id}
              role="button"
              tabIndex={0}
              className={`${listCardStyles.card} ${listCardStyles.clickableCard}`}
              onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
              onClick={(e) => handleRowClick(e, `/quotes/${quote.id}`)}
              onAuxClick={(e) => handleRowAuxClick(e, `/quotes/${quote.id}`)}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); navigate(`/quotes/${quote.id}`); } }}
            >
              <div className={listCardStyles.header}>
                <div className={listCardStyles.title}>{quote.quote_number}</div>
                <div className={`${statusStyles.base} ${getStatusStyle(quote.status)} text-sm`}>
                  {quote.status}
                </div>
              </div>
              <div className={listCardStyles.sectionGrid}>
                <div>
                  <div className={listCardStyles.label}>Customer</div>
                  <div className={listCardStyles.value}>{quote.customer_name || "--"}</div>
                </div>
                <div>
                  <div className={listCardStyles.label}>Items</div>
                  <div className={listCardStyles.value}>{quote.quantity}</div>
                </div>
                <div>
                  <div className={listCardStyles.label}>Total</div>
                  <div className={listCardStyles.value}>{formatCurrency(quote.total_price)}</div>
                </div>
                <div>
                  <div className={listCardStyles.label}>Valid Until</div>
                  <div className={listCardStyles.value}>{quote.valid_until ? formatDate(quote.valid_until) : "--"}</div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}